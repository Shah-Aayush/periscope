#!/usr/bin/env node
/**
 * Releases: a zip of what users need, checksums, notes, a tag and a GitHub release.
 *
 *   node scripts/release.mjs pack    <version> [--ref <commit>] [--out <dir>] [--exclude <path>]...
 *   node scripts/release.mjs notes   <version> [--ref <commit>]
 *   node scripts/release.mjs publish <version> [--ref <commit>] [--exclude <path>]... [--title <text>] [--latest]
 *
 * --ref defaults to HEAD. The zip is built from the committed tree at that ref
 * (never from local files), without tests and screenshots, and with the version
 * stamped into the extension manifest, the helper and the MCP server, so an
 * older commit can be released under the version it became.
 * Notes come from the "## <version>" section of CHANGELOG.md at HEAD, plus
 * install and upgrade steps. publish tags the ref (dated like the commit),
 * pushes the tag and creates the release with gh. If a step fails (a server
 * error, say), run publish again: it picks up where it stopped. See docs/distributions.md.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_EXCLUDES = ["tests", "test-pages", "docs/images", "docs/media"];

// Where each component keeps its version, and how to rewrite it.
const STAMPS = [
  { file: "extension/manifest.json", re: /("version"\s*:\s*")[^"]+(")/ },
  { file: "native-host/host.js", re: /(const HOST_VERSION = ")[^"]+(")/ },
  { file: "mcp-server/index.js", re: /(const SERVER_VERSION = ")[^"]+(")/ },
];

function die(msg) { console.error(`release: ${msg}`); process.exit(1); }
function args(name) { const out = []; process.argv.forEach((a, i) => { if (a === name && process.argv[i + 1]) out.push(process.argv[i + 1]); }); return out; }
const arg = (name) => args(name)[0];

function git(a, opts = {}) {
  const r = spawnSync("git", ["-C", REPO, ...a], { encoding: opts.encoding ?? "utf8", maxBuffer: 1 << 28, env: { ...process.env, ...opts.env } });
  if (r.status !== 0 && !opts.allowFail) die(`git ${a.join(" ")} failed: ${r.stderr}`);
  return r.status === 0 ? r.stdout : null;
}
const show = (ref, file) => git(["show", `${ref}:${file}`], { allowFail: true });

function product() {
  const name = JSON.parse(show("HEAD", "extension/manifest.json")).name;
  return { name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") };
}

function checkVersion(v) { if (!/^\d+\.\d+\.\d+$/.test(v ?? "")) die(`version must look like 1.2.3, got "${v}"`); }

// ── pack ─────────────────────────────────────────────────────────────────────

function pack(version, ref, outDir, extraExcludes) {
  const { slug } = product();
  const sha = git(["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  const base = `${slug}-${version}`;
  fs.mkdirSync(outDir, { recursive: true });
  const zip = path.join(outDir, `${base}.zip`);

  const excludes = [...DEFAULT_EXCLUDES, ...extraExcludes];
  const virtual = [];
  for (const { file, re } of STAMPS) {
    const text = show(sha, file);
    if (text == null || !re.test(text)) continue;
    const stamped = text.replace(re, `$1${version}$2`);
    if (stamped === text) continue;
    excludes.push(file);
    virtual.push(`--add-virtual-file=${base}/${file}:${stamped}`);
  }
  git(["archive", "--format=zip", `--prefix=${base}/`, ...virtual, "-o", zip, sha, "--", ".", ...excludes.map((e) => `:(exclude)${e}`)]);

  const sum = crypto.createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
  const sums = path.join(outDir, "SHA256SUMS");
  fs.writeFileSync(sums, `${sum}  ${path.basename(zip)}\n`);
  const kb = Math.round(fs.statSync(zip).size / 1024);
  console.log(`packed ${sha.slice(0, 7)} as ${path.basename(zip)} (${kb} KB)${virtual.length ? `, version stamped in ${virtual.length} file(s)` : ""}`);
  return { zip, sums, sha };
}

// ── notes ────────────────────────────────────────────────────────────────────

function changelogSection(version) {
  const text = show("HEAD", "CHANGELOG.md") ?? "";
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${version}` || l.startsWith(`## ${version} `));
  if (start < 0) die(`CHANGELOG.md has no "## ${version}" section; write it first`);
  let end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join("\n").trim();
}

function notes(version, ref) {
  const { slug } = product();
  const sha = git(["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  const date = git(["log", "-1", "--format=%ad", "--date=short", sha]).trim();
  const brand = JSON.parse(show("HEAD", "extension/brand.json") ?? "{}");
  const zip = `${slug}-${version}.zip`;
  const out = [`Released ${date}.`, "", changelogSection(version), ""];
  if (show(sha, "scripts/setup.mjs") != null) {
    out.push(
      "### Install",
      `1. Download \`${zip}\` below and unzip it into a folder you will keep.`,
      "2. In that folder, run `node scripts/setup.mjs`.",
      "3. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension` folder.",
      `4. Press **Alt+Shift+B** for the side panel, and refresh MCP servers in ${brand.agent ?? "your MCP client"}.`,
      "",
      "### Upgrade",
      "Unzip over your existing folder, run `node scripts/setup.mjs` again, then click the reload button on Periscope in `chrome://extensions`.",
      "",
      "Something not working? `node scripts/setup.mjs --doctor` says which part is broken.",
    );
  } else {
    out.push("### Install", `Download \`${zip}\` below. The setup steps for this version are in the README.md inside it.`);
  }
  out.push("", `\`SHA256SUMS\` has the checksum of \`${zip}\`.`);
  return out.join("\n");
}

// ── publish ──────────────────────────────────────────────────────────────────

function remote() {
  const url = git(["remote", "get-url", "origin"]).trim();
  const m = url.match(/^(?:https?:\/\/|git@)([^/:]+)[/:]([^/]+)\/(.+?)(?:\.git)?$/);
  if (!m) die(`cannot read owner/repo from origin ${url}`);
  return { host: m[1], repo: `${m[1]}/${m[2]}/${m[3]}` };
}

// gh with retries: a server hiccup (HTTP 5xx) should not leave half a release.
function gh(host, a, { tries = 4, allowFail = false } = {}) {
  let r;
  for (let i = 1; i <= tries; i++) {
    r = spawnSync("gh", a, { encoding: "utf8", env: { ...process.env, GH_HOST: host } });
    if (r.status === 0 || !/\b5\d\d\b|timeout|Something went wrong|EOF/i.test(r.stderr)) break;
    if (i < tries) { console.log(`  gh ${a.slice(0, 2).join(" ")}: server error, retrying (${i}/${tries - 1})`); spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 3000)"]); }
  }
  if (r.status !== 0 && !allowFail) die(`gh ${a.slice(0, 2).join(" ")} failed: ${r.stderr}`);
  return r.status === 0 ? r.stdout : null;
}

// Each step checks what already exists, so running publish again after a
// failure finishes the release instead of starting over.
function publish(version, ref, extraExcludes, latest, title) {
  const tag = `v${version}`;
  if (ref === "HEAD" && git(["status", "--porcelain"]).trim()) die("the working tree has changes; commit them first");
  const { name } = product();
  const text = notes(version, ref); // fails early if the CHANGELOG section is missing
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `release-${version}-`));
  const { zip, sums, sha } = pack(version, ref, dir, extraExcludes);
  const notesFile = path.join(dir, "NOTES.md");
  fs.writeFileSync(notesFile, text);

  const tagged = git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], { allowFail: true })?.trim();
  if (tagged && tagged !== sha) die(`tag ${tag} already exists on another commit (${tagged.slice(0, 7)})`);
  if (!tagged) {
    // Date the tag like the commit it marks, so the history reads right.
    const when = git(["log", "-1", "--format=%cI", sha]).trim();
    git(["tag", "-a", tag, sha, "-m", `${name} ${version}`], { env: { GIT_COMMITTER_DATE: when } });
  }
  git(["push", "origin", `refs/tags/${tag}`]);

  const { host, repo } = remote();
  const existing = gh(host, ["release", "view", tag, "--repo", repo, "--json", "isDraft"], { tries: 2, allowFail: true });
  if (!existing) {
    gh(host, ["release", "create", tag, "--repo", repo, "--verify-tag", "--draft",
      "--title", title ?? `${name} ${version}`, "--notes-file", notesFile]);
  } else if (!JSON.parse(existing).isDraft) {
    die(`release ${tag} is already published`);
  }
  gh(host, ["release", "upload", tag, zip, sums, "--clobber", "--repo", repo]);
  const url = gh(host, ["release", "edit", tag, "--repo", repo, "--draft=false", `--latest=${latest ? "true" : "false"}`]);
  console.log(`released ${tag}: ${url.trim()}`);
}

// ── main ─────────────────────────────────────────────────────────────────────

const [cmd, version] = process.argv.slice(2);
checkVersion(version);
const ref = arg("--ref") ?? "HEAD";
if (cmd === "pack") pack(version, ref, path.resolve(arg("--out") ?? path.join(REPO, "dist")), args("--exclude"));
else if (cmd === "notes") console.log(notes(version, ref));
else if (cmd === "publish") publish(version, ref, args("--exclude"), process.argv.includes("--latest"), arg("--title"));
else die("usage: release.mjs pack|notes|publish <version> [--ref <commit>] [--out dir] [--exclude path]... [--title text] [--latest]");
