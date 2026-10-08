"use strict";
/**
 * Chat backends: which AI CLI answers the side panel, and how to talk to it.
 *
 * Each file in ./backends describes one CLI (how to find it, how to invoke it,
 * how to read its output). The configured backend comes from
 * ~/.periscope/config.json ("chat": { "id", "path", "model" }), written by
 * setup; otherwise the first installed one in brand.json's order is used.
 */

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { stateDir } = require("../shared/bridge-path");

const BRAND = readJson(path.join(__dirname, "..", "extension", "brand.json"), {});

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}

/** All backends present in this build, keyed by id. */
function loadBackends() {
  const dir = path.join(__dirname, "backends");
  const out = {};
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith(".js")) continue;
    try { const b = require(path.join(dir, f)); out[b.id] = b; } catch {}
  }
  return out;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function onPath(cmd) {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, cmd + ext);
      if (dir && isFile(p)) return p;
    }
  }
  return null;
}

// The CLI on PATH wins: it is the one the user runs (and signed in with).
// Known install folders are the fallback for Chrome's minimal PATH; setup
// records the resolved path so the helper uses the same binary.
function locate(backend) {
  return onPath(backend.command) ?? backend.candidates().find(isFile) ?? null;
}

/** Compare dotted versions ("2.0.5" vs "2.0.0"); non-numeric suffixes are ignored. */
function versionAtLeast(version, min) {
  const a = String(version).match(/\d+(\.\d+)*/)?.[0].split(".").map(Number) ?? [];
  const b = String(min).split(".").map(Number);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i];
  }
  return true;
}

/** { backend, path, model } for the configured or first available CLI, or null. */
function resolveChat() {
  const backends = loadBackends();
  const cfg = readJson(path.join(stateDir(), "config.json"), {});
  const envBin = process.env.PERISCOPE_CHAT_BIN;
  const wanted = process.env.PERISCOPE_CHAT || cfg.chat?.id;

  if (wanted && backends[wanted]) {
    const b = backends[wanted];
    const p = envBin || (cfg.chat?.path && isFile(cfg.chat.path) ? cfg.chat.path : locate(b));
    return { backend: b, path: p, model: cfg.chat?.model };
  }

  const order = (BRAND.chatBackends ?? Object.keys(backends)).filter((id) => backends[id]);
  for (const id of order) {
    const p = envBin || locate(backends[id]);
    if (p) return { backend: backends[id], path: p };
  }
  const first = backends[order[0]];
  return first ? { backend: first, path: null } : null;
}

// Where the chat CLI runs: a folder Periscope owns, so an agent-mode CLI never
// starts inside the user's files, and a path every shell accepts (os.tmpdir()
// can be a Unix-style /tmp when Node was started from Git Bash on Windows).
function workDir() {
  const dir = path.join(stateDir(), "work");
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

// Chrome starts the helper with a bare environment (on macOS, launchd's), so
// what the user sets in their shell profile, such as an API key the CLI needs
// or PATH additions, is missing. Read it the way VS Code does for apps opened
// from the Dock: run the user's login shell once, interactively, and have it
// print its environment between two markers.
// The first interactive shell after login can be slow (measured over 10s on
// macOS, about 3s after that).
const SHELL_ENV_TIMEOUT_MS = 20000;
const SHELL_ENV_SKIP = ["PWD", "OLDPWD", "SHLVL", "_", "PERISCOPE_SHELL_ENV"];
let shellEnvPromise = null;
let shellEnvValue = {};

function parseShellEnv(stdout, mark) {
  const start = stdout.indexOf(mark);
  const end = stdout.lastIndexOf(mark);
  if (start < 0 || end <= start) return {};
  try {
    const env = JSON.parse(stdout.slice(start + mark.length, end));
    for (const k of SHELL_ENV_SKIP) delete env[k];
    return env;
  } catch { return {}; }
}

const shQuote = (s) => `'${String(s).split("'").join(`'"'"'`)}'`;

/** The login shell's environment, starting it from baseEnv. {} if the shell fails. */
function loadShellEnv(baseEnv = process.env) {
  return new Promise((resolve) => {
    const shell = baseEnv.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
    const mark = `__periscope_env_${process.pid}_${Date.now()}__`;
    const script = `process.stdout.write(${JSON.stringify(mark)} + JSON.stringify(process.env) + ${JSON.stringify(mark)})`;
    let out = "";
    let child = null;
    let timer = null;
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(parseShellEnv(out, mark)); };
    try {
      child = spawn(shell, ["-i", "-l", "-c", `${shQuote(process.execPath)} -e ${shQuote(script)}`], {
        stdio: ["ignore", "pipe", "ignore"], cwd: os.homedir(), detached: true,
        env: { ...baseEnv, PERISCOPE_SHELL_ENV: "0" },
      });
    } catch { finish(); return; }
    // A profile that waits for input (an update prompt, say) must not hold up chat.
    timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} finish(); }, SHELL_ENV_TIMEOUT_MS);
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", finish);
    child.on("error", finish);
  });
}

/** The login shell's environment for the chat CLI ({} on Windows). Cached. */
function shellEnvReady() {
  if (process.platform === "win32" || process.env.PERISCOPE_SHELL_ENV === "0") return Promise.resolve({});
  shellEnvPromise ??= loadShellEnv().then((env) => {
    shellEnvValue = env;
    // Nothing came back (timeout or a broken profile): try again next time
    // rather than running without the profile for the helper's whole life.
    if (!Object.keys(env).length) shellEnvPromise = null;
    return env;
  });
  return shellEnvPromise;
}

/** Read the profile again next time, for example after the user added a missing key. */
function forgetShellEnv() { shellEnvPromise = null; }

// Variables a CLI sets for its own child processes. Inherited (for example when
// Chrome was started from a Bob Shell terminal) they make it refuse to start:
// "Nested session not allowed".
const NESTED_SESSION_VARS = ["BOB_SESSION", "BOB_SUPERVISED"];

function childEnv(binPath) {
  const home = os.homedir();
  const base = { ...process.env, ...shellEnvValue };
  for (const k of NESTED_SESSION_VARS) delete base[k];
  const extra = process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin"), "/usr/bin", "/bin"];
  return {
    ...base,
    HOME: base.HOME || home,
    // The CLI's own folder first: an npm-installed CLI (#!/usr/bin/env node)
    // then runs on the Node it was installed with, e.g. an nvm version.
    PATH: [binPath ? path.dirname(binPath) : null, path.dirname(process.execPath), ...extra, base.PATH || ""].filter(Boolean).join(path.delimiter),
    FORCE_COLOR: "0", NO_COLOR: "1", TERM: "dumb",
  };
}

// ── Long-lived sessions (Agent Client Protocol) ──────────────────────────────

const { AcpClient } = require("./acp");
const acpClients = new Map(); // CLI path -> AcpClient
const acpBroken = new Set();  // CLI paths whose ACP mode failed; they use one process per prompt

function acpFor(chat) {
  const { backend } = chat;
  if (!backend.acp || !chat.path || acpBroken.has(chat.path) || process.env.PERISCOPE_NO_ACP === "1") return null;
  let c = acpClients.get(chat.path);
  if (!c || c.dead) {
    const env = childEnv(chat.path);
    Object.assign(env, backend.acp.env?.(env) ?? {});
    c = new AcpClient({
      bin: chat.path, args: backend.acp.args, env, cwd: workDir(), label: backend.label,
      shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(chat.path),
    });
    acpClients.set(chat.path, c);
  }
  return c;
}

/** Start the CLI and open sessions ahead of the first question. */
function warmChat(chat) {
  const c = acpFor(chat);
  if (!c) return;
  c.start().then(() => c.fill()).catch(() => {});
}

/** The conversation behind a session key is over; its session can go. */
function endChat(chat, key) {
  if (key) acpFor(chat)?.forget(key);
}

/**
 * Run one prompt in the conversation `key` (a fresh session when there is no
 * key). Same handlers and return value as runChat. Falls back to runChat when
 * the CLI cannot do ACP.
 */
function runChatSession(chat, prompt, handlers, key, fullPrompt = null) {
  const client = chat?.path ? acpFor(chat) : null;
  // One process per prompt remembers nothing, so it always gets the whole prompt.
  if (!client) return runChat(chat, fullPrompt ?? prompt, handlers);
  const { backend } = chat;
  const started = Date.now();
  const secs = () => Math.round((Date.now() - started) / 1000);
  let gotText = false;
  let finished = false;
  let fallback = null;
  const status = setInterval(() => {
    if (gotText) return;
    handlers.onStatus?.(`${backend.label} is thinking… ${secs()}s`);
    if (secs() >= NO_ANSWER_TIMEOUT_S) end(() => handlers.onError(`${backend.label}: no answer after ${NO_ANSWER_TIMEOUT_S}s. Run \`${backend.command}\` in a terminal to check it works.`), true);
  }, 1000);
  const end = (fn, cancel = false) => {
    if (finished) return;
    finished = true;
    clearInterval(status);
    if (cancel) turn.cancel();
    fn();
  };
  const turn = client.prompt(key, prompt, {
    onChunk: (t) => { if (finished) return; if (t.trim()) gotText = true; handlers.onChunk(t); },
    onDone: () => end(() => handlers.onDone()),
    onError: (err) => {
      const msg = String(err?.message ?? err);
      if (backend.authError?.test(msg)) { forgetShellEnv(); end(() => handlers.onError(backend.authHelp ?? msg)); return; }
      // The CLI could not start a session at all: use one process per prompt from now on.
      if (!gotText && (client.dead || /initialize|session|not supported|unknown (command|option)/i.test(msg))) {
        acpBroken.add(chat.path);
        client.stop();
        end(() => { fallback = runChat(chat, fullPrompt ?? prompt, handlers); });
        return;
      }
      end(() => handlers.onError(`${backend.label}: ${msg}`));
    },
  }, fullPrompt);
  return {
    kill() {
      if (fallback) { try { fallback.kill(); } catch {} return; }
      end(() => {}, true);
    },
  };
}

const NO_ANSWER_TIMEOUT_S = 90;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Run one prompt. handlers: onChunk(text), onDone(), onError(text), onStatus(text).
 * Returns the child process (kill() to abort) or null if it could not start.
 */
function runChat(chat, prompt, handlers) {
  if (!chat?.path) {
    handlers.onError(`No chat CLI found. ${chat?.backend?.install ?? "Install one and run setup again."}`);
    return null;
  }
  const { backend } = chat;
  const { args, stdin } = backend.invocation(prompt, chat);
  const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(chat.path);
  // Never route page-derived text through cmd.exe as arguments.
  if (needsShell && args.some((a) => a === prompt && prompt.length)) {
    handlers.onError(`${backend.label} is installed as a ${path.extname(chat.path)} script, which cannot safely receive a prompt on the command line. Install its native .exe version.`);
    return null;
  }
  if (process.platform === "win32" && args.join(" ").length > 30000) {
    handlers.onError(`The prompt is too long for ${backend.label} on Windows. Ask about a smaller part of the page.`);
    return null;
  }

  let child;
  try {
    child = spawn(needsShell ? [`"${chat.path}"`, ...args.map((a) => `"${a}"`)].join(" ") : chat.path, needsShell ? [] : args, {
      env: childEnv(chat.path), stdio: ["pipe", "pipe", "pipe"], cwd: workDir(), shell: needsShell, windowsHide: true,
    });
  } catch (err) {
    handlers.onError(`Could not start ${backend.label}: ${err.message}. ${backend.install}`);
    return null;
  }

  let failed = null;
  let gotText = false;
  let firstToken = false;
  let sawOutput = false; // any event at all, even before the answer starts
  let lastStderr = "";
  const started = Date.now();
  const secs = () => Math.round((Date.now() - started) / 1000);
  // Honest progress while waiting: starting, then thinking, and whatever the
  // CLI itself is saying on stderr (for example that it is waiting to sign in).
  const statusTimer = setInterval(() => {
    if (firstToken) return;
    const note = lastStderr ? `: ${lastStderr.slice(0, 80)}` : "";
    handlers.onStatus?.(`${sawOutput ? `${backend.label} is thinking` : `Starting ${backend.label}`}… ${secs()}s${note}`);
    if (secs() >= NO_ANSWER_TIMEOUT_S && !gotText) {
      clearInterval(statusTimer);
      failed = failed ?? `no answer after ${NO_ANSWER_TIMEOUT_S}s${lastStderr ? ` (last message: ${lastStderr.slice(0, 200)})` : ""}. Run \`${backend.command}\` in a terminal to check it works and is signed in.`;
      try { child.kill(); } catch {}
    }
  }, 1000);
  const emit = (t) => {
    if (!t) return;
    if (!firstToken) { firstToken = true; clearInterval(statusTimer); }
    if (t.trim()) gotText = true;
    handlers.onChunk(t);
  };
  const fail = (t) => { failed = failed ?? t; };
  const parser = backend.plainText
    ? { chunk: (c) => emit(c.replace(ANSI, "")) }
    : backend.parser(emit, fail);

  let buf = "";
  let stderr = "";
  child.stdout.on("data", (d) => {
    const s = d.toString("utf8");
    if (parser.chunk) { parser.chunk(s); return; }
    sawOutput = true;
    buf += s;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const l of lines) if (l.trim()) parser.line(l);
  });
  child.stderr.on("data", (d) => {
    const s = d.toString("utf8");
    stderr += s;
    const line = s.replace(ANSI, "").split("\n").map((l) => l.trim()).filter(Boolean).pop();
    if (line) lastStderr = line;
  });
  child.stdin.on("error", () => {});
  child.stdin.end(stdin ?? "", "utf8");

  child.on("close", (code) => {
    clearInterval(statusTimer);
    if (buf.trim() && parser.line) parser.line(buf);
    parser.end?.();
    if (child.aborted) return;
    const signIn = backend.authHelp ?? `${backend.label} needs you to sign in. ${backend.install}`;
    const authFailed = Boolean(backend.authError?.test(failed ?? "") || (code !== 0 && !gotText && backend.authError?.test(stderr)));
    if (authFailed) forgetShellEnv();
    if (failed) { handlers.onError(authFailed ? signIn : `${backend.label}: ${failed}`); return; }
    if (code !== 0 && !gotText) {
      handlers.onError(authFailed
        ? signIn
        : `${backend.label} exited with code ${code}. ${stderr.replace(ANSI, "").trim().slice(0, 300)}`);
      return;
    }
    handlers.onDone();
  });
  child.on("error", (err) => {
    clearInterval(statusTimer);
    handlers.onError(`Could not start ${backend.label} (${err.message}). ${backend.install}`);
  });
  return child;
}

/** Readiness check that does not spend a model call. */
function checkChat(chat, cb) {
  if (!chat?.path) { cb({ ok: false, error: `No chat CLI found. ${chat?.backend?.install ?? ""}`.trim() }); return; }
  const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(chat.path);
  let child;
  try {
    child = spawn(needsShell ? [`"${chat.path}"`, ...chat.backend.versionArgs].join(" ") : chat.path, needsShell ? [] : chat.backend.versionArgs, { env: childEnv(chat.path), shell: needsShell, windowsHide: true, cwd: workDir() });
  } catch (err) { cb({ ok: false, error: err.message }); return; }
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", () => {});
  child.on("close", (code) => {
    if (code !== 0) { cb({ ok: false, error: `${chat.backend.label} --version exited ${code}` }); return; }
    const version = out.trim().split("\n")[0];
    const min = chat.backend.minVersion;
    if (min && !versionAtLeast(version, min)) {
      cb({ ok: false, version, error: `${chat.backend.label} ${version} at ${chat.path} is too old; version ${min} or later is needed. ${chat.backend.install}` });
      return;
    }
    cb({ ok: true, version });
  });
  child.on("error", (err) => cb({ ok: false, error: err.message }));
}

function describeChat(chat) {
  if (!chat) return null;
  return { id: chat.backend.id, label: chat.backend.label, install: chat.backend.install, path: chat.path, model: chat.model ?? null };
}

module.exports = { loadBackends, resolveChat, runChat, runChatSession, warmChat, endChat, checkChat, describeChat, locate, versionAtLeast, shellEnvReady, loadShellEnv, parseShellEnv, BRAND };
