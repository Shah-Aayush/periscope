#!/usr/bin/env node
/**
 * Periscope setup: one command, macOS / Linux / Windows.
 *
 *   node scripts/setup.mjs                       install (safe to re-run)
 *   node scripts/setup.mjs --doctor              check every link in the chain
 *   node scripts/setup.mjs --uninstall           remove everything setup added
 *
 * Options for install:
 *   --chat <id>[:model]    chat CLI for the side panel (default: first one found)
 *   --clients <a,b|all|none>  MCP clients to register with (default: every one found)
 *
 * What install does:
 *   1. Registers the native host "dev.periscope.host" with every installed
 *      Chromium browser (Chrome, Edge, Brave, Chromium, Arc).
 *   2. Picks the chat CLI for the side panel (native-host/backends/).
 *   3. Registers the "periscope" MCP server with the MCP clients it finds
 *      (scripts/clients/).
 *   4. Tells you the one manual step: Load unpacked -> extension/.
 *
 * The extension ID is fixed by the key in extension/manifest.json, so nothing
 * needs to be copied from chrome://extensions.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { stableNodePath, nodeSecurity, NODE_SECURITY } from "./node-runtime.mjs";

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { bridgePath, stateDir, logPath } = require(path.join(REPO, "shared", "bridge-path.js"));
const chatLib = require(path.join(REPO, "native-host", "chat.js"));
const { extensionId: EXT_ID } = JSON.parse(fs.readFileSync(path.join(REPO, "shared", "extension-id.json"), "utf8"));
const BRAND = JSON.parse(fs.readFileSync(path.join(REPO, "extension", "brand.json"), "utf8"));
const { TOOLS, TOOL_TIMEOUTS } = require(path.join(REPO, "mcp-server", "tools.js"));

const HOST_NAME = "dev.periscope.host";
const HOST_JS = path.join(REPO, "native-host", "host.js");
const MCP_JS = path.join(REPO, "mcp-server", "index.js");
const EXT_DIR = path.join(REPO, "extension");
const CONFIG = path.join(stateDir(), "config.json");
const HOME = os.homedir();
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
// The Node.js the helper and the MCP server run with: a path that survives upgrades.
const NODE = stableNodePath();

const SERVER = {
  name: BRAND.mcpName ?? "periscope",
  command: NODE,
  args: [MCP_JS],
  script: MCP_JS,
  readOnlyTools: TOOLS.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name),
  allTools: TOOLS.map((t) => t.name),
  approveAll: process.argv.includes("--approve-all-tools"), // clients may run every tool without asking
  // The longest a tool can take (a hand-over waits for the user), plus slack,
  // for clients whose own per-call limit is shorter and can be configured.
  toolTimeoutSec: Math.ceil(Math.max(90000, ...Object.values(TOOL_TIMEOUTS)) / 1000) + 10,
};

// ── Output ───────────────────────────────────────────────────────────────────

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = c("32"), red = c("31"), yellow = c("33"), bold = c("1"), dim = c("2");
const ok = (m) => console.log(`  ${green("✓")} ${m}`);
const warn = (m) => console.log(`  ${yellow("!")} ${m}`);
const bad = (m) => console.log(`  ${red("✗")} ${m}`);
const step = (m) => console.log(`\n${bold(m)}`);

// ── Plugins ──────────────────────────────────────────────────────────────────

// Clients this install is registered with: the list setup saved, or (for
// installs made before it saved one) every client whose config points at us.
async function registeredClients(all, cfg) {
  if (Array.isArray(cfg.clients)) return cfg.clients.map((id) => all[id] ?? { id, missing: true });
  return Object.values(all).filter((cl) => { try { return cl.detect() && cl.check(SERVER).ok; } catch { return false; } });
}

async function loadClients() {
  const dir = path.join(REPO, "scripts", "clients");
  const out = {};
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith(".mjs") || f.startsWith("_")) continue;
    const mod = (await import(pathToFileURL(path.join(dir, f)))).default;
    out[mod.id] = mod;
  }
  return out;
}

// Optional per-distribution cleanup of older installs (scripts/legacy.mjs).
async function legacy() {
  const p = path.join(REPO, "scripts", "legacy.mjs");
  return fs.existsSync(p) ? (await import(pathToFileURL(p))) : null;
}

// ── Browsers ─────────────────────────────────────────────────────────────────

function browsers() {
  const L = process.env.LOCALAPPDATA ?? "";
  const xdg = process.env.XDG_CONFIG_HOME ?? path.join(HOME, ".config");
  const mac = (p) => path.join(HOME, "Library", "Application Support", p);
  const list = [
    { name: "Google Chrome", mac: mac("Google/Chrome"), linux: path.join(xdg, "google-chrome"), win: path.join(L, "Google", "Chrome", "User Data"), reg: "Software\\Google\\Chrome" },
    { name: "Chrome Beta", mac: mac("Google/Chrome Beta"), linux: path.join(xdg, "google-chrome-beta"), win: path.join(L, "Google", "Chrome Beta", "User Data"), reg: "Software\\Google\\Chrome" },
    { name: "Chrome Canary", mac: mac("Google/Chrome Canary"), linux: null, win: path.join(L, "Google", "Chrome SxS", "User Data"), reg: "Software\\Google\\Chrome" },
    { name: "Chromium", mac: mac("Chromium"), linux: path.join(xdg, "chromium"), win: path.join(L, "Chromium", "User Data"), reg: "Software\\Chromium" },
    { name: "Microsoft Edge", mac: mac("Microsoft Edge"), linux: path.join(xdg, "microsoft-edge"), win: path.join(L, "Microsoft", "Edge", "User Data"), reg: "Software\\Microsoft\\Edge" },
    { name: "Brave", mac: mac("BraveSoftware/Brave-Browser"), linux: path.join(xdg, "BraveSoftware", "Brave-Browser"), win: path.join(L, "BraveSoftware", "Brave-Browser", "User Data"), reg: "Software\\BraveSoftware\\Brave-Browser" },
    { name: "Arc", mac: mac("Arc/User Data"), linux: null, win: null, reg: null },
  ];
  return list
    .map((b) => ({ ...b, dir: IS_WIN ? b.win : IS_MAC ? b.mac : b.linux }))
    .filter((b) => b.dir && fs.existsSync(b.dir));
}

// On Windows the manifest can live anywhere; the registry key points at it.
function manifestDir(b) {
  return IS_WIN ? stateDir() : path.join(b.dir, "NativeMessagingHosts");
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`);
}

function reg(args) {
  return spawnSync("reg", args, { encoding: "utf8", windowsHide: true });
}

function wrapperPath() {
  return path.join(stateDir(), IS_WIN ? "periscope-host.cmd" : "periscope-host.sh");
}

function optionValue(argv, name) {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

// Known security holes in the running Node.js: a warning, never a stop, since
// Periscope still works; the helper and MCP server run on this Node.
function nodeSecurityWarning() {
  const s = nodeSecurity(process.version);
  if (s.ok) return;
  warn(s.reason === "end-of-life"
    ? `Node.js ${process.version} no longer gets security fixes. Install a current release (${s.upgradeTo} or newer) and run setup again.`
    : `Node.js ${process.version} has security fixes missing (fixed in ${s.upgradeTo}, as of ${NODE_SECURITY.checked}). Upgrade Node.js and run setup again.`);
}

// ── Install ──────────────────────────────────────────────────────────────────

function writeWrapper() {
  fs.mkdirSync(stateDir(), { recursive: true });
  const w = wrapperPath();
  const node = NODE;
  if (IS_WIN) {
    fs.writeFileSync(w, `@echo off\r\n"${node}" "${HOST_JS}" %*\r\n`);
  } else {
    fs.writeFileSync(w, `#!/bin/sh\n# Generated by periscope setup. Chrome starts this with a minimal environment.\nexec "${node}" "${HOST_JS}" "$@"\n`);
    fs.chmodSync(w, 0o755);
  }
  return w;
}

function hostManifest(wrapper) {
  return {
    name: HOST_NAME,
    description: "Periscope: connects the browser extension to your AI tools",
    path: wrapper,
    type: "stdio",
    allowed_origins: [`chrome-extension://${EXT_ID}/`],
  };
}

// Every install of a CLI we can find: the one on PATH first, then known folders.
function installsOf(b) {
  const seen = new Set();
  return [chatLib.locate(b), ...b.candidates()].filter((p) => p && fs.existsSync(p) && !seen.has(p) && seen.add(p));
}

function versionOf(b, p) {
  const shell = IS_WIN && /\.(cmd|bat)$/i.test(p);
  const r = spawnSync(shell ? [`"${p}"`, ...b.versionArgs].join(" ") : p, shell ? [] : b.versionArgs, {
    encoding: "utf8", shell, timeout: 20000, windowsHide: true,
    env: { ...process.env, PATH: [path.dirname(p), process.env.PATH].join(path.delimiter) },
  });
  return r.status === 0 ? (r.stdout || "").trim().split("\n")[0] : null;
}

// The first install that runs and is new enough: people often have an old
// copy left behind next to the one they actually use.
function pickInstall(b) {
  const rejected = [];
  for (const p of installsOf(b)) {
    const v = versionOf(b, p);
    if (!v) { rejected.push(`${p} (did not run)`); continue; }
    if (b.minVersion && !chatLib.versionAtLeast(v, b.minVersion)) { rejected.push(`${p} (${v}; ${b.minVersion} or later needed)`); continue; }
    return { path: p, version: v, rejected };
  }
  return { path: null, rejected };
}

function chooseChat(requested) {
  const backends = chatLib.loadBackends();
  const order = (BRAND.chatBackends ?? Object.keys(backends)).filter((id) => backends[id]);
  if (requested) {
    const [id, model] = requested.split(":");
    const b = backends[id];
    if (!b) return { error: `Unknown chat CLI "${id}". Available: ${order.join(", ")}` };
    const pick = pickInstall(b);
    return { backend: b, ...pick, model: model || undefined, missing: !pick.path };
  }
  const rejected = [];
  for (const id of order) {
    const b = backends[id];
    if (b.needsModel) continue; // needs an explicit --chat id:model
    const pick = pickInstall(b);
    rejected.push(...pick.rejected);
    if (pick.path) return { backend: b, ...pick, rejected };
  }
  return { backend: backends[order[0]], path: null, missing: true, rejected };
}

async function selectClients(requested) {
  const all = await loadClients();
  const order = (BRAND.mcpClients ?? Object.keys(all)).filter((id) => all[id]);
  if (requested === "none") return [];
  if (requested === "all") return order.map((id) => all[id]);
  if (requested) {
    return requested.split(",").map((s) => s.trim()).filter(Boolean).map((id) => {
      if (!all[id]) throw new Error(`Unknown MCP client "${id}". Available: ${order.join(", ")}`);
      return all[id];
    });
  }
  return order.map((id) => all[id]).filter((cl) => { try { return cl.detect(); } catch { return false; } });
}

async function install(argv) {
  console.log(bold(`\n${BRAND.product ?? "Periscope"}${BRAND.tagline ? ` ${BRAND.tagline}` : ""}: setup\n`));
  console.log(dim(`repo      ${REPO}\nextension ${EXT_ID}`));

  step("1. Checking prerequisites");
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 18) { bad(`Node.js ${process.version} is too old; install Node 18 or newer.`); process.exit(1); }
  ok(`Node.js ${process.version} (${NODE})`);
  nodeSecurityWarning();
  const found = browsers();
  if (!found.length) { bad("No Chrome, Edge, Brave or Chromium profile found. Install one and run setup again."); process.exit(1); }

  step("2. Registering the native helper");
  const wrapper = writeWrapper();
  ok(`helper launcher: ${wrapper}`);
  const manifest = hostManifest(wrapper);
  for (const b of found) {
    const file = path.join(manifestDir(b), `${HOST_NAME}.json`);
    writeJson(file, manifest);
    if (IS_WIN && b.reg) {
      const r = reg(["add", `HKCU\\${b.reg}\\NativeMessagingHosts\\${HOST_NAME}`, "/ve", "/t", "REG_SZ", "/d", file, "/f"]);
      if (r.status !== 0) { bad(`${b.name}: registry write failed: ${r.stderr.trim()}`); continue; }
    }
    ok(b.name);
  }
  const old = await legacy();
  const removed = old ? old.cleanup({ browsers: found, manifestDir, reg, IS_WIN, readJson, writeJson }) : 0;
  if (removed) ok(`removed ${removed} leftover entr${removed === 1 ? "y" : "ies"} from older versions`);

  step("3. Chat in the side panel");
  const chat = chooseChat(optionValue(argv, "--chat"));
  const cfg = readJson(CONFIG, {});
  if (chat.error) { bad(chat.error); process.exit(1); }
  if (chat.backend) {
    cfg.chat = { id: chat.backend.id, path: chat.path ?? null, ...(chat.model ? { model: chat.model } : {}) };
    if (chat.missing) warn(`${chat.backend.label} not found. ${chat.backend.install} Browser control from MCP clients works without it.`);
    else ok(`${chat.backend.label} ${chat.version}${chat.model ? ` (${chat.model})` : ""}: ${chat.path}`);
    for (const r of chat.rejected ?? []) warn(`skipped ${r}`);
  }

  step("4. Connecting MCP clients");
  let clients = [];
  const requestedClients = optionValue(argv, "--clients");
  try { clients = await selectClients(requestedClients); } catch (err) { bad(err.message); process.exit(1); }
  const registered = [];
  for (const cl of clients) {
    // Asked for by name but not on this machine: say so instead of a confusing tool error.
    let found = false;
    try { found = cl.detect(); } catch {}
    if (!found) { warn(`${cl.label}: not installed, nothing to register. Install it, then run setup again.`); continue; }
    try {
      cl.register(SERVER); registered.push(cl.id); ok(`${cl.label}: ${cl.where}`);
      const a = cl.approvals?.(SERVER);
      if (a && a.approved < a.total) console.log(dim(`      It asks before ${a.total - a.approved} tools that act on pages (click, type, navigate). To skip those prompts: node scripts/setup.mjs --approve-all-tools`));
    }
    catch (err) { bad(`${cl.label}: ${err.message}`); }
  }
  if (!clients.length) warn(`No MCP clients registered. Point your MCP client at: ${NODE} ${MCP_JS}`);
  // A named list (--clients codex) adds to what earlier runs registered; the default run,
  // "all" and "none" describe the full set, so they replace it.
  const adds = requestedClients && !["all", "none"].includes(requestedClients);
  cfg.clients = adds ? [...new Set([...(Array.isArray(cfg.clients) ? cfg.clients : []), ...registered])] : registered;
  writeJson(CONFIG, cfg);

  // A helper that Chrome started earlier keeps running the old code and the
  // old shell profile until the browser restarts; replace it now.
  const running = await bridgeRequest("restart");
  if (running?.restarting) ok(`Restarted the running helper (pid ${running.hostPid}); Chrome starts the new one in a few seconds.`);

  step("5. Load the extension (one time)");
  console.log(`  In Chrome open ${bold("chrome://extensions")}, turn on ${bold("Developer mode")}, click ${bold("Load unpacked")} and pick:`);
  console.log(`    ${bold(EXT_DIR)}`);
  console.log(`  It should show ID ${bold(EXT_ID)}. Already loaded? Click its reload button instead.`);
  console.log(`\n  Then: click the Periscope icon (or press Alt+Shift+B)${registered.length ? ", and reload MCP servers in your agent" : ""}.`);
  console.log(`  Check everything any time with: ${bold("node scripts/setup.mjs --doctor")}\n`);
}

// ── Doctor ───────────────────────────────────────────────────────────────────

/** One request to the running helper over the bridge; null if none answers. */
function bridgeRequest(type, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const s = net.createConnection(bridgePath());
    const done = (r) => { clearTimeout(t); s.destroy(); resolve(r); };
    const t = setTimeout(() => done(null), timeoutMs);
    let buf = "";
    s.on("connect", () => {
      s.write(`${JSON.stringify({ type: "hello", clientId: type === "status" ? "doctor" : "setup" })}\n`);
      s.write(`${JSON.stringify({ id: "r1", type })}\n`);
    });
    s.on("data", (d) => {
      buf += d;
      for (const line of buf.split("\n")) {
        try { const m = JSON.parse(line); if (m.id === "r1") done(m.result ?? {}); } catch {}
      }
    });
    s.on("error", () => done(null));
  });
}

async function bridgeStatus(timeoutMs = 2500) {
  const r = await bridgeRequest("status", timeoutMs);
  return r ? { ok: true, ...r } : { ok: false, error: "no helper answered" };
}

function mcpSelfTest() {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [MCP_JS], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const t = setTimeout(() => { p.kill(); resolve({ ok: false, error: "no answer in 5s" }); }, 5000);
    p.stdout.on("data", (d) => {
      out += d;
      const lines = out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
      const list = lines.find((m) => m?.id === 2);
      if (list) { clearTimeout(t); p.kill(); resolve({ ok: true, tools: list.result.tools.length, protocol: lines.find((m) => m?.id === 1)?.result?.protocolVersion }); }
    });
    p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "doctor", version: "1" } } })}\n`);
    p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  });
}

async function doctor() {
  console.log(bold("\nPeriscope doctor\n"));
  let problems = 0;
  const fail = (m) => { bad(m); problems++; };
  const cfg = readJson(CONFIG, {});

  step("Prerequisites");
  ok(`Node.js ${process.version} (${NODE})`);
  nodeSecurityWarning();
  const chat = chatLib.resolveChat();
  if (chat?.path) {
    const r = await new Promise((res) => chatLib.checkChat(chat, res));
    r.ok ? ok(`${chat.backend.label} ${r.version} at ${chat.path}`) : warn(`${chat.backend.label} at ${chat.path} did not run: ${r.error}`);
    // Chrome starts the helper outside any terminal, so a key exported only in
    // this terminal is not enough; check what a fresh login shell provides.
    for (const key of chat.backend.requiredEnv ?? []) {
      const clean = { ...process.env };
      delete clean[key];
      const found = IS_WIN ? process.env[key] : (await chatLib.loadShellEnv(clean))[key];
      found
        ? ok(`${key} is set${IS_WIN ? "" : " in your login shell"}`)
        : warn(`${key} is not set${IS_WIN ? " as a user environment variable" : " in your shell profile"}, so ${chat.backend.label} cannot answer in the side panel. ${IS_WIN ? `Run: setx ${key} <value>` : `Add \`export ${key}=...\` to ~/.zshrc (or your shell's profile)`}, then restart Chrome.`);
    }
  } else warn(`No chat CLI found for the side panel. ${chat?.backend?.install ?? ""}`.trim());

  step("Native helper registration");
  const wrapper = wrapperPath();
  fs.existsSync(wrapper) ? ok(`launcher ${wrapper}`) : fail(`launcher missing: ${wrapper} (run setup)`);
  const launcherNode = fs.existsSync(wrapper) ? /"([^"]+)"/.exec(fs.readFileSync(wrapper, "utf8").replace(/^#.*$/gm, ""))?.[1] : null;
  if (launcherNode && !fs.existsSync(launcherNode)) fail(`the launcher starts ${launcherNode}, which no longer exists (a Node.js upgrade removes the old version). Run setup again.`);
  for (const b of browsers()) {
    const file = path.join(manifestDir(b), `${HOST_NAME}.json`);
    const m = readJson(file, null);
    if (!m) { fail(`${b.name}: no host manifest at ${file}`); continue; }
    if (!m.allowed_origins?.includes(`chrome-extension://${EXT_ID}/`)) { fail(`${b.name}: manifest allows a different extension ID`); continue; }
    if (!fs.existsSync(m.path)) { fail(`${b.name}: manifest points at missing ${m.path}`); continue; }
    if (IS_WIN && b.reg) {
      const r = reg(["query", `HKCU\\${b.reg}\\NativeMessagingHosts\\${HOST_NAME}`, "/ve"]);
      if (r.status !== 0 || !r.stdout.includes(file)) { fail(`${b.name}: registry key missing or wrong`); continue; }
    }
    ok(b.name);
  }

  step("MCP clients");
  const all = await loadClients();
  const registered = await registeredClients(all, cfg);
  if (!registered.length) warn("setup has not registered an MCP client (use --clients, or add the server by hand)");
  for (const cl of registered) {
    if (cl.missing) { warn(`${cl.id}: not supported by this version`); continue; }
    const r = cl.check(SERVER);
    r.ok ? ok(`${cl.label}: ${r.detail}`) : fail(`${cl.label}: ${r.detail}`);
    const a = r.ok ? cl.approvals?.(SERVER) : null;
    if (a && a.approved < a.total) warn(`${cl.label} asks you before ${a.total - a.approved} of the ${a.total} tools (clicks, typing, navigation). To let it use them without asking: node scripts/setup.mjs --approve-all-tools`);
    else if (a) ok(`${cl.label} uses all ${a.total} tools without asking`);
  }
  const old = await legacy();
  for (const note of old?.leftovers?.({ readJson }) ?? []) warn(note);
  const self = await mcpSelfTest();
  self.ok ? ok(`MCP server answers: protocol ${self.protocol}, ${self.tools} tools`) : fail(`MCP server self-test failed: ${self.error}`);

  step("Live connection");
  const st = await bridgeStatus();
  if (st.ok) {
    ok(`bridge ${bridgePath()} is up (helper ${st.hostVersion}, pid ${st.hostPid})`);
    if (st.browsers?.length > 1) ok(`${st.browsers.length} Chrome profiles connected: ${st.browsers.map((b) => `${b.name || b.id}${b.default ? " (default)" : ""}`).join(", ")}`);
    st.extension?.version ? ok(`extension ${st.extension.version} connected`) : warn("helper is running but the extension has not said hello yet");
  } else {
    fail(`bridge not reachable (${st.error}). Is Chrome open with the Periscope extension loaded and enabled?`);
    console.log(dim(`      Extension ID must be ${EXT_ID}; load unpacked from ${EXT_DIR}`));
  }

  const log = logPath("host");
  if (fs.existsSync(log)) {
    const tail = fs.readFileSync(log, "utf8").trim().split("\n").slice(-6);
    console.log(dim(`\n  last helper log lines (${log}):`));
    for (const l of tail) console.log(dim(`    ${l}`));
  }

  console.log(problems ? `\n${red(`${problems} problem${problems === 1 ? "" : "s"} found.`)} Fix the first one and run --doctor again.\n` : `\n${green("All good.")}\n`);
  process.exitCode = problems ? 1 : 0;
}

// ── Uninstall ────────────────────────────────────────────────────────────────

async function uninstall() {
  console.log(bold("\nPeriscope: uninstall\n"));
  const running = await bridgeRequest("restart");
  if (running?.restarting) ok(`stopped the running helper (pid ${running.hostPid})`);
  const found = browsers();
  for (const b of found) {
    const file = path.join(manifestDir(b), `${HOST_NAME}.json`);
    if (fs.existsSync(file)) { fs.unlinkSync(file); ok(`${b.name}: removed host manifest`); }
    if (IS_WIN && b.reg) reg(["delete", `HKCU\\${b.reg}\\NativeMessagingHosts\\${HOST_NAME}`, "/f"]);
  }
  const old = await legacy();
  old?.cleanup({ browsers: found, manifestDir, reg, IS_WIN, readJson, writeJson });
  const all = await loadClients();
  for (const cl of await registeredClients(all, readJson(CONFIG, {}))) {
    if (!cl.missing && cl.unregister(SERVER.name)) ok(`${cl.label}: removed "${SERVER.name}"`);
  }
  try { fs.rmSync(stateDir(), { recursive: true, force: true }); ok(`removed ${stateDir()}`); } catch {}
  console.log(`\n  Finally remove the extension itself from chrome://extensions.\n`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log("Usage: node scripts/setup.mjs [--chat <id>[:model]] [--clients <a,b|all|none>] [--approve-all-tools] | --doctor | --uninstall");
} else if (argv.includes("--doctor")) {
  await doctor();
} else if (argv.includes("--uninstall")) {
  await uninstall();
} else {
  await install(argv);
  if (argv.includes("--check")) await doctor();
}
