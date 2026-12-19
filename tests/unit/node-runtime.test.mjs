// Which Node.js setup registers, and the security check on it.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { stableNodePath, nodeSecurity } = await import(pathToFileURL(path.join(REPO, "scripts", "node-runtime.mjs")));

// A fake file system: link -> target, and the set of real files.
const fakeRealpath = (links, files) => (p) => {
  if (links[p]) return links[p];
  if (files.includes(p)) return p;
  throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
};

test("Homebrew: the stable link on PATH is registered, not the versioned Cellar folder", () => {
  const cellar = "/opt/homebrew/Cellar/node/26.6.0/bin/node";
  const got = stableNodePath({
    execPath: cellar,
    pathEnv: "/usr/bin:/opt/homebrew/bin:/usr/local/bin",
    platform: "darwin",
    realpath: fakeRealpath({ "/opt/homebrew/bin/node": cellar, "/usr/local/bin/node": "/usr/local/lib/node22/node" }, [cellar, "/usr/local/lib/node22/node"]),
  });
  assert.equal(got, "/opt/homebrew/bin/node");
});

test("a node earlier on PATH that is a different Node is never picked", () => {
  const running = "/opt/homebrew/Cellar/node/26.6.0/bin/node";
  const got = stableNodePath({
    execPath: running,
    pathEnv: "/usr/local/bin",
    platform: "darwin",
    realpath: fakeRealpath({ "/usr/local/bin/node": "/usr/local/lib/node22/node" }, [running, "/usr/local/lib/node22/node"]),
  });
  assert.equal(got, running, "falls back to the running Node when no PATH entry is the same file");
});

test("relative PATH entries are skipped", () => {
  const running = "/opt/n/bin/node";
  const got = stableNodePath({
    execPath: running,
    pathEnv: ".:bin:/opt/n/bin",
    platform: "linux",
    realpath: fakeRealpath({ "node": running, "bin/node": running }, [running]),
  });
  assert.equal(got, running);
});

test("Windows: node.exe and ; separators", () => {
  const running = "C:\\Program Files\\nodejs\\node.exe";
  const got = stableNodePath({
    execPath: running,
    pathEnv: "C:\\Windows;C:\\Program Files\\nodejs",
    platform: "win32",
    realpath: fakeRealpath({}, [running]),
  });
  assert.equal(got, running);
});

test("an unreadable execPath is returned as is", () => {
  assert.equal(stableNodePath({ execPath: "/gone/node", pathEnv: "/usr/bin", platform: "linux", realpath: fakeRealpath({}, []) }), "/gone/node");
});

test("security: patched, unpatched, end of life and newer lines", () => {
  const table = { checked: "2026-12-19", patched: { 22: "22.24.0", 24: "24.24.0", 26: "26.15.1" } };
  assert.deepEqual(nodeSecurity("v26.15.1", table), { ok: true });
  assert.deepEqual(nodeSecurity("v26.16.0", table), { ok: true });
  assert.deepEqual(nodeSecurity("v26.6.0", table), { ok: false, reason: "unpatched", upgradeTo: "26.15.1" });
  assert.deepEqual(nodeSecurity("v26.15.0", table), { ok: false, reason: "unpatched", upgradeTo: "26.15.1" });
  assert.deepEqual(nodeSecurity("v22.14.0", table), { ok: false, reason: "unpatched", upgradeTo: "22.24.0" });
  assert.deepEqual(nodeSecurity("v20.19.0", table), { ok: false, reason: "end-of-life", upgradeTo: "26.15.1" });
  assert.deepEqual(nodeSecurity("v25.2.0", table), { ok: false, reason: "end-of-life", upgradeTo: "26.15.1" });
  assert.deepEqual(nodeSecurity("v28.0.0", table), { ok: true });
});
