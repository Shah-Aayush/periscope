"use strict";
/**
 * A long-lived chat CLI session over the Agent Client Protocol
 * (https://agentclientprotocol.com): newline-delimited JSON-RPC 2.0 on the
 * CLI's stdin/stdout.
 *
 * Starting a CLI for every prompt costs seconds (measured with Bob Shell 2.0.5:
 * about 11 s per `bob run`, against about 2 s per prompt in an open ACP
 * session). So one process stays up, a few sessions are opened ahead of time,
 * and each panel conversation (or Act task) keeps its own session, which also
 * remembers the earlier turns.
 *
 * The panel never wants the CLI to run tools of its own (Act mode drives the
 * browser itself), so every permission request is answered with a rejection.
 */

const { spawn } = require("child_process");

const POOL_SIZE = 2;          // sessions opened ahead of time
const MAX_SESSIONS = 24;      // named sessions kept; the oldest is forgotten first

class AcpClient {
  /**
   * @param {object} o
   * @param {string} o.bin   path of the CLI
   * @param {string[]} o.args
   * @param {object} o.env
   * @param {string} o.cwd   the folder the sessions work in (trusted by the CLI)
   * @param {boolean} o.shell  run through cmd.exe (Windows .cmd shims; args are flags only)
   * @param {(msg:string)=>void} [o.log]
   */
  constructor(o) {
    this.o = o;
    this.child = null;
    this.ready = null;        // Promise of initialize
    this.nextId = 1;
    this.pending = new Map(); // rpc id -> { resolve, reject }
    this.listeners = new Map(); // sessionId -> fn(update)
    this.pool = [];           // Promise<sessionId>[]
    this.named = new Map();   // key -> Promise<sessionId>
    this.dead = null;         // reason, once the process has gone
  }

  start() {
    if (this.ready) return this.ready;
    const { bin, args, env, cwd, shell } = this.o;
    // With shell (Windows .cmd shims) the flags go in the command line itself.
    this.child = spawn(shell ? [`"${bin}"`, ...args].join(" ") : bin, shell ? [] : args, { cwd, env, shell, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let buf = "";
    let stderr = "";
    this.child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.onLine(line);
      }
    });
    this.child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    this.child.stdin.on("error", () => {});
    const gone = (why) => {
      if (this.dead) return;
      this.dead = why || `exited${stderr.trim() ? `: ${stderr.trim().split("\n").pop()}` : ""}`;
      for (const p of this.pending.values()) p.reject(new Error(`${this.o.label} ${this.dead}`));
      this.pending.clear();
    };
    this.child.on("error", (err) => gone(err.message));
    this.child.on("exit", (code) => gone(`exited with code ${code}${stderr.trim() ? `: ${stderr.trim().split("\n").pop()}` : ""}`));
    this.ready = this.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    return this.ready;
  }

  stop() {
    try { this.child?.kill(); } catch {}
  }

  onLine(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id != null && !m.method && this.pending.has(m.id)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(m.error.message || "request failed"), { data: m.error.data, code: m.error.code }));
      else p.resolve(m.result);
      return;
    }
    if (m.method === "session/update") {
      this.listeners.get(m.params?.sessionId)?.(m.params.update ?? {});
      return;
    }
    if (m.method === "session/request_permission") {
      // The panel never lets the CLI act on its own.
      const opts = m.params?.options ?? [];
      const reject = opts.find((o) => o.kind === "reject_once") ?? opts.find((o) => String(o.kind).startsWith("reject"));
      this.send({ jsonrpc: "2.0", id: m.id, result: { outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } } });
      return;
    }
    if (m.method && m.id != null) {
      // fs/*, terminal/* and anything else we did not advertise.
      this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `${m.method} is not supported by this client` } });
    }
  }

  send(obj) {
    if (this.dead || !this.child) return;
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  call(method, params) {
    if (this.dead) return Promise.reject(new Error(`${this.o.label} ${this.dead}`));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  openSession() {
    const p = this.start().then(() => this.call("session/new", { cwd: this.o.cwd, mcpServers: [] })).then((r) => {
      if (!r?.sessionId) throw new Error("no session id");
      return r.sessionId;
    });
    p.catch(() => {});
    return p;
  }

  /** Keep POOL_SIZE sessions opening in the background. */
  fill() {
    while (!this.dead && this.pool.length < POOL_SIZE) this.pool.push(this.openSession());
  }

  /** The session for a conversation key (a fresh one when there is no key). */
  session(key) {
    if (key && this.named.has(key)) return this.named.get(key);
    this.fill();
    const s = this.pool.shift();
    this.fill();
    if (key) {
      this.named.set(key, s);
      if (this.named.size > MAX_SESSIONS) this.named.delete(this.named.keys().next().value);
    }
    return s;
  }

  forget(key) { this.named.delete(key); }

  /**
   * Send one prompt. handlers: onChunk(text), onDone(), onError(err).
   * fullText, when given, is sent instead of text if this conversation has no
   * session yet (new, ended, cancelled, or the CLI restarted): text may then
   * rely on earlier turns the new session never saw.
   * Returns { cancel() }.
   */
  prompt(key, text, handlers, fullText = null) {
    if (fullText && (!key || !this.named.has(key))) text = fullText;
    let sessionId = null;
    let cancelled = false;
    let thinking = false;
    const run = async () => {
      sessionId = await this.session(key);
      if (cancelled) return;
      this.listeners.set(sessionId, (u) => {
        if (u.sessionUpdate !== "agent_message_chunk") return; // thoughts, tool calls, plans
        let t = u.content?.type === "text" ? u.content.text : "";
        if (!t) return;
        if (t.includes("<thinking>")) thinking = true;
        if (thinking) {
          if (!t.includes("</thinking>")) return;
          thinking = false;
          t = t.split("</thinking>").pop();
        }
        if (t) handlers.onChunk(t);
      });
      try {
        const r = await this.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
        if (!cancelled) handlers.onDone(r?.stopReason);
      } finally {
        this.listeners.delete(sessionId);
      }
    };
    run().catch((err) => { if (!cancelled) handlers.onError(err); });
    return {
      cancel: () => {
        cancelled = true;
        if (sessionId) this.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
        if (key) this.forget(key); // a cancelled turn can leave the session mid-thought
      },
    };
  }
}

module.exports = { AcpClient, POOL_SIZE };
