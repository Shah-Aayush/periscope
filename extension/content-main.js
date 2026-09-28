/**
 * content-main.js: runs in the page's own JS world at document_start.
 *
 * Wraps console methods and listens for uncaught errors before any page script
 * runs, and hands each entry to content.js (isolated world) with a DOM event.
 * The page cannot read anything back from us; we only observe.
 */
(() => {
  if (window.__PERISCOPE_CONSOLE__) return;
  Object.defineProperty(window, "__PERISCOPE_CONSOLE__", { value: true });

  const EVENT = "__periscope_console__";

  function stringify(a) {
    if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
    if (typeof a === "string") return a;
    if (typeof a === "object" && a !== null) {
      try { return JSON.stringify(a, null, 0).slice(0, 2000); } catch { return String(a); }
    }
    return String(a);
  }

  function forward(level, args, extra) {
    let text;
    try { text = args.map(stringify).join(" "); } catch { text = "(unserializable)"; }
    try {
      document.dispatchEvent(new CustomEvent(EVENT, { detail: { level, text: text.slice(0, 4000), url: location.href, ts: Date.now(), ...extra } }));
    } catch {}
  }

  for (const level of ["error", "warn", "info", "log", "debug"]) {
    const original = console[level];
    if (typeof original !== "function") continue;
    console[level] = function (...args) {
      forward(level, args);
      return original.apply(this, args);
    };
  }

  window.addEventListener("error", (e) => {
    if (e.target && e.target !== window) {
      // Resource failed to load (img, script, link). The network log has details.
      const src = e.target.src || e.target.href;
      if (src) forward("error", [`Failed to load resource: ${src}`], { source: "resource" });
      return;
    }
    forward("error", [e.error ?? `Uncaught ${e.message}`, e.filename ? `at ${e.filename}:${e.lineno}:${e.colno}` : ""], { source: "exception" });
  }, true);

  window.addEventListener("unhandledrejection", (e) => {
    forward("error", ["Unhandled promise rejection:", e.reason], { source: "exception" });
  });
})();
