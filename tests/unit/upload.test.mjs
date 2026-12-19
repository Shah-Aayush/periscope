// File upload: the helper's path checks and reads (native-host/handover.js) and
// the shared rules (extension/bg/handover.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const host = createRequire(import.meta.url)(path.join(REPO, "native-host", "handover.js"));
const H = await import(pathToFileURL(path.join(REPO, "extension", "bg", "handover.js")));
const unix = process.platform !== "win32";

function layout() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "periscope-upload-")));
  const kyc = path.join(base, "kyc");
  const outside = path.join(base, "private");
  fs.mkdirSync(path.join(kyc, "scans"), { recursive: true });
  fs.mkdirSync(path.join(kyc, ".git"), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(kyc, "passport.pdf"), "%PDF-1.7 passport");
  fs.writeFileSync(path.join(kyc, "scans", "address.png"), "\x89PNG address");
  fs.writeFileSync(path.join(kyc, ".env"), "TOKEN=x");
  fs.writeFileSync(path.join(kyc, ".git", "config"), "[core]");
  fs.writeFileSync(path.join(outside, "id_rsa"), "-----BEGIN KEY-----");
  return { base, kyc, outside };
}

test("a file inside an allowed folder passes, with name, size, type and identity", () => {
  const { kyc } = layout();
  const r = host.checkFile({ path: path.join(kyc, "passport.pdf"), roots: [kyc] });
  assert.equal(r.ok, true);
  assert.equal(r.name, "passport.pdf");
  assert.equal(r.size, 17);
  assert.equal(r.mime, "application/pdf");
  assert.match(r.id, /^\d+:\d+:17:\d+$/);
  assert.equal(host.checkFile({ path: path.join(kyc, "scans", "address.png"), roots: [kyc] }).mime, "image/png");
});

// On a case-insensitive disk (the macOS default) an allowed folder typed in other
// letters is the same folder: ~/downloads must allow files in ~/Downloads.
function caseInsensitiveDisk(dir) {
  const flipped = path.join(path.dirname(dir), path.basename(dir).toUpperCase());
  return flipped !== dir && fs.existsSync(flipped);
}

test("an allowed folder typed in other capitals still matches on a case-insensitive disk", (t) => {
  const { kyc } = layout();
  if (!caseInsensitiveDisk(kyc)) return t.skip("this disk tells capitals apart");
  const typed = path.join(path.dirname(kyc), "KYC");
  const r = host.checkFile({ path: path.join(kyc, "passport.pdf"), roots: [typed] });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.realPath, path.join(kyc, "passport.pdf"));
  // The file named in other capitals resolves to the same file too.
  assert.equal(host.checkFile({ path: path.join(typed, "PASSPORT.pdf"), roots: [kyc] }).ok, true);
  // Other capitals never widen the folder: a sibling stays outside.
  const { outside } = layout();
  assert.equal(host.checkFile({ path: path.join(outside, "id_rsa"), roots: [typed] }).ok, false);
});

test("paths outside the allowed folders are refused, also through ..", () => {
  const { kyc, outside } = layout();
  for (const p of [path.join(outside, "id_rsa"), path.join(kyc, "..", "private", "id_rsa"), "/etc/passwd"]) {
    const r = host.checkFile({ path: p, roots: [kyc] });
    assert.equal(r.ok, false, p);
    assert.match(r.reason, /not inside a folder the user allowed/);
  }
});

test("a symlink inside an allowed folder that leads out of it is refused", { skip: !unix }, () => {
  const { kyc, outside } = layout();
  fs.symlinkSync(path.join(outside, "id_rsa"), path.join(kyc, "innocent.pdf"));
  fs.symlinkSync(outside, path.join(kyc, "more"));
  const a = host.checkFile({ path: path.join(kyc, "innocent.pdf"), roots: [kyc] });
  assert.equal(a.ok, false);
  assert.match(a.reason, /link to somewhere else/);
  assert.equal(host.checkFile({ path: path.join(kyc, "more", "id_rsa"), roots: [kyc] }).ok, false);
});

test("an allowed folder that is itself a link works, and links within it are fine", { skip: !unix }, () => {
  const { base, kyc } = layout();
  const alias = path.join(base, "docs-link");
  fs.symlinkSync(kyc, alias);
  fs.symlinkSync(path.join(kyc, "passport.pdf"), path.join(kyc, "latest.pdf"));
  assert.equal(host.checkFile({ path: path.join(alias, "passport.pdf"), roots: [alias] }).ok, true);
  assert.equal(host.checkFile({ path: path.join(kyc, "latest.pdf"), roots: [kyc] }).name, "passport.pdf");
});

test("hidden files and hidden folders are never uploaded", () => {
  const { kyc } = layout();
  for (const p of [path.join(kyc, ".env"), path.join(kyc, ".git", "config")]) {
    const r = host.checkFile({ path: p, roots: [kyc] });
    assert.equal(r.ok, false, p);
    assert.match(r.reason, /hidden/);
  }
});

test("folders, missing files, relative paths and large files are refused plainly", () => {
  const { kyc } = layout();
  assert.match(host.checkFile({ path: path.join(kyc, "scans"), roots: [kyc] }).reason, /not a regular file/);
  assert.match(host.checkFile({ path: path.join(kyc, "nope.pdf"), roots: [kyc] }).reason, /no file at/);
  assert.match(host.checkFile({ path: "kyc/passport.pdf", roots: [kyc] }).reason, /absolute path/);
  const big = path.join(kyc, "video.mp4");
  fs.writeFileSync(big, "");
  fs.truncateSync(big, host.MAX_UPLOAD_BYTES + 1);
  assert.match(host.checkFile({ path: big, roots: [kyc] }).reason, /limited to 25 MB/);
});

test("no folders, missing folders, the whole disk or home folder: uploads are off", () => {
  const { kyc } = layout();
  const file = path.join(kyc, "passport.pdf");
  for (const roots of [[], undefined, ["/nonexistent/folder"], ["/"], [os.homedir()], ["~"]]) {
    const r = host.checkFile({ path: file, roots });
    assert.equal(r.ok, false, JSON.stringify(roots));
    assert.match(r.reason, /No upload folder/);
  }
});

test("~ in the file path and the folder is the user's home", () => {
  const home = fs.realpathSync(os.homedir());
  const dir = fs.mkdtempSync(path.join(home, ".periscope-test-")); // hidden: refused even though inside
  try {
    const visible = fs.mkdtempSync(path.join(dir, "v"));
    fs.writeFileSync(path.join(visible, "a.txt"), "a");
    const rel = path.relative(home, visible);
    assert.match(host.checkFile({ path: `~/${rel}/a.txt`, roots: [`~/${rel}`] }).reason ?? "", /^$/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the read returns exactly the bytes, in chunks that join into one base64 string", () => {
  const { kyc } = layout();
  const file = path.join(kyc, "scan.jpg");
  const bytes = Buffer.alloc(host.CHUNK_BYTES * 2 + 12345);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
  fs.writeFileSync(file, bytes);
  const check = host.checkFile({ path: file, roots: [kyc] });
  const chunks = [];
  const r = host.readApprovedFile({ path: file, roots: [kyc], id: check.id }, (d) => chunks.push(d));
  assert.equal(r.ok, true);
  assert.equal(chunks.length, 3);
  for (const c of chunks) assert.ok(c.length * 1.0 < 1024 * 1024, "each chunk fits one native message");
  assert.ok(Buffer.from(chunks.join(""), "base64").equals(bytes));
  assert.equal(r.mime, "image/jpeg");
});

test("a file swapped or changed after the user approved it is not uploaded", { skip: !unix }, () => {
  const { kyc, outside } = layout();
  const file = path.join(kyc, "passport.pdf");
  const check = host.checkFile({ path: file, roots: [kyc] });
  // Swapped for a link to a private file:
  fs.renameSync(file, path.join(kyc, "old.pdf"));
  fs.symlinkSync(path.join(outside, "id_rsa"), file);
  let r = host.readApprovedFile({ path: file, roots: [kyc], id: check.id }, () => assert.fail("read a swapped file"));
  assert.equal(r.ok, false);
  // Replaced by other content of the same name:
  fs.unlinkSync(file);
  fs.writeFileSync(file, "%PDF-1.7 something else entirely");
  r = host.readApprovedFile({ path: file, roots: [kyc], id: check.id }, () => assert.fail("read a changed file"));
  assert.equal(r.ok, false);
  assert.match(r.reason, /changed after the user approved it/);
});

test("accept attributes, folder shapes and sizes", () => {
  assert.equal(H.acceptAllows(".pdf,.png,.jpg", "passport.PDF", "application/pdf"), true);
  assert.equal(H.acceptAllows("image/*", "a.png", "image/png"), true);
  assert.equal(H.acceptAllows("image/*", "a.pdf", "application/pdf"), false);
  assert.equal(H.acceptAllows("", "a.exe", "application/octet-stream"), true);
  assert.equal(H.validFolder("~/Documents/KYC"), true);
  assert.equal(H.validFolder("/Users/aarav/Uploads"), true);
  assert.equal(H.validFolder("C:\\Users\\aarav\\Uploads"), true);
  assert.equal(H.validFolder("Documents"), false);
  assert.equal(H.validFolder(""), false);
  assert.equal(H.humanSize(17), "17 bytes");
  assert.equal(H.humanSize(1536), "1.5 KB");
  assert.equal(H.humanSize(3 * 1048576), "3.0 MB");
});

test("trusted upload sites: what the user may enter", () => {
  assert.equal(H.uploadSite("example.com"), "example.com");
  assert.equal(H.uploadSite("  https://Manage.Example.com/o/x?y=1 "), "manage.example.com");
  assert.equal(H.uploadSite("example.com."), "example.com");
  assert.equal(H.uploadSite("localhost"), "localhost");
  // never a whole top-level domain, a wildcard or nothing
  for (const bad of ["com", "*.example.com", "", "   ", "http://", "exa mple.com"]) assert.equal(H.uploadSite(bad), null, bad);
});

test("trusted upload sites: which pages skip the approval", () => {
  const sites = ["example.com"];
  assert.equal(H.uploadSkipsApproval("https://example.com/settings", sites), true);
  assert.equal(H.uploadSkipsApproval("https://manage.example.com/o/a/settings", sites), true);
  // look-alikes, other sites and plain http never skip
  assert.equal(H.uploadSkipsApproval("https://notexample.com/", sites), false);
  assert.equal(H.uploadSkipsApproval("https://example.com.evil.net/", sites), false);
  assert.equal(H.uploadSkipsApproval("http://example.com/", sites), false);
  assert.equal(H.uploadSkipsApproval("https://other.org/", sites), false);
  assert.equal(H.uploadSkipsApproval("file:///Users/a/x.html", sites), false);
  assert.equal(H.uploadSkipsApproval("not a url", sites), false);
  // an empty or missing list means every upload asks
  assert.equal(H.uploadSkipsApproval("https://example.com/", []), false);
  assert.equal(H.uploadSkipsApproval("https://example.com/", undefined), false);
  // local development over http
  assert.equal(H.uploadSkipsApproval("http://localhost:3000/", ["localhost"]), true);
  assert.equal(H.uploadSkipsApproval("http://127.0.0.1:8765/", ["127.0.0.1"]), true);
  assert.equal(H.uploadSkipsApproval("http://10.0.0.5/", ["10.0.0.5"]), false);
});
