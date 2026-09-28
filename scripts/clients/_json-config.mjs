// Shared helper for MCP clients configured through a JSON file that holds a
// map of servers (most of them: { "mcpServers": { name: { command, args } } }).
import fs from "node:fs";
import path from "node:path";

export function readJson(p, fallback) {
  try {
    const raw = fs.readFileSync(p, "utf8");
    return raw.trim() ? JSON.parse(raw) : {};
  } catch { return fallback; }
}

export function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`);
}

/**
 * @param o.id, o.label
 * @param o.file        config file path
 * @param o.detectDir   the client counts as installed if this directory exists
 * @param o.key         top-level map key (default "mcpServers")
 * @param o.entry       (server, previousEntry) => fields to set; other fields the
 *                      user added to the entry are kept
 */
export function jsonConfigClient({ id, label, file, detectDir, key = "mcpServers", entry }) {
  return {
    id, label, where: file, entry,
    detect: () => fs.existsSync(detectDir),
    register(server) {
      if (fs.existsSync(file) && readJson(file, null) === null) {
        throw new Error(`${file} is not valid JSON (comments are not supported); add Periscope by hand`);
      }
      const cfg = readJson(file, {});
      cfg[key] ??= {};
      const prev = cfg[key][server.name] ?? {};
      cfg[key][server.name] = { ...prev, ...entry(server, prev) };
      writeJson(file, cfg);
    },
    unregister(name) {
      const cfg = readJson(file, null);
      if (!cfg?.[key]?.[name]) return false;
      delete cfg[key][name];
      writeJson(file, cfg);
      return true;
    },
    check(server) {
      const e = readJson(file, null)?.[key]?.[server.name];
      if (!e) return { ok: false, detail: `not in ${file}` };
      if (e.disabled) return { ok: false, detail: `disabled in ${file}` };
      if (!(e.args ?? []).includes(server.script)) return { ok: false, detail: `points at ${(e.args ?? []).join(" ")}; run setup again` };
      return { ok: true, detail: file };
    },
  };
}
