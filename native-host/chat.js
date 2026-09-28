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

function locate(backend) {
  return backend.candidates().find(isFile) ?? onPath(backend.command);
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
  // Older configs stored only a Bob Shell path.
  if (cfg.bobPath && backends.bob && isFile(cfg.bobPath)) return { backend: backends.bob, path: envBin || cfg.bobPath };

  const order = (BRAND.chatBackends ?? Object.keys(backends)).filter((id) => backends[id]);
  for (const id of order) {
    const p = envBin || locate(backends[id]);
    if (p) return { backend: backends[id], path: p };
  }
  const first = backends[order[0]];
  return first ? { backend: first, path: null } : null;
}

function childEnv() {
  const home = os.homedir();
  const extra = process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin"), "/usr/bin", "/bin"];
  return {
    ...process.env,
    HOME: process.env.HOME || home,
    PATH: [path.dirname(process.execPath), ...extra, process.env.PATH || ""].join(path.delimiter),
    FORCE_COLOR: "0", NO_COLOR: "1", TERM: "dumb",
  };
}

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
    child = spawn(needsShell ? `"${chat.path}"` : chat.path, needsShell ? args.map((a) => `"${a}"`) : args, {
      env: childEnv(), stdio: ["pipe", "pipe", "pipe"], cwd: os.tmpdir(), shell: needsShell, windowsHide: true,
    });
  } catch (err) {
    handlers.onError(`Could not start ${backend.label}: ${err.message}. ${backend.install}`);
    return null;
  }

  let failed = null;
  let gotText = false;
  let firstToken = false;
  const started = Date.now();
  const statusTimer = setInterval(() => {
    if (!firstToken) handlers.onStatus?.(`Starting ${backend.label}… ${Math.round((Date.now() - started) / 1000)}s`);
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
    buf += s;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const l of lines) if (l.trim()) parser.line(l);
  });
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  child.stdin.on("error", () => {});
  child.stdin.end(stdin ?? "", "utf8");

  child.on("close", (code) => {
    clearInterval(statusTimer);
    if (buf.trim() && parser.line) parser.line(buf);
    parser.end?.();
    if (child.aborted) return;
    if (failed) { handlers.onError(`${backend.label}: ${failed}`); return; }
    if (code !== 0 && !gotText) {
      const auth = backend.authError?.test(stderr);
      handlers.onError(auth
        ? `${backend.label} needs you to sign in. ${backend.install}`
        : `${backend.label} exited with code ${code}. ${stderr.replace(ANSI, "").slice(0, 300)}`);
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
    child = spawn(needsShell ? `"${chat.path}"` : chat.path, chat.backend.versionArgs, { env: childEnv(), shell: needsShell, windowsHide: true, cwd: os.tmpdir() });
  } catch (err) { cb({ ok: false, error: err.message }); return; }
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", () => {});
  child.on("close", (code) => cb(code === 0 ? { ok: true, version: out.trim().split("\n")[0] } : { ok: false, error: `${chat.backend.label} --version exited ${code}` }));
  child.on("error", (err) => cb({ ok: false, error: err.message }));
}

function describeChat(chat) {
  if (!chat) return null;
  return { id: chat.backend.id, label: chat.backend.label, install: chat.backend.install, path: chat.path, model: chat.model ?? null };
}

module.exports = { loadBackends, resolveChat, runChat, checkChat, describeChat, locate, BRAND };
