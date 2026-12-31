// Native host relay: MCP client <-> socket <-> host <-> (fake) extension on stdio.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const hdr = Buffer.alloc(4); hdr.writeUInt32LE(body.length, 0);
  return Buffer.concat([hdr, body]);
}

function startHost(pipe, stateDir, env = { ...process.env, PERISCOPE_SHELL_ENV: "0" }) {
  const p = spawn(process.execPath, [path.join(REPO, "native-host", "host.js")], {
    env: { ...env, PERISCOPE_PIPE: pipe, PERISCOPE_STATE_DIR: stateDir, PERISCOPE_CHAT: "bob", PERISCOPE_CHAT_BIN: path.join(REPO, "tests", "e2e", "fixtures", process.platform === "win32" ? "bob.cmd" : "bob") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = Buffer.alloc(0);
  const listeners = new Set();
  p.stdout.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString());
      buf = buf.subarray(4 + len);
      for (const fn of listeners) fn(msg);
    }
  });
  const next = (pred, ms = 5000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => { listeners.delete(fn); reject(new Error("timeout")); }, ms);
    const fn = (m) => { if (pred(m)) { clearTimeout(t); listeners.delete(fn); resolve(m); } };
    listeners.add(fn);
  });
  const onMessage = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  return { p, send: (o) => p.stdin.write(frame(o)), next, onMessage };
}

function connectClient(pipe) {
  return new Promise((resolve, reject) => {
    const tryIt = (n) => {
      const s = net.createConnection(pipe);
      s.once("connect", () => {
        s.setEncoding("utf8");
        let buf = "";
        const msgs = [];
        const waiters = [];
        s.on("data", (d) => {
          buf += d;
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
            const w = waiters.findIndex((x) => x.pred(m));
            if (w >= 0) waiters.splice(w, 1)[0].resolve(m); else msgs.push(m);
          }
        });
        s.write(`${JSON.stringify({ type: "hello", clientId: "unit" })}\n`);
        resolve({
          s,
          send: (o) => s.write(`${JSON.stringify(o)}\n`),
          next: (pred) => new Promise((res) => { const i = msgs.findIndex(pred); if (i >= 0) res(msgs.splice(i, 1)[0]); else waiters.push({ pred, resolve: res }); }),
        });
      });
      s.once("error", () => (n > 0 ? setTimeout(() => tryIt(n - 1), 100) : reject(new Error("no bridge"))));
    };
    tryIt(40);
  });
}

const tmpState = () => fs.mkdtempSync(path.join(os.tmpdir(), "sl-unit-"));
const pipeName = (tag) => (process.platform === "win32" ? `\\\\.\\pipe\\periscope-unit-${tag}-${process.pid}` : path.join(tmpState(), "b.sock"));

test("relays a tool call from the socket to the extension and back", async () => {
  const pipe = pipeName("relay");
  const host = startHost(pipe, tmpState());
  try {
    host.send({ type: "HELLO", info: { version: "9.9.9" } });
    const info = await host.next((m) => m.type === "HOST_INFO");
    assert.equal(info.info.pipe, pipe);
    const c = await connectClient(pipe);
    const ext = await c.next((m) => m.type === "extension");
    assert.equal(ext.info.version, "9.9.9");

    c.send({ id: "r1", type: "call", name: "browser_status", args: { a: 1 } });
    const call = await host.next((m) => m.type === "BRIDGE_CALL");
    assert.equal(call.name, "browser_status");
    assert.deepEqual(call.args, { a: 1 });
    host.send({ type: "BRIDGE_RESULT", id: call.id, result: { content: [{ type: "text", text: "hi" }] } });
    const res = await c.next((m) => m.id === "r1");
    assert.equal(res.result.content[0].text, "hi");

    c.send({ id: "r2", type: "status" });
    const st = await c.next((m) => m.id === "r2");
    assert.equal(st.result.connected, true);
    assert.equal(st.result.extension.version, "9.9.9");
    c.s.destroy();
  } finally { host.p.kill(); }
});

test("a call the extension never answers times out with an error result", async () => {
  const pipe = pipeName("timeout");
  const host = startHost(pipe, tmpState());
  try {
    const c = await connectClient(pipe);
    c.send({ id: "t1", type: "call", name: "browser_click", args: {}, timeoutMs: 1000 });
    const r = await c.next((m) => m.id === "t1");
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /did not answer/);
    c.s.destroy();
  } finally { host.p.kill(); }
});

test("a second host waits and takes over the bridge when the first exits", async () => {
  const pipe = pipeName("handover");
  const first = startHost(pipe, tmpState());
  const c1 = await connectClient(pipe);
  const second = startHost(pipe, tmpState());
  try {
    second.send({ type: "HELLO", info: { version: "second" } });
    await new Promise((r) => setTimeout(r, 500));
    c1.send({ id: "s", type: "status" });
    assert.equal((await c1.next((m) => m.id === "s")).result.hostPid, first.p.pid);
    c1.s.destroy();
    first.p.stdin.end(); // Chrome closed the first port
    await new Promise((r) => setTimeout(r, 4500));
    const c2 = await connectClient(pipe);
    c2.send({ id: "s2", type: "status" });
    const st = await c2.next((m) => m.id === "s2");
    assert.equal(st.result.hostPid, second.p.pid);
    c2.s.destroy();
  } finally { first.p.kill(); second.p.kill(); }
});

test("a restart request makes the host exit so Chrome starts a fresh one", async () => {
  const pipe = pipeName("restart");
  const host = startHost(pipe, tmpState());
  try {
    const exited = new Promise((r) => host.p.once("exit", r));
    const c = await connectClient(pipe);
    c.send({ id: "r", type: "restart" });
    const m = await c.next((x) => x.id === "r");
    assert.equal(m.result.restarting, true);
    assert.equal(m.result.hostPid, host.p.pid);
    await Promise.race([exited, new Promise((_, rej) => setTimeout(() => rej(new Error("host did not exit")), 5000))]);
    c.s.destroy();
  } finally { host.p.kill(); }
});

test("chat streams Bob Shell output as chunks and ends with done", async () => {
  const host = startHost(pipeName("chat"), tmpState());
  try {
    const chunks = [];
    const done = host.next((m) => m.id === 7 && m.type === "done", 20000);
    const collector = (async () => { for (;;) { const m = await host.next((x) => x.id === 7 && x.type === "chunk", 20000).catch(() => null); if (!m) break; chunks.push(m.text); } })();
    host.send({ id: 7, type: "chat", prompt: "MOCK_REPLY:hello from mock bob" });
    await done;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(chunks.join(""), "hello from mock bob");
    void collector;
  } finally { host.p.kill(); }
});

test("warmup checks the CLI with --version, without a model call", async () => {
  const host = startHost(pipeName("warm"), tmpState());
  try {
    host.send({ id: 3, type: "warmup" });
    const m = await host.next((x) => x.id === 3 && x.type.startsWith("warmup_") && x.type !== "warmup_status", 20000);
    assert.equal(m.type, "warmup_done");
    assert.match(m.version, /mock/);
  } finally { host.p.kill(); }
});

// Chrome starts the helper without the user's shell environment; a key set only
// in the shell profile must still reach the chat CLI.
test("the chat CLI gets keys from the login shell profile", { skip: process.platform === "win32" || !fs.existsSync("/bin/bash") }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "periscope-home-"));
  fs.writeFileSync(path.join(home, ".bash_profile"), "export BOB_API_KEY=from-profile\n");
  const env = { ...process.env, HOME: home, SHELL: "/bin/bash" };
  delete env.BOB_API_KEY;
  delete env.PERISCOPE_SHELL_ENV;
  const host = startHost(pipeName("env"), tmpState(), env);
  try {
    const chunks = [];
    const done = host.next((m) => m.id === 8 && (m.type === "done" || m.type === "error"), 20000);
    const collector = (async () => { for (;;) { const m = await host.next((x) => x.id === 8 && x.type === "chunk", 20000).catch(() => null); if (!m) break; chunks.push(m.text); } })();
    host.send({ id: 8, type: "chat", prompt: "MOCK_ENV:BOB_API_KEY" });
    assert.equal((await done).type, "done");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(chunks.join(""), "BOB_API_KEY=from-profile");
    void collector;
  } finally { host.p.kill(); fs.rmSync(home, { recursive: true, force: true }); }
});

// ── Long-lived CLI sessions (ACP) ────────────────────────────────────────────

async function ask(host, id, prompt, session, ms = 20000, fullPrompt = undefined) {
  let text = "";
  const done = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer to ${prompt}`)), ms);
    const off = host.onMessage((m) => {
      if (m.id !== id) return;
      if (m.type === "chunk") text += m.text;
      if (m.type === "done" || m.type === "error") { clearTimeout(t); off(); resolve({ ...m, text }); }
    });
  });
  host.send({ id, type: "chat", prompt, session, ...(fullPrompt ? { fullPrompt } : {}) });
  return done;
}

// A short prompt relies on the session's earlier turns; whenever the session is
// new (first turn, ended, stopped, or no sessions at all) the full one is sent.
test("a new session gets the full prompt; a kept one gets the short prompt", async () => {
  const host = startHost(pipeName("acp-full"), tmpState());
  try {
    const turn = (id, tag) => ask(host, id, `MOCK_REPLY:short ${tag}`, "conv", 20000, `MOCK_REPLY:full ${tag}`);
    assert.equal((await turn(1, "a")).text, "full a");
    assert.equal((await turn(2, "b")).text, "short b");
    host.send({ type: "chat_end", session: "conv" });
    assert.equal((await turn(3, "c")).text, "full c");
    const slow = ask(host, 4, "MOCK_SLOW:4000 MOCK_REPLY:short d", "conv", 20000, "MOCK_SLOW:4000 MOCK_REPLY:full d");
    await new Promise((r) => setTimeout(r, 600));
    host.send({ id: 4, type: "abort" });
    await slow;
    assert.equal((await turn(5, "e")).text, "full e", "a stopped turn leaves no session behind");
    assert.equal((await turn(6, "f")).text, "short f");
  } finally { host.p.kill(); }
});

test("without sessions every prompt is sent in full", async () => {
  const host = startHost(pipeName("acp-none-full"), tmpState(), { ...process.env, PERISCOPE_SHELL_ENV: "0", PERISCOPE_MOCK_NO_ACP: "1" });
  try {
    const r1 = await ask(host, 1, "MOCK_REPLY:short", "conv", 20000, "MOCK_REPLY:full");
    const r2 = await ask(host, 2, "MOCK_REPLY:short", "conv", 20000, "MOCK_REPLY:full");
    assert.equal(r1.text, "full");
    assert.equal(r2.text, "full");
  } finally { host.p.kill(); }
});

test("turns of one conversation share a CLI session; another conversation gets its own", async () => {
  const host = startHost(pipeName("acp"), tmpState());
  try {
    const a1 = await ask(host, 1, "MOCK_TURNS", "conv-a");
    const a2 = await ask(host, 2, "MOCK_TURNS", "conv-a");
    const b1 = await ask(host, 3, "MOCK_TURNS", "conv-b");
    const s = (r) => r.text.match(/session=(\S+)/)?.[1];
    assert.match(a1.text, /turns=1/);
    assert.match(a2.text, /turns=2/);
    assert.equal(s(a1), s(a2));
    assert.match(b1.text, /turns=1/);
    assert.notEqual(s(b1), s(a1));
    // Ending the conversation closes its session: the next turn starts fresh.
    host.send({ type: "chat_end", session: "conv-a" });
    const a3 = await ask(host, 4, "MOCK_TURNS", "conv-a");
    assert.match(a3.text, /turns=1/);
    assert.notEqual(s(a3), s(a1));
  } finally { host.p.kill(); }
});

test("the CLI's requests to run tools are rejected", async () => {
  const host = startHost(pipeName("acp-perm"), tmpState());
  try {
    const r = await ask(host, 1, "MOCK_TOOL", "conv");
    assert.equal(r.type, "done");
    assert.equal(r.text, "permission=reject_once");
  } finally { host.p.kill(); }
});

test("Stop cancels an answer in a session, and the conversation carries on", async () => {
  const host = startHost(pipeName("acp-stop"), tmpState());
  try {
    const slow = ask(host, 1, "MOCK_SLOW:4000 MOCK_REPLY:too late", "conv");
    await new Promise((r) => setTimeout(r, 600));
    host.send({ id: 1, type: "abort" });
    const r = await slow;
    assert.equal(r.aborted, true);
    assert.ok(!r.text.includes("too late"));
    const next = await ask(host, 2, "MOCK_REPLY:still here", "conv");
    assert.equal(next.text, "still here");
  } finally { host.p.kill(); }
});

test("a CLI without ACP falls back to one process per prompt", async () => {
  const host = startHost(pipeName("acp-none"), tmpState(), { ...process.env, PERISCOPE_SHELL_ENV: "0", PERISCOPE_MOCK_NO_ACP: "1" });
  try {
    const r = await ask(host, 1, "MOCK_REPLY:via bob run", "conv");
    assert.equal(r.type, "done");
    assert.equal(r.text, "via bob run");
  } finally { host.p.kill(); }
});

const answerAs = (host, name) => host.onMessage((m) => { if (m.type === "BRIDGE_CALL") host.send({ type: "BRIDGE_RESULT", id: m.id, result: { content: [{ type: "text", text: name }] } }); });
const askProfile = async (c, id, browser) => { c.send({ id, type: "call", name: "browser_tabs", args: {}, ...(browser ? { browser } : {}) }); return c.next((m) => m.id === id); };
const untilListed = async (c, n) => {
  for (let i = 0; i < 40; i++) {
    c.send({ id: `l${i}`, type: "browsers" });
    const r = (await c.next((m) => m.id === `l${i}`)).result;
    if (r.browsers.length === n) return r;
    await new Promise((r2) => setTimeout(r2, 100));
  }
  throw new Error(`never saw ${n} profiles`);
};

test("two profiles share the bridge: calls go to the profile they name, and to the default without a name", async () => {
  const pipe = pipeName("profiles"), state = tmpState();
  const a = startHost(pipe, state);
  const c = await connectClient(pipe);
  const b = startHost(pipe, state);
  try {
    answerAs(a, "from a"); answerAs(b, "from b");
    a.send({ type: "HELLO", info: { version: "1", id: "aaaa", profileName: "Work" } });
    await a.next((m) => m.type === "HOST_INFO");
    b.send({ type: "HELLO", info: { version: "1", id: "bbbb", profileName: "Home" } });
    const l = await untilListed(c, 2);
    assert.deepEqual(l.browsers.map((x) => [x.id, x.name, x.default]), [["aaaa", "Work", true], ["bbbb", "Home", false]]);
    const text = (m) => [m.result.content[0].text, m.browser];
    assert.deepEqual(text(await askProfile(c, 1)), ["from a", "aaaa"]);
    assert.deepEqual(text(await askProfile(c, 2, "bbbb")), ["from b", "bbbb"]);
    assert.deepEqual(text(await askProfile(c, 3, "home")), ["from b", "bbbb"]);
    const missing = await askProfile(c, 4, "cccc");
    assert.equal(missing.error, "browser_not_connected");
    assert.equal(missing.browsers.length, 2);

    // The user picks the other profile as default; both Settings pages hear of it.
    const told = a.next((m) => m.type === "HOST_INFO" && m.info.defaultProfile === false);
    b.send({ type: "make_default" });
    await told;
    assert.deepEqual(text(await askProfile(c, 5)), ["from b", "bbbb"]);

    // A client that goes away is announced in every profile.
    const gone = b.next((m) => m.type === "BRIDGE_CLIENT_GONE");
    c.s.destroy();
    await gone;
  } finally { a.p.kill(); b.p.kill(); }
});

test("a call running in a profile that closes fails at once, and a waiting profile takes over the bridge", async () => {
  const pipe = pipeName("closing"), state = tmpState();
  const a = startHost(pipe, state);
  const c = await connectClient(pipe);
  const b = startHost(pipe, state);
  const d = startHost(pipe, state);
  try {
    a.send({ type: "HELLO", info: { version: "1", id: "aaaa" } });
    b.send({ type: "HELLO", info: { version: "1", id: "bbbb" } });
    d.send({ type: "HELLO", info: { version: "1", id: "dddd" } });
    answerAs(d, "from d");
    await untilListed(c, 3);
    const got = b.next((m) => m.type === "BRIDGE_CALL");
    const answer = askProfile(c, 1, "bbbb");
    await got;
    b.p.stdin.end();
    assert.match((await answer).result.content[0].text, /closed while this call was running/);
    a.p.stdin.end();
    await new Promise((r) => setTimeout(r, 1200));
    const c2 = await connectClient(pipe);
    const r = await untilListed(c2, 1);
    assert.equal(r.browsers[0].id, "dddd");
    assert.equal(r.defaultMissing, true);
    assert.equal((await askProfile(c2, 2, "dddd")).result.content[0].text, "from d");
    c2.s.destroy();
  } finally { for (const h of [a, b, d]) h.p.kill(); }
});
