/**
 * bg/handover.js: rules for secret hand-over destinations (browser_send_secret).
 *
 * A destination is a local command the user put on their allow-list in
 * Settings: { name, argv }. argv is an argument list (never a shell line). It
 * may contain one placeholder, {name}, which the agent fills with a label such
 * as the name of the secret to store; that label must look like an identifier,
 * so it can never become an option, a path or a second command.
 *
 * Pure functions, shared by the service worker, the side panel and the tests.
 */

export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const DEST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;

/** Exact (case-insensitive) match on the name the user gave. No fuzzy matching: a near miss is an error. */
export function findDestination(list, name) {
  if (typeof name !== "string" || !name.trim()) return null;
  const want = name.trim().toLowerCase();
  return (list ?? []).find((d) => d && typeof d.name === "string" && d.name.toLowerCase() === want && validDestination(d)) ?? null;
}

export function validDestination(d) {
  return !!d && DEST_NAME_RE.test(d.name ?? "") && Array.isArray(d.argv) && d.argv.length >= 1 && d.argv.length <= 32 &&
    d.argv.every((a) => typeof a === "string" && a.length > 0 && a.length <= 1000 && !a.includes("\0")) &&
    !d.argv[0].includes("{name}");
}

export function takesName(d) { return d.argv.some((a) => a.includes("{name}")); }

/** Why the label does not fit this destination, or "" when it does. */
export function secretNameError(d, name) {
  if (takesName(d)) {
    if (typeof name !== "string" || !name) return `Destination "${d.name}" needs a name for the value (for example API_TOKEN): pass name.`;
    if (!NAME_RE.test(name)) return "name may only use letters, digits, dot, dash and underscore, start with a letter or digit, and be at most 64 characters.";
    return "";
  }
  if (name != null && name !== "") return `Destination "${d.name}" does not take a name; leave name out.`;
  return "";
}

export function buildArgv(d, name) {
  return d.argv.map((a) => (a.includes("{name}") ? a.split("{name}").join(name) : a));
}

/** A value that is masked (all •••• or ****, or "sk-••••abcd"), so the real one is not on the page. */
export function isMasked(v) {
  const t = String(v ?? "").replace(/\s+/g, "");
  if (!t) return false;
  if (/^[•●*·∙⋅◦▪■]+$/.test(t)) return true;
  return /[•●]{4,}|\*{6,}/.test(t);
}

/**
 * Split a command line the way a shell would split words, with quotes and
 * backslashes, but with no expansion of any kind ($VAR, globs, ~ stay as typed;
 * the helper expands a leading ~ in the program path only). For the Settings form.
 */
export function parseCommandLine(line) {
  const out = [];
  let cur = "", inWord = false, quote = null;
  const s = String(line ?? "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && (s[i + 1] === '"' || s[i + 1] === "\\")) cur += s[++i];
      else cur += c;
    } else if (c === "'" || c === '"') { quote = c; inWord = true; }
    else if (c === "\\" && i + 1 < s.length) { cur += s[++i]; inWord = true; }
    else if (/\s/.test(c)) { if (inWord) { out.push(cur); cur = ""; inWord = false; } }
    else { cur += c; inWord = true; }
  }
  if (quote) throw new Error("A quote is not closed.");
  if (inWord) out.push(cur);
  return out;
}

/**
 * Whether a file input's accept attribute allows this file (".pdf,image/*").
 * Only used to warn the user on the approval: pages check this themselves.
 */
export function acceptAllows(accept, name, mime) {
  const parts = String(accept ?? "").split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return true;
  const n = String(name ?? "").toLowerCase();
  const m = String(mime ?? "").toLowerCase();
  return parts.some((p) => (p.startsWith(".") ? n.endsWith(p) : p.endsWith("/*") ? m.startsWith(p.slice(0, -1)) : m === p));
}

/** An upload folder as the user typed it: absolute, or starting with ~/. */
export function validFolder(f) {
  return typeof f === "string" && f.length <= 1000 && (f === "~" || f.startsWith("~/") || f.startsWith("/") || /^[A-Za-z]:[\\/]/.test(f)) && !f.includes("\0");
}

/**
 * A trusted upload site as the user typed it, as a bare lowercase hostname
 * ("manage.example.com" from "https://manage.example.com/path"), or null when
 * it is not one. A single word other than localhost (a whole top-level domain
 * such as "com") is refused, so one entry can never trust every site.
 */
export function uploadSite(input) {
  let h = String(input ?? "").trim().toLowerCase();
  if (!h) return null;
  try { h = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(h) ? h : `https://${h}`).hostname; } catch { return null; }
  h = h.replace(/\.$/, "");
  if (!h || h.length > 253 || h.includes("*")) return null;
  if (h !== "localhost" && h !== "[::1]" && !h.includes(".")) return null;
  return h;
}

/**
 * Whether a page may receive an upload from an allowed folder without the
 * per-file approval: an https page (or http on this computer: localhost,
 * 127.0.0.1, [::1]) whose host is one of
 * the user's trusted upload sites or a subdomain of one. Empty list: never.
 */
export function uploadSkipsApproval(url, sites) {
  if (!Array.isArray(sites) || !sites.length) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (!(u.protocol === "https:" || (u.protocol === "http:" && local))) return false;
  return sites.some((s) => typeof s === "string" && s && (host === s || host.endsWith(`.${s}`)));
}

export function humanSize(n) {
  if (n < 1024) return `${n} bytes`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

/** An argument list as one line for people to read, quoting what needs it (display only: nothing is ever run from this string). */
export function displayCommand(argv) {
  return argv.map((a) => (/^[\w@%+=:,./~{}-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
}
