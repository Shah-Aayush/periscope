/**
 * Shared pieces for the end-to-end harness: a fixture web server, a throwaway
 * Chrome with the unpacked extension loaded over CDP, and an MCP client that
 * talks to the real MCP server -> native host -> extension chain.
 *
 * Stock Chrome 137+ ignores --load-extension, so the extension is installed
 * with the CDP command Extensions.loadUnpacked, which needs
 * --enable-unsafe-extension-debugging. The profile is a temp directory; the
 * browser you normally use is never touched.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const EXT_DIR = path.join(REPO, "extension");
export const EXT_ID = JSON.parse(fs.readFileSync(path.join(REPO, "shared", "extension-id.json"), "utf8")).extensionId;
export const TEST_PIPE = process.platform === "win32" ? "\\\\.\\pipe\\periscope-e2e" : path.join(os.tmpdir(), "periscope-e2e.sock");

const CHROME_PATHS = {
  win32: ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"],
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
  linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"],
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Fixture server ───────────────────────────────────────────────────────────

export function startServer(port = 8765) {
  const root = path.join(REPO, "test-pages");
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml" };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    if (url.pathname === "/api/slow") {
      // For single-page app fixtures: answers after ?ms= milliseconds.
      const t = setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ rows: [{ name: "staging-deploy", created: "2 Dec 2026" }, { name: "local-dev", created: "9 Dec 2026" }] }));
      }, Math.min(Number(url.searchParams.get("ms")) || 0, 600000));
      res.on("close", () => clearTimeout(t));
      return;
    }
    if (url.pathname === "/api/tickets") {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (d) => { body += d; });
        req.on("end", () => { res.writeHead(201, { "Content-Type": "application/json" }); res.end(JSON.stringify({ id: 1043, received: JSON.parse(body || "{}") })); });
        return;
      }
      if (url.searchParams.get("page") === "2") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "database timeout", apiKey: "sk-live-abcdefghijklmnopqrstuvwx" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: 1041 }, { id: 1042 }]));
      return;
    }
    let file = path.join(root, decodeURIComponent(url.pathname));
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  // The same pages as another site, for frame tests: "localhost" on the next
  // port is a different site from 127.0.0.1, so Chrome puts its frames in a
  // process of their own, as it does for a cloud console's frames.
  const others = [];
  const listenOther = (host) => new Promise((resolve) => {
    const other = http.createServer((req, res) => server.emit("request", req, res));
    other.once("error", () => resolve()); // no IPv6 here, say
    other.listen(port + 1, host, () => { others.push(other); resolve(); });
  });
  const close = server.close.bind(server);
  server.close = (cb) => { for (const o of others) o.close(); return close(cb); };
  return new Promise((resolve) => server.listen(port, "127.0.0.1", async () => {
    await listenOther("127.0.0.1");
    await listenOther("::1");
    resolve(server);
  }));
}

// ── Chrome ───────────────────────────────────────────────────────────────────

/**
 * On macOS and Linux, Chrome started with --user-data-dir looks for native
 * messaging hosts only in <user-data-dir>/NativeMessagingHosts, not in the
 * normal per-user folder setup writes to. (Windows uses the registry, which is
 * shared.) Point the throwaway profile at the launcher setup installed.
 */
function registerHostForProfile(profile) {
  if (process.platform === "win32") return;
  const { stateDir } = createRequire(import.meta.url)(path.join(REPO, "shared", "bridge-path.js"));
  const launcher = path.join(stateDir(), "periscope-host.sh");
  if (!fs.existsSync(launcher)) throw new Error(`${launcher} not found; run node scripts/setup.mjs first`);
  const dir = path.join(profile, "NativeMessagingHosts");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "dev.periscope.host.json"), JSON.stringify({
    name: "dev.periscope.host", description: "Periscope (e2e profile)", path: launcher, type: "stdio",
    allowed_origins: [`chrome-extension://${EXT_ID}/`],
  }, null, 2));
}

// A port nothing is listening on. A fixed port let a Chrome left over from an
// earlier run (or someone else's) answer instead of the one this run started.
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

/**
 * Run setup for the test browser. On macOS and Linux it gets a home and state
 * folder of its own, so the Periscope you use is neither re-registered nor
 * restarted. (Windows registers native hosts in the registry, which is shared.)
 */
export function runSetup() {
  const env = { ...process.env, PERISCOPE_PIPE: TEST_PIPE };
  if (process.platform !== "win32") {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "periscope-state-"));
    process.once("exit", () => { try { fs.rmSync(state, { recursive: true, force: true }); } catch {} });
    process.env.PERISCOPE_STATE_DIR = env.PERISCOPE_STATE_DIR = state; // the browser, helper and MCP server started later use it too
    env.HOME = path.join(state, "home");
    for (const d of ["Library/Application Support/Google/Chrome", ".config/google-chrome"]) fs.mkdirSync(path.join(env.HOME, d), { recursive: true });
  }
  return spawnSync(process.execPath, [path.join(REPO, "scripts", "setup.mjs"), "--clients", "none"], { encoding: "utf8", env });
}

const running = new Set();
// Never leave a test Chrome behind, even when the run is interrupted.
function stopAllNow() { for (const c of running) killTree(c); }
process.once("exit", stopAllNow);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { stopAllNow(); process.exit(130); });

// A test Chrome left running keeps its helper on the shared test bridge, and
// the next run's tool calls then go to that old browser.
function killTree({ proc, profile }) {
  if (process.platform !== "win32") { try { proc?.kill(); } catch {} return; }
  if (proc?.pid) spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  // Chrome can relaunch itself under a new process id, so also stop whatever
  // runs with this run's own (unique, temporary) profile folder, and only that.
  if (profile) {
    const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${profile.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    spawnSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });
  }
}

/**
 * realistic: leave out the flags that keep hidden pages rendering, so background
 * tabs and minimized or covered windows are throttled as in a normal Chrome.
 */
export async function launchChrome({ port, env = {}, headless = false, realistic = false, extraArgs = [] } = {}) {
  const bin = process.env.PERISCOPE_CHROME ?? CHROME_PATHS[process.platform]?.find((p) => fs.existsSync(p));
  if (!bin) throw new Error("Chrome not found; set PERISCOPE_CHROME");
  port ??= await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "periscope-e2e-"));
  registerHostForProfile(profile);
  const args = [
    `--remote-debugging-port=${port}`,
    `--remote-allow-origins=http://127.0.0.1:${port}`,
    `--user-data-dir=${profile}`,
    "--enable-unsafe-extension-debugging",
    "--no-first-run", "--no-default-browser-check", "--disable-search-engine-choice-screen",
    "--window-size=1440,960",
    // Keep rendering when another window covers this one (the same flags Puppeteer
    // uses), so results do not depend on what else is on screen.
    ...(realistic ? [] : ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling"]),
    ...(headless ? ["--headless=new"] : []),
    ...extraArgs,
    "about:blank",
  ];
  const proc = spawn(bin, args, { env: { ...process.env, ...env }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) break; } catch {}
    await sleep(150);
  }
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const chrome = { proc, port, profile, version };
  running.add(chrome);
  return chrome;
}

export async function stopChrome(chrome) {
  if (!chrome) return;
  running.delete(chrome);
  killTree(chrome);
  await sleep(800);
  try { fs.rmSync(chrome.profile, { recursive: true, force: true }); } catch {}
}

/** Minimal CDP client over the built-in WebSocket. */
export async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const conn = {
    onEvent: null, // set to receive CDP events (e.g. Page.screencastFrame)
    send: (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); }),
    close: () => ws.close(),
  };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    else if (m.method) conn.onEvent?.(m);
  };
  return conn;
}

export async function loadExtension(chrome) {
  const b = await cdpConnect(chrome.version.webSocketDebuggerUrl);
  const r = await b.send("Extensions.loadUnpacked", { path: EXT_DIR });
  b.close();
  return r.id;
}

export async function pageTargets(chrome) {
  return (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).filter((t) => t.type === "page");
}

/** CDP session on the page whose URL contains `match`, for screenshots from outside the extension. */
export async function attachPage(chrome, match) {
  const t = (await pageTargets(chrome)).find((p) => p.url.includes(match));
  if (!t) throw new Error(`no page matching ${match}`);
  return cdpConnect(t.webSocketDebuggerUrl);
}

/**
 * Viewport centre of a button inside Periscope's page overlay (a closed shadow
 * root, which page scripts cannot see but CDP's DOM tree can). label matches
 * the button text, e.g. "Stop", "Resume", "Continue".
 */
export async function findOverlayButton(conn, label = "Stop") {
  const { root } = await conn.send("DOM.getDocument", { depth: -1, pierce: true });
  let found = null;
  const text = (n) => (n.nodeValue ?? "") + (n.children ?? []).map(text).join("");
  const walk = (n, inOverlay) => {
    if (found) return;
    const here = inOverlay || n.nodeName === "PERISCOPE-OVERLAY";
    if (here && n.nodeName === "BUTTON" && text(n).trim() === label) { found = n; return; }
    for (const c of [...(n.shadowRoots ?? []), ...(n.children ?? [])]) walk(c, here);
  };
  walk(root, false);
  if (!found) return null;
  const { model } = await conn.send("DOM.getBoxModel", { backendNodeId: found.backendNodeId });
  const q = model.border;
  return { x: Math.round((q[0] + q[4]) / 2), y: Math.round((q[1] + q[5]) / 2) };
}

// ── MCP ──────────────────────────────────────────────────────────────────────

export async function mcpClient(env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(REPO, "mcp-server", "index.js")],
    env: { ...process.env, ...env },
    stderr: "inherit",
  });
  const client = new Client({ name: "periscope-e2e", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

export function textOf(result) {
  return (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
}
