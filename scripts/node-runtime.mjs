// Which Node.js setup registers, and whether that Node still gets security fixes.
// Pure functions (no output, no process exit) so tests can drive them.
import fs from "node:fs";
import path from "node:path";

// Lowest release of each Node.js line with no published security fix missing, and
// the date this table was checked against https://nodejs.org/dist/index.json.
// A line not listed here and older than the newest one listed no longer gets
// security fixes (odd lines and lines past end of life). A line newer than every
// listed one is assumed current. Update the table when Node.js ships a security release.
export const NODE_SECURITY = {
  checked: "2026-12-19",
  patched: { 22: "22.24.0", 24: "24.24.0", 26: "26.15.1" },
};

const parse = (v) => String(v).replace(/^v/, "").split(".").map((n) => Number(n) || 0);
const older = (a, b) => {
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
};

/**
 * Whether `version` (such as "v26.6.0") has known, already fixed vulnerabilities.
 * Returns { ok: true } or { ok: false, reason: "end-of-life" | "unpatched", upgradeTo }.
 */
export function nodeSecurity(version, table = NODE_SECURITY) {
  const major = parse(version)[0];
  const lines = Object.keys(table.patched).map(Number).sort((a, b) => a - b);
  const floor = table.patched[major];
  if (floor) return older(version, floor) ? { ok: false, reason: "unpatched", upgradeTo: floor } : { ok: true };
  if (major > lines[lines.length - 1]) return { ok: true };
  return { ok: false, reason: "end-of-life", upgradeTo: table.patched[lines[lines.length - 1]] };
}

/**
 * The path to register for running Node. process.execPath is the resolved file,
 * which for Homebrew and similar installs sits in a versioned folder
 * (/opt/homebrew/Cellar/node/26.6.0/bin/node) that the next upgrade deletes, so
 * the helper and the MCP server would stop starting. Prefer the first `node` on
 * PATH that is the same file (/opt/homebrew/bin/node): it follows upgrades.
 * Falls back to execPath when no PATH entry is the running Node.
 */
export function stableNodePath({
  execPath = process.execPath,
  pathEnv = process.env.PATH ?? "",
  platform = process.platform,
  realpath = (p) => fs.realpathSync(p),
} = {}) {
  const exe = platform === "win32" ? "node.exe" : "node";
  const delimiter = platform === "win32" ? ";" : ":";
  const lib = platform === "win32" ? path.win32 : path.posix;
  let target;
  try { target = realpath(execPath); } catch { return execPath; }
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir || !lib.isAbsolute(dir)) continue; // never a relative entry such as "."
    const candidate = lib.join(dir, exe);
    try { if (realpath(candidate) === target) return candidate; } catch {}
  }
  return execPath;
}
