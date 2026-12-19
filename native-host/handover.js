"use strict";
/**
 * handover.js: the helper's side of secret hand-over and file upload.
 *
 * Both are approved by the user in the extension first; the extension then
 * asks the helper to do the part that needs the local machine.
 *
 * Secret hand-over: run one command the user put on their allow-list (as an
 * argument list, never through a shell) and write the value to its stdin.
 * The command's output is discarded unread, nothing about the value is logged,
 * and the answer is only "delivered" with a character count, or why not.
 *
 * File upload: check that a path is a regular file inside one of the folders
 * the user allowed (after resolving symlinks, so a link cannot point out of
 * them, and never a hidden file or folder), then read it, checking again that
 * it is still the same file the user approved.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const RUN_TIMEOUT_MS = 12000; // with the 40 s approval, the call stays inside a 60 s client timeout
const MAX_SECRET_CHARS = 64 * 1024;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const CHUNK_BYTES = 384 * 1024; // a multiple of 3, so the base64 chunks join without padding; native messaging allows 1 MB per message to Chrome

// ── Secret hand-over ─────────────────────────────────────────────────────────

/** A command from the allow-list: 1 to 32 plain strings, the first one the program. */
function validArgv(argv) {
  return Array.isArray(argv) && argv.length >= 1 && argv.length <= 32 &&
    argv.every((a) => typeof a === "string" && a.length > 0 && a.length <= 1000 && !a.includes("\0"));
}

function expandHome(p) {
  return p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/** The program to run: an absolute path (or ~/...), or a name looked up on PATH. */
function findProgram(cmd, env) {
  const expanded = expandHome(cmd);
  const isExec = (p) => { try { return fs.statSync(p).isFile() && (process.platform === "win32" || (fs.accessSync(p, fs.constants.X_OK), true)); } catch { return false; } };
  if (path.isAbsolute(expanded)) return isExec(expanded) ? expanded : null;
  if (expanded.includes("/") || expanded.includes("\\")) return null; // relative paths depend on a working folder: not allowed
  const exts = process.platform === "win32" ? [".exe", ""] : [""];
  for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) { const p = path.join(dir, cmd + ext); if (isExec(p)) return p; }
  }
  return null;
}

/**
 * Run argv with value on stdin. Resolves { ok, chars } or { ok: false, reason }.
 * reason never contains the value or anything the command printed.
 */
function deliverSecret({ argv, value }, env = process.env) {
  return new Promise((resolve) => {
    if (!validArgv(argv)) return resolve({ ok: false, reason: "The destination command is not valid. Check it in Periscope settings." });
    if (typeof value !== "string" || !value.length) return resolve({ ok: false, reason: "There was no value to send." });
    if (value.length > MAX_SECRET_CHARS) return resolve({ ok: false, reason: `The value is longer than ${MAX_SECRET_CHARS} characters, so it was not sent.` });
    const program = findProgram(argv[0], env);
    if (!program) return resolve({ ok: false, reason: `The destination's program "${argv[0]}" was not found or cannot be run. Use its full path in Periscope settings.` });
    let child;
    let settled = false;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    try {
      // Output is discarded unread ("ignore"), so a command that echoes its
      // input cannot bring the value back to anyone.
      child = spawn(program, argv.slice(1), { stdio: ["pipe", "ignore", "ignore"], env, cwd: os.homedir(), shell: false, windowsHide: true });
    } catch {
      return done({ ok: false, reason: "The destination command could not be started." });
    }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} done({ ok: false, reason: `The destination command did not finish within ${RUN_TIMEOUT_MS / 1000} s, so it was stopped.` }); }, RUN_TIMEOUT_MS);
    child.on("error", () => done({ ok: false, reason: "The destination command could not be started." }));
    child.on("exit", (code, signal) => {
      if (code === 0) done({ ok: true, chars: value.length });
      else done({ ok: false, reason: `The destination command failed (${signal ? `stopped by ${signal}` : `exit code ${code}`}). Its output is not shown, since it could contain the value.` });
    });
    child.stdin.on("error", () => {}); // a command that exits without reading stdin
    child.stdin.end(value);
  });
}

// ── File upload ──────────────────────────────────────────────────────────────

const MIME = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".heic": "image/heic", ".svg": "image/svg+xml", ".txt": "text/plain", ".csv": "text/csv",
  ".json": "application/json", ".xml": "application/xml", ".zip": "application/zip",
  ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4",
};

/**
 * realpath of an allowed folder, or null if it does not exist. The whole disk
 * and the whole home folder are never allowed, whatever the settings say
 * (Settings refuses them too).
 */
function realRoot(root) {
  try {
    const r = canonical(expandHome(String(root)));
    if (r === path.parse(r).root || r === canonical(os.homedir())) return null;
    return fs.statSync(r).isDirectory() ? r : null;
  } catch { return null; }
}

/**
 * The resolved path as the disk spells it. On a case-insensitive disk (the
 * macOS default) a folder typed as ~/downloads is the same folder as
 * ~/Downloads; the native realpath returns the disk's own spelling, so an
 * allowed folder and a file inside it always compare equal. The JavaScript
 * realpath keeps the typed case, which made such a file look outside.
 */
function canonical(p) {
  return fs.realpathSync.native(p);
}

/** Where real (a resolved path) sits inside one of roots, or null. */
function containing(real, roots) {
  for (const root of roots) {
    const rel = path.relative(root, real);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return { root, rel };
  }
  return null;
}

/** Whether a path, or a folder on its way, is a symbolic link. */
function isLink(p) {
  let cur = path.resolve(p);
  while (cur !== path.dirname(cur)) {
    try { if (fs.lstatSync(cur).isSymbolicLink()) return true; } catch { /* missing parts are not links */ }
    cur = path.dirname(cur);
  }
  return false;
}

/**
 * Check a file the agent named. Resolves { ok, name, size, realPath, root, mime, id }
 * or { ok: false, reason }. id identifies this exact file (device, inode, size, mtime).
 */
function checkFile({ path: wanted, roots }) {
  const realRoots = (Array.isArray(roots) ? roots : []).map(realRoot).filter(Boolean);
  if (!realRoots.length) return { ok: false, reason: "No upload folder is set up (or none of them exists). Ask the user to add one in Periscope settings." };
  if (typeof wanted !== "string" || !wanted.trim()) return { ok: false, reason: "Pass the path of the file to upload." };
  const expanded = expandHome(wanted.trim());
  if (!path.isAbsolute(expanded)) return { ok: false, reason: "Pass an absolute path (or one starting with ~/)." };
  let real;
  try { real = canonical(expanded); } catch { return { ok: false, reason: `There is no file at ${wanted}.` }; }
  // Checked on the resolved path, so a symlink inside an allowed folder that
  // points elsewhere is refused like any other outside path.
  const inside = containing(real, realRoots);
  if (!inside) return { ok: false, reason: `${wanted} is not inside a folder the user allowed for uploads${isLink(expanded) ? " (it is a link to somewhere else)" : ""}.` };
  if (inside.rel.split(path.sep).some((part) => part.startsWith("."))) return { ok: false, reason: `${wanted} is a hidden file or inside a hidden folder, and those are never uploaded.` };
  let st;
  try { st = fs.statSync(real); } catch { return { ok: false, reason: `There is no file at ${wanted}.` }; }
  if (!st.isFile()) return { ok: false, reason: `${wanted} is not a regular file.` };
  if (st.size > MAX_UPLOAD_BYTES) return { ok: false, reason: `${path.basename(real)} is ${(st.size / 1048576).toFixed(1)} MB; uploads are limited to ${MAX_UPLOAD_BYTES / 1048576} MB.` };
  return {
    ok: true, name: path.basename(real), size: st.size, realPath: real, root: inside.root,
    mime: MIME[path.extname(real).toLowerCase()] ?? "application/octet-stream",
    lastModified: Math.round(st.mtimeMs),
    id: `${st.dev}:${st.ino}:${st.size}:${Math.round(st.mtimeMs)}`,
  };
}

/**
 * Read the file the user approved, in chunks for native messaging. Checks again
 * that it is inside the allowed folders and is the same file (id) as approved,
 * so it cannot be swapped between the card and the upload.
 */
function readApprovedFile({ path: wanted, roots, id }, onChunk) {
  const again = checkFile({ path: wanted, roots });
  if (!again.ok) return again;
  if (again.id !== id) return { ok: false, reason: `${again.name} changed after the user approved it, so it was not uploaded. Ask again.` };
  let fd;
  try {
    fd = fs.openSync(again.realPath, "r");
    // The open file must still be the approved one (no swap between check and open).
    const st = fs.fstatSync(fd);
    if (`${st.dev}:${st.ino}:${st.size}:${Math.round(st.mtimeMs)}` !== id) return { ok: false, reason: `${again.name} changed after the user approved it, so it was not uploaded. Ask again.` };
    const buf = Buffer.alloc(CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK_BYTES, total);
      if (!n) break;
      total += n;
      if (total > again.size) return { ok: false, reason: `${again.name} grew while it was read, so it was not uploaded.` };
      onChunk(buf.subarray(0, n).toString("base64"));
    }
    return { ok: true, name: again.name, size: total, mime: again.mime, lastModified: again.lastModified };
  } catch {
    return { ok: false, reason: `${again.name} could not be read.` };
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch {}
  }
}

module.exports = { deliverSecret, checkFile, readApprovedFile, findProgram, validArgv, MAX_UPLOAD_BYTES, CHUNK_BYTES };
