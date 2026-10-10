#!/usr/bin/env node
/**
 * Distributions ("flavors") built from this repository.
 *
 *   node scripts/flavor.mjs build  <flavor> --out <dir>    write the flavor into a checkout
 *   node scripts/flavor.mjs import <flavor> --from <dir>   bring core changes made there back here
 *   node scripts/flavor.mjs scan   <flavor> --dir <dir>    check a flavor tree for words it must not contain
 *
 * A flavor is a directory <name>/ (see flavorDir below for where it is found):
 *   flavor.json   "remove": globs of files this repo has that the flavor must not ship
 *                 "manifest": fields merged into extension/manifest.json
 *                 "forbidden": regexes that must not appear anywhere in the flavor
 *                 "allow": [{ file, pattern }] exceptions to "forbidden"
 *   overlay/      files that replace or add to this repo's files in the flavor
 *
 * Everything else ("core") is byte-identical in both places, which is what
 * makes "import" safe: it only ever copies core files. See docs/distributions.md.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function die(msg) { console.error(`flavor: ${msg}`); process.exit(1); }
function arg(name) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; }

function globToRegex(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
    else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Files git knows about in a working tree (tracked and untracked, not ignored), as forward-slash paths. */
function gitFiles(dir) {
  const r = spawnSync("git", ["-C", dir, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8" });
  if (r.status !== 0) die(`git ls-files failed in ${dir}: ${r.stderr}`);
  return r.stdout.split("\0").filter(Boolean).filter((f) => fs.existsSync(path.join(dir, f)));
}

/**
 * The source as committed at HEAD: { path: mode }. A flavor is built from
 * this, never from the working tree, so unfinished edits (even to tracked
 * files) cannot reach it.
 */
function committedTree(dir) {
  const r = spawnSync("git", ["-C", dir, "ls-tree", "-r", "-z", "HEAD"], { encoding: "utf8" });
  if (r.status !== 0) die(`git ls-tree failed in ${dir}: ${r.stderr}`);
  const tree = {};
  for (const entry of r.stdout.split("\0").filter(Boolean)) {
    const m = entry.match(/^(\d+) blob \S+\t(.+)$/);
    if (m) tree[m[2]] = m[1];
  }
  return tree;
}

function committedContent(dir, file) {
  // --filters: line endings and other .gitattributes conversions, as a checkout would write the file.
  const r = spawnSync("git", ["-C", dir, "cat-file", "--filters", `HEAD:${file}`], { maxBuffer: 1 << 28 });
  if (r.status !== 0) die(`git cat-file HEAD:${file} failed: ${r.stderr}`);
  return r.stdout;
}

function walk(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, base));
    else out.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return out;
}

// Flavors can live in this repo (flavors/<name>) or, for private ones, in a
// directory next to it: $PERISCOPE_FLAVORS/<name> or ../periscope-flavors/<name>.
function flavorDir(name) {
  const places = [process.env.PERISCOPE_FLAVORS, path.join(REPO, "flavors"), path.join(REPO, "..", "periscope-flavors")].filter(Boolean);
  for (const base of places) if (fs.existsSync(path.join(base, name, "flavor.json"))) return path.join(base, name);
  die(`no flavor "${name}" (looked in ${places.join(", ")})`);
}

function loadFlavor(name) {
  const dir = flavorDir(name);
  const f = JSON.parse(fs.readFileSync(path.join(dir, "flavor.json"), "utf8"));
  const overlayDir = path.join(dir, "overlay");
  return {
    ...f,
    overlayDir,
    overlay: fs.existsSync(overlayDir) ? walk(overlayDir) : [],
    removed: (f.remove ?? []).map(globToRegex),
  };
}

const isRemoved = (fl, file) => fl.removed.some((re) => re.test(file));
const isOverlay = (fl, file) => fl.overlay.includes(file) || file === "extension/manifest.json";
const same = (a, b) => fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

// ── build ────────────────────────────────────────────────────────────────────

function build(name, out) {
  const fl = loadFlavor(name);
  if (!out) die("pass --out <checkout dir>");
  if (!fs.existsSync(path.join(out, ".git"))) die(`${out} is not a git checkout`);
  if (path.resolve(out) === REPO) die("--out must be a different checkout");

  // Remove the flavor's current files, then write the new tree.
  for (const f of gitFiles(out)) fs.rmSync(path.join(out, f), { force: true });
  let n = 0;
  const tree = committedTree(REPO);
  for (const f of Object.keys(tree)) {
    if (isRemoved(fl, f) || fl.overlay.includes(f)) continue;
    fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
    fs.writeFileSync(path.join(out, f), committedContent(REPO, f)); n++;
  }
  const pending = spawnSync("git", ["-C", REPO, "status", "--porcelain"], { encoding: "utf8" }).stdout.trim();
  if (pending) console.log("note: this repo has uncommitted changes; the flavor gets the last commit only");
  for (const f of fl.overlay) { copy(path.join(fl.overlayDir, f), path.join(out, f)); n++; }

  const mPath = path.join(out, "extension", "manifest.json");
  const m = JSON.parse(fs.readFileSync(mPath, "utf8"));
  for (const [k, v] of Object.entries(fl.manifest ?? {})) m[k] = v && typeof v === "object" && !Array.isArray(v) ? { ...m[k], ...v } : v;
  fs.writeFileSync(mPath, `${JSON.stringify(m, null, 2)}\n`);

  // Drop directories emptied by the clean step.
  const prune = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === ".git" || e.name === "node_modules") continue;
      const p = path.join(d, e.name);
      prune(p);
      if (!fs.readdirSync(p).length) fs.rmdirSync(p);
    }
  };
  prune(out);

  // Windows checkouts do not carry the executable bit; copy it from the commit.
  for (const [f, mode] of Object.entries(tree)) {
    if (mode !== "100755" || isRemoved(fl, f) || !fs.existsSync(path.join(out, f))) continue;
    spawnSync("git", ["-C", out, "add", "--", f]);
    spawnSync("git", ["-C", out, "update-index", "--chmod=+x", "--", f]);
  }

  console.log(`wrote ${n} files to ${out}`);
  const problems = scan(name, out);
  const st = spawnSync("git", ["-C", out, "status", "--short"], { encoding: "utf8" }).stdout.trim();
  console.log(st ? `\nchanges in ${out}:\n${st}` : `\nno changes in ${out}`);
  if (problems) process.exitCode = 1;
}

// ── scan ─────────────────────────────────────────────────────────────────────

function scan(name, dir) {
  const fl = loadFlavor(name);
  const patterns = (fl.forbidden ?? []).map((p) => new RegExp(p, "gi"));
  // Names are checked for every file, images and videos included: their content cannot be read here.
  const pathPatterns = [...(fl.forbidden ?? []), ...(fl.forbiddenPaths ?? [])].map((p) => new RegExp(p, "i"));
  let problems = 0;
  for (const f of gitFiles(dir)) {
    const bad = pathPatterns.find((re) => re.test(f));
    if (bad) { problems++; console.log(`  forbidden name: ${f} (matches ${bad.source})`); }
    if (/\.(png|jpe?g|gif|woff2?|ico|mp4|webm|mov|zip)$/i.test(f)) continue;
    const allows = (fl.allow ?? []).filter((a) => a.file === f);
    if (allows.some((a) => a.pattern === "")) continue;
    const lines = fs.readFileSync(path.join(dir, f), "utf8").split("\n");
    lines.forEach((line, i) => {
      for (const re of patterns) {
        re.lastIndex = 0;
        const m = re.exec(`${f} ${line}`);
        if (!m) continue;
        if (allows.some((a) => new RegExp(a.pattern).test(line))) continue;
        problems++;
        console.log(`  forbidden "${m[0]}" in ${f}:${i + 1}: ${line.trim().slice(0, 120)}`);
      }
    });
  }
  console.log(problems ? `scan: ${problems} forbidden match${problems === 1 ? "" : "es"} in ${dir}` : `scan: clean (${name})`);
  return problems;
}

// ── import ───────────────────────────────────────────────────────────────────

function importBack(name, from) {
  const fl = loadFlavor(name);
  if (!from) die("pass --from <checkout dir>");
  const changed = [];
  const skipped = [];
  for (const f of gitFiles(from)) {
    if (isOverlay(fl, f)) { if (!same(path.join(from, f), path.join(fl.overlayDir, f)) && f !== "extension/manifest.json") skipped.push(f); continue; }
    if (isRemoved(fl, f)) continue;
    if (same(path.join(from, f), path.join(REPO, f))) continue;
    copy(path.join(from, f), path.join(REPO, f));
    changed.push(f);
  }
  // Core files deleted in the flavor.
  const theirs = new Set(gitFiles(from));
  const deleted = gitFiles(REPO).filter((f) => !isRemoved(fl, f) && !isOverlay(fl, f) && !theirs.has(f));
  console.log(changed.length ? `imported ${changed.length} core file(s):\n  ${changed.join("\n  ")}` : "no core changes to import");
  if (deleted.length) console.log(`\ndeleted in ${from} (not removed here; delete them by hand if intended):\n  ${deleted.join("\n  ")}`);
  if (skipped.length) console.log(`\noverlay files that differ in ${from} (edit the flavor overlay by hand):\n  ${skipped.join("\n  ")}`);
}

// ── main ─────────────────────────────────────────────────────────────────────

const [cmd, name] = process.argv.slice(2);
if (cmd === "build") build(name, arg("--out"));
else if (cmd === "import") importBack(name, arg("--from"));
else if (cmd === "scan") process.exitCode = scan(name, arg("--dir") ?? REPO) ? 1 : 0;
else die("usage: flavor.mjs build|import|scan <flavor> [--out dir | --from dir | --dir dir]");
