/**
 * content.js: Periscope isolated-world bridge.
 *
 * - Relays console entries from content-main.js to the service worker, batched
 *   so a chatty page cannot flood the extension.
 * - Remembers the last right-clicked element for "Ask about this element".
 */
(() => {
  if (globalThis.__periscopeBridge) return;
  globalThis.__periscopeBridge = true;

  let queue = [];
  let timer = null;

  function flush() {
    timer = null;
    if (!queue.length) return;
    const entries = queue;
    queue = [];
    try { chrome.runtime.sendMessage({ type: "SL_CONSOLE", entries }).catch(() => {}); } catch {}
  }

  document.addEventListener("__periscope_console__", (e) => {
    queue.push(e.detail);
    if (queue.length > 200) queue.splice(0, queue.length - 200);
    // Next tick: coalesces a synchronous burst without holding entries back.
    if (!timer) timer = setTimeout(flush, 0);
  });

  let lastContextTarget = null;
  document.addEventListener("contextmenu", (e) => { lastContextTarget = e.composedPath()[0] ?? e.target; }, true);

  function describeElement(el) {
    if (!el || el.nodeType !== 1) return null;
    const cs = getComputedStyle(el);
    const styles = {};
    for (const k of ["display", "position", "width", "height", "margin", "padding", "color", "backgroundColor", "fontSize",
      "fontFamily", "fontWeight", "lineHeight", "border", "borderRadius", "opacity", "visibility", "overflow", "zIndex",
      "flexDirection", "justifyContent", "alignItems", "gridTemplateColumns", "whiteSpace", "textOverflow", "cursor"]) styles[k] = cs[k];
    const r = el.getBoundingClientRect();
    let selector = el.tagName.toLowerCase();
    if (el.id) selector += `#${CSS.escape(el.id)}`;
    else if (typeof el.className === "string" && el.className.trim()) selector += el.className.trim().split(/\s+/).slice(0, 3).map((c) => `.${CSS.escape(c)}`).join("");
    const html = el.outerHTML ?? "";
    return {
      selector,
      tag: el.tagName.toLowerCase(),
      text: (el.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
      outerHTML: html.length > 3000 ? `${html.slice(0, 3000)}…` : html,
      box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      styles,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "SL_INSPECT_TARGET") {
      sendResponse({ element: describeElement(lastContextTarget) });
    }
  });
})();
