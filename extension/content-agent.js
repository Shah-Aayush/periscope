/**
 * content-agent.js: Periscope in-page runtime (isolated world).
 *
 * Exposes globalThis.__periscope, which the service worker calls through
 * chrome.scripting.executeScript. Everything here is plain DOM: no page
 * scripts can see it (isolated world) and it never mutates the page except for
 * the overlay host element, which lives in a closed shadow root.
 *
 *   snapshot()  accessibility-style outline with stable element refs (e1, e2...)
 *   find()      search elements by text / label / selector
 *   getText()   readable Markdown of the page, secrets redacted
 *   target()    resolve a ref or selector to a clickable viewport point
 *   overlay     animated cursor, activity glow, highlight, hand-off card
 */
(() => {
  if (globalThis.__periscope) return;

  // ── Element refs ───────────────────────────────────────────────────────────
  // Refs are stable for the life of the document: the same element keeps the
  // same ref across snapshots, and a ref never points at a different element.

  const refToEl = new Map(); // "e12" -> WeakRef<Element>
  const elToRef = new WeakMap();
  let refCounter = 0;

  function refFor(el) {
    let ref = elToRef.get(el);
    if (ref && refToEl.get(ref)?.deref() === el) return ref;
    ref = `e${++refCounter}`;
    elToRef.set(el, ref);
    refToEl.set(ref, new WeakRef(el));
    return ref;
  }

  function byRef(ref) {
    const el = refToEl.get(String(ref).replace(/^ref=/, "").replace(/^f\d+:/, ""))?.deref();
    return el && el.isConnected ? el : null;
  }

  // Inside an iframe, refs carry the frame's name ("f3:e12") so the service
  // worker can route an action to this frame. The service worker names each
  // frame's document and passes the name with every call; the top page has none.
  let frameName = "";
  function setFrame(name) { if (typeof name === "string") frameName = name; }
  function label(el) { return frameName ? `${frameName}:${refFor(el)}` : refFor(el); }

  // ── Frames ─────────────────────────────────────────────────────────────────
  // Chrome gives a content script no way to tell which frame id an <iframe>
  // element holds, so each frame learns its place by a tag: the parent frame's
  // agent gives every <iframe> a random tag and posts it into that frame, whose
  // agent keeps it. The service worker then matches each frame's tag with the
  // parent that issued it, which gives the frame tree and where each frame
  // sits on the page. Cross-origin frames included.

  const TAG_KEY = "__periscopeFrameTag";
  const TAG_RE = /^pf[0-9a-f]{24}$/;
  let ownTag = null;
  const tagToFrame = new Map(); // tag -> WeakRef<HTMLIFrameElement>
  const frameToTag = new WeakMap();

  function onTag(e) {
    if (window.parent === window || e.source !== window.parent) return;
    const t = e.data && typeof e.data === "object" ? e.data[TAG_KEY] : null;
    if (typeof t !== "string" || !TAG_RE.test(t)) return;
    ownTag = t;
    // The page has no use for it; keep it out of the page's own handlers.
    e.stopImmediatePropagation();
  }
  // document.open() (a page writing a blank frame's document) removes every
  // listener on the window, this one too; adding the same function again is
  // a no-op when it is still there, so frameInfo() does it on every call.
  const listenForTag = () => { try { addEventListener("message", onTag, true); } catch {} };
  listenForTag();

  function tagOf(fe) {
    let t = frameToTag.get(fe);
    if (t) return t;
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    t = `pf${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    frameToTag.set(fe, t);
    tagToFrame.set(t, new WeakRef(fe));
    return t;
  }

  function frameByTag(tag) {
    const fe = tagToFrame.get(tag)?.deref();
    return fe && fe.isConnected ? fe : null;
  }

  const isFrameEl = (el) => el.tagName === "IFRAME" || el.tagName === "FRAME";

  /** Every <iframe>/<frame> in this document, open shadow roots included. */
  function frameElements(root = document, out = []) {
    for (const el of root.querySelectorAll("*")) {
      if (isFrameEl(el)) out.push(el);
      if (el.shadowRoot) frameElements(el.shadowRoot, out);
    }
    return out;
  }

  /** The focused element, through open shadow roots. */
  function deepActive() {
    let a = document.activeElement;
    while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function isEditable(el) {
    return !!el && (el.isContentEditable || el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !["checkbox", "radio", "submit", "button", "reset", "image", "file", "range", "color"].includes(el.type)));
  }

  /**
   * This frame's tag, its child frames (tag and content box in this frame's
   * viewport), and what has focus here. post: tag the child frames again (a
   * child that navigated has lost its tag).
   */
  function frameInfo({ post = false } = {}) {
    if (!ownTag) listenForTag();
    const children = [];
    for (const fe of frameElements()) {
      const tag = tagOf(fe);
      if (post) { try { fe.contentWindow?.postMessage({ [TAG_KEY]: tag }, "*"); } catch {} }
      const r = fe.getBoundingClientRect();
      let pl = 0, pt = 0;
      try { const cs = getComputedStyle(fe); pl = parseFloat(cs.paddingLeft) || 0; pt = parseFloat(cs.paddingTop) || 0; } catch {}
      children.push({
        tag, visible: isVisible(fe),
        x: r.left + fe.clientLeft + pl, y: r.top + fe.clientTop + pt,
        width: fe.clientWidth, height: fe.clientHeight,
      });
    }
    const a = deepActive();
    let active = null;
    if (a && isFrameEl(a)) active = { frame: tagOf(a) };
    else if (a && a !== document.body && a !== document.documentElement) {
      active = { label: describe(a), ref: label(a), editable: isEditable(a), password: a.type === "password" };
    }
    return { tag: ownTag, url: location.href, title: document.title, children, active, focused: document.hasFocus() };
  }

  /**
   * Whether a point in this frame's viewport lands on the child frame with
   * this tag, or on something covering it (a modal over the iframe).
   */
  function frameCover({ tag, x, y }) {
    const fe = frameByTag(tag);
    if (!fe) return { ok: false, error: "The frame is no longer on the page. Take a new browser_snapshot." };
    const hit = document.elementFromPoint(x, y);
    if (!hit || hit === fe || composedContains(fe, hit) || hit.tagName === "PERISCOPE-OVERLAY") return { ok: true };
    const cover = coverInfo(fe, hit);
    return { ok: true, coveredBy: cover.label, cover };
  }

  /** Text and selector checks for browser_wait_for, in this frame only. */
  function waitCheck({ text, textGone, selector }) {
    const body = document.body?.innerText ?? "";
    let sel = false;
    if (selector) { try { const el = document.querySelector(selector); sel = !!el && isVisible(el); } catch {} }
    return { text: !!text && body.includes(text), textGone: !!textGone && !body.includes(textGone), selector: sel };
  }

  /** Whether a selector matches here (the service worker asks frame by frame). */
  function hasSelector({ selector }) {
    try { return { ok: true, found: !!document.querySelector(selector) }; } catch (e) { return { ok: false, error: `Invalid selector: ${e.message}` }; }
  }

  // ── Visibility & roles ─────────────────────────────────────────────────────

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "TITLE", "PERISCOPE-OVERLAY"]);

  function isVisible(el) {
    if (!el.getClientRects().length) return false;
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /**
   * Whether a walk should go into el: it is visible, or it is a display:
   * contents wrapper (no box of its own, so isVisible says no, but its
   * children are laid out as if they were its parent's).
   */
  function isShown(el) {
    if (isVisible(el)) return true;
    try { return getComputedStyle(el).display === "contents"; } catch { return false; }
  }

  const INPUT_ROLES = {
    button: "button", submit: "button", reset: "button", image: "button",
    checkbox: "checkbox", radio: "radio", range: "slider", number: "spinbutton",
    search: "searchbox", email: "textbox", tel: "textbox", text: "textbox", url: "textbox",
    password: "textbox", date: "textbox", "datetime-local": "textbox", month: "textbox",
    time: "textbox", week: "textbox", color: "button", file: "button",
  };

  const TAG_ROLES = {
    A: (el) => (el.hasAttribute("href") ? "link" : null),
    BUTTON: () => "button", SELECT: (el) => (el.multiple || el.size > 1 ? "listbox" : "combobox"),
    TEXTAREA: () => "textbox", SUMMARY: () => "button", DETAILS: () => "group",
    H1: () => "heading", H2: () => "heading", H3: () => "heading", H4: () => "heading", H5: () => "heading", H6: () => "heading",
    NAV: () => "navigation", MAIN: () => "main", HEADER: () => "banner", FOOTER: () => "contentinfo",
    ASIDE: () => "complementary", FORM: () => "form", SECTION: (el) => (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : null),
    UL: () => "list", OL: () => "list", LI: () => "listitem", TABLE: () => "table", TR: () => "row",
    TH: () => "columnheader", TD: () => "cell", IMG: (el) => (el.getAttribute("alt") === "" ? null : "img"),
    DIALOG: () => "dialog", OPTION: () => "option", PROGRESS: () => "progressbar", IFRAME: () => "iframe",
    FIELDSET: () => "group", LABEL: () => null, P: () => "paragraph", PRE: () => "code", HR: () => "separator",
  };

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(/\s+/)[0];
    if (el.tagName === "INPUT") return INPUT_ROLES[(el.type || "text").toLowerCase()] ?? "textbox";
    const fn = TAG_ROLES[el.tagName];
    if (fn) return fn(el);
    if (el.isContentEditable && el.getAttribute("contenteditable") !== null) return "textbox";
    return null;
  }

  const INTERACTIVE_ROLES = new Set([
    "button", "link", "checkbox", "radio", "switch", "textbox", "searchbox", "combobox", "listbox",
    "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "slider", "spinbutton", "treeitem",
  ]);

  function isInteractive(el, role) {
    if (el.disabled && el.tagName !== "A") return true; // still worth listing, marked disabled
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.tagName === "INPUT" && el.type !== "hidden") return true;
    if (el.isContentEditable && el.getAttribute("contenteditable") !== null) return true;
    const ti = el.getAttribute("tabindex");
    if (ti !== null && Number(ti) >= 0) return true;
    if (el.hasAttribute("onclick")) return true;
    return false;
  }

  function looksClickable(el, parentClickable) {
    if (parentClickable) return false;
    try { return getComputedStyle(el).cursor === "pointer"; } catch { return false; }
  }

  // ── Accessible name (pragmatic subset of accname) ──────────────────────────

  function clean(s, max = 120) {
    // NUL is how frame markers are written (see frameMarker); page text never carries one.
    const t = String(s ?? "").replace(/\u0000/g, "").replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  }

  function textFromIds(ids, doc) {
    return ids.split(/\s+/).map((id) => doc.getElementById(id)?.textContent ?? "").join(" ");
  }

  function nameOf(el, role) {
    const doc = el.ownerDocument;
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) { const t = clean(textFromIds(labelledby, doc)); if (t) return t; }
    const aria = el.getAttribute("aria-label");
    if (aria?.trim()) return clean(aria);
    if (el.labels?.length) {
      const t = clean([...el.labels].map((l) => l.innerText || l.textContent).join(" "));
      if (t) return t;
    }
    if (el.tagName === "IMG" || (el.tagName === "INPUT" && el.type === "image")) {
      const alt = el.getAttribute("alt"); if (alt?.trim()) return clean(alt);
    }
    if (el.tagName === "INPUT" && ["submit", "button", "reset"].includes(el.type)) return clean(el.value || el.type);
    const nameFromContent = ["button", "link", "heading", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
      "option", "treeitem", "cell", "columnheader", "row", "checkbox", "radio", "switch", "listitem"];
    if (!role || nameFromContent.includes(role) || looksLikeTextContainer(el)) {
      const t = clean(el.innerText ?? el.textContent);
      if (t) return t;
    }
    const title = el.getAttribute("title"); if (title?.trim()) return clean(title);
    const ph = el.getAttribute("placeholder"); if (ph?.trim()) return clean(ph);
    return "";
  }

  function looksLikeTextContainer(el) {
    return el.children.length === 0 && (el.textContent ?? "").trim().length > 0;
  }

  // ── Snapshot ───────────────────────────────────────────────────────────────

  function attrsFor(el, role) {
    const out = [];
    if (role === "heading") out.push(`[level=${el.tagName.match(/^H(\d)$/)?.[1] ?? el.getAttribute("aria-level") ?? 2}]`);
    const checked = el.getAttribute("aria-checked") ?? (("checked" in el && (el.type === "checkbox" || el.type === "radio")) ? String(el.checked) : null);
    if (checked !== null) out.push(checked === "true" ? "[checked]" : checked === "mixed" ? "[mixed]" : "[unchecked]");
    const expanded = el.getAttribute("aria-expanded"); if (expanded !== null) out.push(`[expanded=${expanded}]`);
    const selected = el.getAttribute("aria-selected"); if (selected === "true") out.push("[selected]");
    const pressed = el.getAttribute("aria-pressed"); if (pressed !== null) out.push(`[pressed=${pressed}]`);
    if (el.disabled || el.getAttribute("aria-disabled") === "true") out.push("[disabled]");
    if (el.required || el.getAttribute("aria-required") === "true") out.push("[required]");
    if (el.getAttribute("aria-invalid") === "true") out.push("[invalid]");
    if (el.readOnly) out.push("[readonly]");
    if (el === el.ownerDocument.activeElement && el !== el.ownerDocument.body) out.push("[focused]");
    if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && !["checkbox", "radio", "submit", "button", "reset", "image", "file"].includes(el.type)) {
      const v = el.type === "password" ? (el.value ? "••••" : "") : clean(el.value, 80);
      if (v) out.push(`value="${v}"`);
      const ph = el.getAttribute("placeholder"); if (ph && !el.value) out.push(`placeholder="${clean(ph, 60)}"`);
      if (el.type && !["text", "textarea"].includes(el.type)) out.push(`type=${el.type}`);
    }
    if (el.tagName === "SELECT") {
      const sel = [...el.selectedOptions].map((o) => clean(o.textContent, 40));
      if (sel.length) out.push(`selected="${sel.join(", ")}"`);
    }
    if (el.isContentEditable && el.getAttribute("contenteditable") !== null) {
      const v = clean(el.innerText, 80); if (v) out.push(`value="${v}"`);
    }
    if (role === "link") {
      const href = el.getAttribute("href") || "";
      if (href && !href.startsWith("javascript:")) out.push(`-> ${clean(href, 100)}`);
    }
    return out.join(" ");
  }

  // frames: { tag: "f3" | "blocked" } for the child frames the service worker
  // reads on their own; their content is not walked from here. A same-origin
  // frame it does not know (no agent could run there) is walked inline.
  function childrenOf(el, frames = null) {
    const kids = [];
    if (el.shadowRoot) kids.push(...el.shadowRoot.children);
    if (el.tagName === "SLOT") kids.push(...el.assignedElements({ flatten: true }));
    kids.push(...el.children);
    if (isFrameEl(el) && !(frames && frames[tagOf(el)])) {
      try { if (el.contentDocument?.body) kids.push(el.contentDocument.body); } catch {}
    }
    return kids;
  }

  /** Where a child frame's own output goes; the service worker puts it there. */
  const frameMarker = (name, indent = "") => `\u0000${name}\u0000${indent}`;

  function snapshot({ filter = "all", maxChars = 20000, frames = null, embedded = false } = {}) {
    const interactiveOnly = filter === "interactive";
    const lines = [];
    let chars = 0;
    let truncated = false;
    const push = (line) => {
      if (truncated) return;
      if (chars + line.length + 1 > maxChars) { truncated = true; return; }
      lines.push(line);
      chars += line.length + 1;
    };

    const walk = (el, depth, parentClickable) => {
      if (truncated || SKIP_TAGS.has(el.tagName)) return;
      if (el.getAttribute("aria-hidden") === "true") return;
      if (el.tagName !== "BODY" && !isVisible(el) && el.tagName !== "OPTION") {
        // A display: contents wrapper has no box to point at: list what is inside it.
        if (isShown(el)) for (const child of childrenOf(el, frames)) walk(child, depth, parentClickable);
        return;
      }

      const role = roleOf(el);
      const indent = interactiveOnly ? "" : "  ".repeat(depth);
      const known = isFrameEl(el) && frames ? frames[tagOf(el)] : null;
      if (known) {
        // Read in its own frame; the service worker puts it here.
        const head = `${indent}- iframe${nameOf(el, "iframe") ? ` "${nameOf(el, "iframe")}"` : ""}`;
        if (known === "blocked") { push(`${head} (the user blocked Periscope on this frame's site)`); return; }
        push(`${head} [frame=${known}]`);
        if (!truncated) lines.push(frameMarker(known, interactiveOnly ? "" : "  ".repeat(depth + 1)));
        return;
      }
      let interactive = isInteractive(el, role);
      if (!interactive && looksClickable(el, parentClickable) && el.children.length <= 3) interactive = true;
      const name = nameOf(el, role);

      let printed = false;
      if (interactive) {
        const shownRole = role || "clickable";
        push(indent + `- ${shownRole}${name ? ` "${name}"` : ""} ${attrsFor(el, shownRole)} [ref=${label(el)}]`.replace(/\s+\[/g, " [").replace(/ {2,}/g, " "));
        printed = true;
        if (el.tagName === "SELECT") {
          [...el.options].slice(0, 25).forEach((o) => push(`${indent}  - option "${clean(o.textContent, 60)}"${o.selected ? " [selected]" : ""}${o.value !== o.textContent ? ` value="${clean(o.value, 40)}"` : ""}`));
          if (el.options.length > 25) push(`${indent}  - … ${el.options.length - 25} more options`);
          return;
        }
        // Leaf controls: their text is already in the name.
        if (["button", "link", "checkbox", "radio", "switch", "option", "menuitem", "tab", "textbox", "searchbox", "combobox"].includes(shownRole) &&
            !el.querySelector("input,select,textarea,button,a[href]")) return;
      } else if (!interactiveOnly && role && !["paragraph", "listitem", "cell", "row", "group", "list"].includes(role)) {
        const extra = role === "heading" ? ` ${attrsFor(el, role)}` : role === "img" && !name ? "" : "";
        push(`${indent}- ${role}${name && role !== "table" ? ` "${clean(name, role === "heading" ? 150 : 80)}"` : ""}${extra}`);
        printed = true;
        if (role === "heading" || role === "img") return;
      } else if (!interactiveOnly && (role === "paragraph" || role === "listitem" || role === "cell" || role === "row" || looksLikeTextContainer(el))) {
        const hasControls = el.querySelector("a[href],button,input,select,textarea,[role=button],[tabindex],[onclick]");
        if (!hasControls) {
          const t = clean(el.innerText, 220);
          if (t) push(`${indent}- ${role === "row" ? "row" : role === "cell" ? "cell" : role === "listitem" ? "listitem" : "text"}: ${t}`);
          return;
        }
        if (role === "row" || role === "listitem") { push(`${indent}- ${role}:`); printed = true; }
      }

      const nextDepth = printed ? depth + 1 : depth;
      for (const child of childrenOf(el, frames)) walk(child, nextDepth, parentClickable || interactive);
    };

    const doc = document;
    const scrub = globalThis.PeriscopeSecurity?.redactString ?? ((t) => t);
    if (embedded) {
      // A child frame: only its outline, which goes under its <iframe> line.
      if (doc.body) walk(doc.body, 0, false);
      if (truncated) lines.push(`… this frame's outline was truncated at ${maxChars} characters.`);
      return scrub(lines.join("\n"));
    }
    const header = [
      `Page: ${clean(doc.title, 150) || "(untitled)"}`,
      `URL: ${location.href}`,
      `Viewport: ${innerWidth}x${innerHeight}, scrolled ${Math.round(scrollY)} of ${Math.max(0, doc.documentElement.scrollHeight - innerHeight)}px`,
    ];
    const dialog = doc.querySelector("dialog[open], [role=dialog]:not([aria-hidden=true]), [aria-modal=true]");
    if (dialog && isVisible(dialog)) header.push("A dialog is open; interact with it first.");
    if (doc.body) walk(doc.body, 0, false);
    if (truncated) lines.push(`… outline truncated at ${maxChars} characters. Use filter:"interactive" or browser_find to narrow it.`);
    return scrub(`${header.join("\n")}\n\n${lines.join("\n")}`);
  }

  // ── Find ───────────────────────────────────────────────────────────────────

  function looksLikeSelector(q) {
    return /^[#.[]|^[a-z][a-z0-9-]*[#.[:]|\s>\s|\[[^\]]+\]/i.test(q);
  }

  // Matches come back as { line, x, y }: x and y are the centre in this
  // frame's viewport; the service worker shifts them for a child frame.
  function find({ query, limit = 20, frames = null }) {
    const q = String(query ?? "").trim();
    if (!q) return { matches: [], total: 0 };
    let candidates = [];
    if (looksLikeSelector(q)) {
      try { candidates = [...document.querySelectorAll(q)]; } catch {}
    }
    let bySelector = candidates.length > 0;
    if (!bySelector) {
      const needle = q.toLowerCase();
      const all = [];
      const walk = (el) => {
        if (SKIP_TAGS.has(el.tagName)) return;
        for (const c of childrenOf(el, frames)) walk(c);
        all.push(el);
      };
      if (document.body) walk(document.body);
      for (const el of all) {
        if (!isVisible(el)) continue;
        const role = roleOf(el);
        const name = nameOf(el, role).toLowerCase();
        const extra = [el.getAttribute("placeholder"), el.getAttribute("title"), el.id, el.getAttribute("name")].filter(Boolean).join(" ").toLowerCase();
        if (!name.includes(needle) && !extra.includes(needle)) continue;
        const interactive = isInteractive(el, role);
        // Prefer the innermost matching element, and interactive ones.
        let score = (interactive ? 0 : 100) + (name === needle ? 0 : 10) + Math.min(name.length, 200) / 10;
        if (!interactive && [...el.children].some((c) => (c.innerText ?? "").toLowerCase().includes(needle))) score += 1000;
        candidates.push({ el, score });
      }
      candidates.sort((a, b) => a.score - b.score);
      candidates = candidates.map((c) => c.el);
      // A bare word with no text match may be a tag name ("table", "form").
      if (!candidates.length && /^[a-z][a-z0-9-]*$/i.test(q)) {
        try { candidates = [...document.querySelectorAll(q)]; bySelector = candidates.length > 0; } catch {}
      }
    }
    const seen = new Set();
    const matches = [];
    for (const el of candidates) {
      if (matches.length >= limit) break;
      if (seen.has(el)) continue;
      seen.add(el);
      if (bySelector && !isVisible(el)) continue;
      const role = roleOf(el) || (isInteractive(el, null) ? "clickable" : el.tagName.toLowerCase());
      const r = el.getBoundingClientRect();
      const off = frameOffset(el);
      const scrub = globalThis.PeriscopeSecurity?.redactString ?? ((t) => t);
      matches.push({
        line: scrub(`- ${role}${nameOf(el, role) ? ` "${nameOf(el, role)}"` : ""} ${attrsFor(el, role)} [ref=${label(el)}]`.replace(/ {2,}/g, " ").trimEnd()),
        x: Math.round(off.x + r.left + r.width / 2), y: Math.round(off.y + r.top + r.height / 2),
      });
    }
    return { matches, total: candidates.length };
  }

  // ── Readable text ──────────────────────────────────────────────────────────

  function getText({ maxChars = 30000, frames = null, embedded = false } = {}) {
    const out = [];
    const block = (s) => { const t = s.replace(/\u0000/g, "").trim(); if (t) out.push(t); };
    const inline = (el) => {
      let s = "";
      for (const n of el.childNodes) {
        if (n.nodeType === 3) s += n.textContent;
        else if (n.nodeType === 1 && !SKIP_TAGS.has(n.tagName) && isShown(n)) {
          if (n.tagName === "A" && n.getAttribute("href") && !n.getAttribute("href").startsWith("javascript:")) {
            const t = clean(n.innerText, 200); if (t) s += `[${t}](${n.href})`;
          } else if (n.tagName === "BR") s += "\n";
          else if (n.tagName === "CODE") s += `\`${n.textContent}\``;
          else if (n.tagName === "STRONG" || n.tagName === "B") s += `**${inline(n).trim()}**`;
          else s += inline(n);
        }
      }
      return s.replace(/[ \t]+/g, " ");
    };
    const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "ASIDE", "NAV", "FORM", "FIELDSET", "BLOCKQUOTE", "FIGURE", "FIGCAPTION", "DL", "DD", "DT", "LABEL"]);
    const walk = (el) => {
      if (SKIP_TAGS.has(el.tagName) || el.getAttribute("aria-hidden") === "true") return;
      if (el.tagName !== "BODY" && !isShown(el)) return;
      const tag = el.tagName;
      const known = isFrameEl(el) && frames ? frames[tagOf(el)] : null;
      if (known === "blocked") { block("[A frame from a site the user blocked Periscope on]"); return; }
      if (known) { out.push(frameMarker(known)); return; }
      if (/^H[1-6]$/.test(tag)) { block(`${"#".repeat(+tag[1])} ${clean(el.innerText, 300)}`); return; }
      if (tag === "PRE") { block("```\n" + el.innerText.trim() + "\n```"); return; }
      if (tag === "UL" || tag === "OL") {
        let i = 1;
        for (const li of el.children) {
          if (li.tagName !== "LI" || !isVisible(li)) continue;
          block(`${tag === "OL" ? `${i++}.` : "-"} ${clean(inline(li), 500)}`);
        }
        return;
      }
      if (tag === "TABLE") {
        const rows = [...el.rows].filter(isVisible).slice(0, 60)
          .map((r) => `| ${[...r.cells].map((c) => clean(c.innerText, 80).replace(/\|/g, "\\|")).join(" | ")} |`);
        if (rows.length) {
          const cols = el.rows[0]?.cells.length || 1;
          rows.splice(1, 0, `|${" --- |".repeat(cols)}`);
          block(rows.join("\n"));
        }
        return;
      }
      if (tag === "IMG") { const alt = el.getAttribute("alt"); if (alt?.trim()) block(`![${clean(alt)}]`); return; }
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON") return;
      const hasBlockChild = [...childrenOf(el, frames)].some((c) => BLOCK.has(c.tagName) || /^H[1-6]$/.test(c.tagName) || ["UL", "OL", "TABLE", "PRE"].includes(c.tagName) || c.shadowRoot || isFrameEl(c) || c.tagName === "BODY");
      if (!hasBlockChild) { block(clean(inline(el), 4000)); return; }
      for (const c of childrenOf(el, frames)) walk(c);
    };
    if (document.body) walk(document.body);
    let text = embedded ? out.join("\n\n") : `# ${clean(document.title, 200)}\nURL: ${location.href}\n\n${out.join("\n\n")}`;
    const scrub = globalThis.PeriscopeSecurity?.redactString;
    if (scrub) text = scrub(text);
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n\n… truncated at ${maxChars} characters.`;
    return text;
  }

  // ── Targeting ──────────────────────────────────────────────────────────────

  function resolve({ ref, selector }) {
    if (ref) {
      const el = byRef(ref);
      if (!el) return { error: `Ref ${ref} is not on the page any more (the page changed or navigated). Take a new browser_snapshot.` };
      return { el };
    }
    if (selector) {
      let el = null;
      try { el = document.querySelector(selector); } catch (e) { return { error: `Invalid selector: ${e.message}` }; }
      if (!el) return { error: `No element matches ${selector}.` };
      return { el };
    }
    return { error: "Pass a ref (from browser_snapshot) or a selector." };
  }

  // Offset of an element's frame relative to the top-level viewport.
  function frameOffset(el) {
    let x = 0, y = 0;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window) {
      const fe = win.frameElement;
      if (!fe) break;
      const r = fe.getBoundingClientRect();
      x += r.left + fe.clientLeft; y += r.top + fe.clientTop;
      win = fe.ownerDocument.defaultView;
    }
    return { x, y };
  }

  function describe(el) {
    const role = roleOf(el) || el.tagName.toLowerCase();
    const name = nameOf(el, role);
    return `${role}${name ? ` "${clean(name, 60)}"` : ""}`;
  }

  // ── What covers a target ───────────────────────────────────────────────────
  // When a click would land on something else (a coach mark, a modal, a cookie
  // banner), say what that is and whether it has an obvious close control, so
  // the agent can close it. These word lists are a safety guard, not a way of
  // steering behaviour: they decide only what Periscope may close on its own.
  // It never presses anything that accepts, allows or confirms, and it leaves
  // consent and permission prompts entirely to the user or the agent.

  function parentOf(n) { return n.parentElement ?? (n.getRootNode?.() instanceof ShadowRoot ? n.getRootNode().host : null); }
  function composedContains(a, b) { for (let n = b; n; n = parentOf(n)) if (n === a) return true; return false; }

  function isLayer(n) {
    if (["dialog", "alertdialog", "tooltip"].includes(n.getAttribute?.("role")) || n.getAttribute?.("aria-modal") === "true" || n.tagName === "DIALOG") return true;
    try { const p = getComputedStyle(n).position; return p === "fixed" || p === "sticky" || (p === "absolute" && Number(getComputedStyle(n).zIndex) > 0); } catch { return false; }
  }

  const CONSENT = /cookie|consent|gdpr|ccpa|privacy (settings|preferences|choices)|tracking|personal data|notifications?\b|location|camera|microphone|permission|age verification|terms of (service|use)/i;
  const CONSENT_IDS = /onetrust|cookiebot|didomi|quantcast|trustarc|usercentrics|truste|cookie|consent|\bcmp\b|gdpr/i;
  const CLOSE_NAME = /^\s*(close|dismiss|close dialog|close modal|close popup|close banner|close tour|close tooltip|[×✕✖╳xX])\s*$|\b(close|dismiss)\b/i;
  const DISMISS_TEXT = /^\s*(skip|skip tour|end tour|not now|no thanks|no, thanks|maybe later|remind me later|later|got it|dismiss|close)\s*[.!]?\s*$/i;
  const NEVER = /accept|allow|agree|consent|\bok\b|okay|\byes\b|confirm|continue|subscribe|sign ?up|sign ?in|log ?in|enable|turn on|buy|pay|purchase|delete|remove|submit|save|upgrade|start/i;

  function closeControl(layer) {
    let best = null;
    const nodes = layer.querySelectorAll("button, [role=button], a, [aria-label], [title], [data-dismiss], [data-bs-dismiss], [class*=close], [class*=dismiss]");
    for (const c of nodes) {
      if (!isVisible(c)) continue;
      const name = nameOf(c, roleOf(c) || "button") || "";
      const hints = [c.getAttribute("aria-label"), c.getAttribute("title"), c.id, typeof c.className === "string" ? c.className : "", c.getAttribute("data-testid")].filter(Boolean).join(" ");
      if (NEVER.test(name)) continue;
      let score = 0;
      if (CLOSE_NAME.test(name) || c.hasAttribute("data-dismiss") || c.hasAttribute("data-bs-dismiss") || /\b(close|dismiss)\b|close-?(button|btn|icon)|btn-?close|modal-?close/i.test(hints)) score = 2;
      else if (DISMISS_TEXT.test(name)) score = 1;
      if (!score) continue;
      // The clickable control itself, not an icon inside it.
      const clickable = c.closest("button, [role=button], a") ?? c;
      if (!composedContains(layer, clickable)) continue;
      if (!best || score > best.score) best = { score, el: clickable };
    }
    return best ? { label: describe(best.el), ref: label(best.el) } : null;
  }

  function coverInfo(el, hit) {
    // The covering layer: the outermost positioned or dialog ancestor of what
    // was hit that does not also contain the target.
    let layer = hit;
    for (let n = hit; n && n !== document.body && n !== document.documentElement; n = parentOf(n)) {
      if (composedContains(n, el)) break;
      if (isLayer(n)) layer = n;
    }
    const text = clean(layer.innerText ?? layer.textContent, 400);
    const ids = [layer.id, typeof layer.className === "string" ? layer.className : "", layer.getAttribute?.("aria-label")].join(" ");
    const consent = CONSENT.test(text) || CONSENT_IDS.test(ids);
    const role = roleOf(layer) || (isLayer(layer) ? "overlay" : layer.tagName.toLowerCase());
    const name = clean(layer.getAttribute?.("aria-label") || text, 60);
    return {
      label: `${role}${name ? ` "${name}"` : ""} [ref=${label(layer)}]`,
      ref: label(layer),
      close: closeControl(layer),
      consent,
    };
  }

  function target({ ref, selector, scroll = true }) {
    const { el, error } = resolve({ ref, selector });
    if (error) return { ok: false, error };
    if (scroll) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return { ok: false, error: `${describe(el)} is not visible (zero size).` };
    const off = frameOffset(el);
    const x = Math.round(off.x + r.left + Math.min(r.width / 2, r.width - 2));
    const y = Math.round(off.y + r.top + Math.min(r.height / 2, r.height - 2));
    let coveredBy = null, cover = null;
    const hit = el.ownerDocument.elementFromPoint(x - off.x, y - off.y);
    if (hit && hit !== el && !composedContains(el, hit) && !composedContains(hit, el) && hit.tagName !== "PERISCOPE-OVERLAY") {
      // Label wrapping an input is fine; anything else is an overlay in the way.
      if (!(hit.tagName === "LABEL" && hit.control === el)) { cover = coverInfo(el, hit); coveredBy = cover.label; }
    }
    const editable = el.isContentEditable || ["INPUT", "TEXTAREA"].includes(el.tagName);
    return {
      ok: true, x, y,
      rect: { x: Math.round(off.x + r.left), y: Math.round(off.y + r.top), width: Math.round(r.width), height: Math.round(r.height) },
      label: describe(el), tag: el.tagName, type: el.type ?? null, editable,
      disabled: !!el.disabled || el.getAttribute("aria-disabled") === "true",
      coveredBy, cover, ref: label(el),
    };
  }

  // ── DOM-level helpers for things mouse events cannot do ────────────────────

  function fire(el, type) { el.dispatchEvent(new Event(type, { bubbles: true, composed: true })); }

  function setNativeValue(el, value) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value); else el.value = value;
  }

  function selectOption({ ref, selector, values }) {
    const { el, error } = resolve({ ref, selector });
    if (error) return { ok: false, error };
    if (el.tagName !== "SELECT") return { ok: false, error: `${describe(el)} is not a <select>. Click it and pick the option instead.` };
    const wanted = (values ?? []).map((v) => String(v).trim().toLowerCase());
    const picked = [];
    for (const o of el.options) {
      const match = wanted.includes(o.value.toLowerCase()) || wanted.includes(clean(o.textContent).toLowerCase());
      if (el.multiple) o.selected = match;
      if (match) { picked.push(clean(o.textContent)); if (!el.multiple) { setNativeValue(el, o.value); break; } }
    }
    if (!picked.length && !el.multiple && wanted.length === 1 && wanted[0]) {
      const near = [...el.options].filter((o) => {
        const label = clean(o.textContent).toLowerCase();
        return o.value !== "" && label && (label.includes(wanted[0]) || wanted[0].includes(label));
      });
      if (near.length === 1) { picked.push(clean(near[0].textContent)); setNativeValue(el, near[0].value); }
    }
    if (!picked.length) return { ok: false, error: `No option matches ${JSON.stringify(values)}. Options: ${[...el.options].slice(0, 20).map((o) => clean(o.textContent, 30)).join(", ")}` };
    fire(el, "input"); fire(el, "change");
    return { ok: true, selected: picked };
  }

  function prepareType({ ref, selector, clear = true }) {
    const t = target({ ref, selector });
    if (!t.ok) return t;
    const el = resolve({ ref, selector }).el;
    // After a click on a custom widget, focus may already be on a field inside
    // it; focusing the wrapper again would take it away.
    const inside = (a) => !!a && a !== el && composedContains(el, a);
    if (!inside(deepActive())) el.focus({ preventScroll: true });
    if (clear) {
      if ("select" in el && typeof el.select === "function" && el.tagName !== "SELECT") el.select();
      else if (el.isContentEditable) {
        const range = document.createRange(); range.selectNodeContents(el);
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      }
    } else if (typeof el.setSelectionRange === "function") {
      try { const n = el.value.length; el.setSelectionRange(n, n); } catch {}
    }
    // Inside a frame, focus() alone may not move the page's focus there (Chrome
    // keeps focus out of a frame the user has not interacted with); the service
    // worker then clicks the field first.
    const a = deepActive();
    return { ...t, focused: a === el || inside(a) };
  }

  function readValue({ ref, selector }) {
    const { el, error } = resolve({ ref, selector });
    if (error) return { ok: false, error };
    const value = el.isContentEditable ? el.innerText : el.value;
    return { ok: true, value: el.type === "password" ? "(hidden)" : clean(value, 200) };
  }

  function setChecked({ ref, selector, checked }) {
    const { el, error } = resolve({ ref, selector });
    if (error) return { ok: false, error };
    const isBox = el.type === "checkbox" || el.type === "radio" || ["checkbox", "radio", "switch"].includes(el.getAttribute("role"));
    if (!isBox) return { ok: false, error: `${describe(el)} is not a checkbox or radio.` };
    const current = "checked" in el && (el.type === "checkbox" || el.type === "radio") ? el.checked : el.getAttribute("aria-checked") === "true";
    return { ok: true, needsClick: current !== !!checked };
  }

  /** A field you type into, where a second click changes nothing. */
  function isTextField({ ref, selector }) {
    const { el } = resolve({ ref, selector });
    if (!el) return false;
    if (el.isContentEditable || el.tagName === "TEXTAREA") return true;
    return el.tagName === "INPUT" && !["button", "submit", "reset", "image", "checkbox", "radio", "file", "color", "range"].includes(el.type);
  }

  function fieldKind({ ref, selector }) {
    const { el, error } = resolve({ ref, selector });
    if (error) return { error };
    if (el.tagName === "SELECT") return { kind: "select" };
    if (el.type === "checkbox" || el.type === "radio" || ["checkbox", "radio", "switch"].includes(el.getAttribute("role"))) return { kind: "check" };
    return { kind: "text" };
  }

  // ── Secret hand-over ───────────────────────────────────────────────────────
  // The element that holds a value to hand to a local command. It must be
  // visible on the page, so a hidden decoy cannot stand in for what the user
  // sees outlined. The value itself goes only to the service worker.

  // Where an element sits in its document, as a selector. Consoles often
  // replace the value's element when "Show" is clicked; this finds the
  // element in the same place afterwards.
  function cssPath(el) {
    if (el.getRootNode() !== el.ownerDocument) return null; // inside a shadow root
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== el.ownerDocument.documentElement; n = n.parentElement) {
      if (n.id && el.ownerDocument.querySelectorAll(`#${CSS.escape(n.id)}`).length === 1) { parts.unshift(`#${CSS.escape(n.id)}`); break; }
      const same = [...(n.parentElement?.children ?? [])].filter((c) => c.tagName === n.tagName);
      parts.unshift(`${n.tagName.toLowerCase()}${same.length > 1 ? `:nth-of-type(${same.indexOf(n) + 1})` : ""}`);
    }
    return parts.join(" > ");
  }

  function secretElement({ ref, selector, path }) {
    let { el, error } = resolve({ ref, selector });
    if (error && ref && path) {
      try { el = document.querySelector(path); error = el ? null : error; } catch {}
    }
    if (error) return { error };
    // What the user sees outlined must be the element read: visible, in view
    // once scrolled to, and not under something else (an off-screen or covered
    // decoy is refused).
    const refuse = `${describe(el)} is not visible on the page, so Periscope will not read a value from it.`;
    if (!isVisible(el)) return { error: refuse };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    const view = el.ownerDocument.defaultView;
    if (r.right <= 0 || r.bottom <= 0 || r.left >= view.innerWidth || r.top >= view.innerHeight) return { error: refuse };
    const cx = Math.min(Math.max(r.left + r.width / 2, 0), view.innerWidth - 1);
    const cy = Math.min(Math.max(r.top + r.height / 2, 0), view.innerHeight - 1);
    const hit = el.ownerDocument.elementFromPoint(cx, cy);
    if (hit && hit !== el && !composedContains(el, hit) && !composedContains(hit, el) && hit.tagName !== "PERISCOPE-OVERLAY" && !(hit.tagName === "LABEL" && hit.control === el)) {
      return { error: `${describe(el)} is covered by ${describe(hit)}, so Periscope will not read a value from it.` };
    }
    return { el };
  }

  function secretTarget({ ref, selector }) {
    const { el, error } = secretElement({ ref, selector });
    if (error) return { ok: false, error };
    const r = el.getBoundingClientRect();
    const off = frameOffset(el);
    return {
      ok: true, label: describe(el), password: el.tagName === "INPUT" && el.type === "password", path: cssPath(el),
      rect: { x: Math.round(off.x + r.left), y: Math.round(off.y + r.top), width: Math.round(r.width), height: Math.round(r.height) },
    };
  }

  function readSecret({ ref, selector, path }) {
    const { el, error } = secretElement({ ref, selector, path });
    if (error) return { ok: false, error };
    const value = ["INPUT", "TEXTAREA"].includes(el.tagName) ? el.value : (el.innerText ?? el.textContent ?? "");
    const v = String(value).trim();
    if (!v) return { ok: false, error: `${describe(el)} is empty.` };
    return { ok: true, value: v };
  }

  // ── File upload ────────────────────────────────────────────────────────────
  // The agent may name the visible "Choose file" button or drop zone rather
  // than the (usually hidden) <input type=file>; find the one input it means.

  function fileInputFor(el) {
    const isFile = (n) => n?.tagName === "INPUT" && n.type === "file";
    if (isFile(el)) return el;
    if (el.tagName === "LABEL" && isFile(el.control)) return el.control;
    const within = [...el.querySelectorAll("input[type=file]")];
    if (within.length === 1) return within[0];
    if (within.length > 1) return { many: within.length };
    let n = el.parentElement;
    for (let i = 0; i < 4 && n && n !== document.body; i++, n = n.parentElement) {
      const near = [...n.querySelectorAll("input[type=file]")];
      if (near.length === 1) return near[0];
      if (near.length > 1) return { many: near.length };
    }
    return null;
  }

  function fileTarget({ ref, selector }) {
    const { el, error } = resolve({ ref, selector });
    if (error) return { ok: false, error };
    const input = fileInputFor(el);
    if (!input) return { ok: false, error: `There is no file input at or near ${describe(el)}. Use browser_find with "input[type=file]" to find it.` };
    if (input.many) return { ok: false, error: `${describe(el)} has ${input.many} file inputs near it. Pass the ref of the one you mean (browser_find "input[type=file]").` };
    if (input.disabled) return { ok: false, error: `The file input for ${describe(el)} is disabled.` };
    const shown = isVisible(el) ? el : input;
    const r = shown.getBoundingClientRect();
    const off = frameOffset(shown);
    return {
      ok: true, label: el === input ? describe(input) : `${describe(el)} (file input ${describe(input)})`,
      inputRef: label(input), path: cssPath(input), accept: input.accept || "", multiple: input.multiple,
      rect: { x: Math.round(off.x + r.left), y: Math.round(off.y + r.top), width: Math.round(r.width), height: Math.round(r.height) },
    };
  }

  function setFile({ ref, path, name, mime, lastModified, b64 }) {
    let { el } = resolve({ ref });
    if (!el && path) { try { el = document.querySelector(path); } catch {} }
    if (!el || el.tagName !== "INPUT" || el.type !== "file") return { ok: false, error: "The file input is no longer on the page (it changed or navigated). Find it again and retry." };
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], name, { type: mime, lastModified }));
    el.files = dt.files;
    // What a browser fires after the user picks a file.
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    return { ok: true, count: el.files.length };
  }

  // One check for browser_watch: which of its page conditions hold right now.
  // Text is matched case-insensitively against what is visible.
  function watchCheck({ text, textGone, selector, selectorGone }) {
    const out = {};
    if (text || textGone) {
      const body = (document.body?.innerText ?? "").toLowerCase();
      if (text && body.includes(text.toLowerCase())) {
        const hit = find({ query: text, limit: 1 }).matches[0];
        out.text = hit ? hit.line.replace(/^- /, "") : true;
      }
      if (textGone && !body.includes(textGone.toLowerCase())) out.textGone = true;
    }
    const visible = (sel) => { try { return [...document.querySelectorAll(sel)].find(isVisible) ?? null; } catch { return null; } };
    if (selector) { const el = visible(selector); if (el) out.selector = `${describe(el)} [ref=${label(el)}]`; }
    if (selectorGone && !visible(selectorGone)) {
      let valid = true; try { document.querySelector(selectorGone); } catch { valid = false; }
      if (valid) out.selectorGone = true;
    }
    return out;
  }

  // Used only when chrome.debugger is unavailable (for example blocked by
  // enterprise policy). Synthetic events are less faithful than CDP input.
  function domClick({ ref, selector, x, y, doubleClick = false }) {
    let el;
    if (ref || selector) { const r = resolve({ ref, selector }); if (r.error) return { ok: false, error: r.error }; el = r.el; }
    else el = document.elementFromPoint(x, y);
    if (!el) return { ok: false, error: "Nothing to click there." };
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    el.focus?.({ preventScroll: true });
    for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup"]) el.dispatchEvent(new (t.startsWith("pointer") ? PointerEvent : MouseEvent)(t, opts));
    el.click();
    if (doubleClick) el.dispatchEvent(new MouseEvent("dblclick", opts));
    return { ok: true };
  }

  function domType({ ref, selector, text, clear = true }) {
    const { el, error } = resolve({ ref, selector });
    if (error) return { ok: false, error };
    el.focus?.({ preventScroll: true });
    if (el.isContentEditable) {
      if (clear) el.textContent = "";
      document.execCommand("insertText", false, text);
    } else {
      setNativeValue(el, (clear ? "" : el.value) + text);
      fire(el, "input"); fire(el, "change");
    }
    return { ok: true };
  }

  function domScroll({ dx = 0, dy = 0 }) {
    window.scrollBy({ left: dx, top: dy, behavior: "instant" });
    return pageInfo();
  }

  // ── Page audit ─────────────────────────────────────────────────────────────
  // Measured facts, not guesses: things a reviewer would flag at a glance.

  function audit({ limit = 60 } = {}) {
    const findings = [];
    const add = (kind, el, detail) => {
      if (findings.length >= limit) return;
      const r = el?.getBoundingClientRect?.();
      findings.push({ kind, element: el ? `${describe(el)} [ref=${label(el)}]` : "", detail, at: r ? `(${Math.round(r.left)}, ${Math.round(r.top)}) ${Math.round(r.width)}x${Math.round(r.height)}` : "" });
    };
    const all = [];
    const walk = (el) => { if (SKIP_TAGS.has(el.tagName)) return; all.push(el); for (const c of childrenOf(el)) walk(c); };
    if (document.body) walk(document.body);
    const seenOverflow = new Set();
    for (const el of all) {
      if (findings.length >= limit) break;
      if (!isVisible(el)) continue;
      const cs = getComputedStyle(el);
      // Content wider/taller than its box and not meant to scroll.
      const ox = el.scrollWidth - el.clientWidth, oy = el.scrollHeight - el.clientHeight;
      const scrollX = /auto|scroll/.test(cs.overflowX), scrollY = /auto|scroll/.test(cs.overflowY);
      const clipsX = cs.overflowX === "hidden" || cs.overflowX === "clip";
      if (el.clientWidth > 0 && ox > 4 && !scrollX && !clipsX && el !== document.body && el !== document.documentElement) {
        const key = `${el.tagName}.${el.className}`;
        if (!seenOverflow.has(key)) { seenOverflow.add(key); add("overflow", el, `content is ${ox}px wider than its box`); }
      }
      if (el.clientHeight > 0 && oy > 4 && !scrollY && cs.overflowY === "hidden" && el.children.length === 0 && (el.textContent ?? "").trim()) {
        add("clipped-text", el, `text is cut off by ${oy}px`);
      }
      if (el.tagName === "IMG") {
        if (el.complete && el.naturalWidth === 0 && el.currentSrc) add("broken-image", el, `failed to load ${el.currentSrc.slice(0, 120)}`);
        if (!el.hasAttribute("alt")) add("missing-alt", el, "image has no alt attribute");
      }
      const role = roleOf(el);
      if (isInteractive(el, role) && !["option"].includes(role) && !nameOf(el, role) && el.type !== "hidden") {
        add("unlabeled-control", el, `${role || el.tagName.toLowerCase()} has no accessible name`);
      }
      if (cs.color && cs.color === cs.backgroundColor && cs.color !== "rgba(0, 0, 0, 0)" && (el.innerText ?? "").trim()) {
        add("invisible-text", el, `text color equals background (${cs.color})`);
      }
    }
    if (document.documentElement.scrollWidth > innerWidth + 1) {
      findings.unshift({ kind: "horizontal-scroll", element: "page", detail: `page is ${document.documentElement.scrollWidth - innerWidth}px wider than the viewport`, at: "" });
    }
    if (!document.documentElement.lang) findings.push({ kind: "missing-lang", element: "html", detail: "<html> has no lang attribute", at: "" });
    return { url: location.href, title: document.title, viewport: `${innerWidth}x${innerHeight}`, findings };
  }

  // Submit a field without chrome.debugger: Enter key events, then the form.
  function domSubmit({ ref, selector }) {
    const { el, error } = resolve({ ref, selector });
    if (error) return { ok: false, error };
    const opts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    const notCancelled = el.dispatchEvent(new KeyboardEvent("keydown", opts));
    el.dispatchEvent(new KeyboardEvent("keypress", opts));
    el.dispatchEvent(new KeyboardEvent("keyup", opts));
    const form = el.form ?? el.closest?.("form");
    if (notCancelled && form) {
      if (typeof form.requestSubmit === "function") form.requestSubmit(); else form.submit();
    }
    return { ok: true, submittedForm: !!form };
  }

  // Resolves after the next rendered frame, or after 1s if Chrome is not
  // rendering this page (hidden tab or window).
  function nextFrame() {
    return new Promise((done) => {
      const t = setTimeout(() => done({ ok: false }), 1000);
      requestAnimationFrame(() => { clearTimeout(t); done({ ok: true }); });
    });
  }

  function pageInfo() {
    return {
      url: location.href, title: document.title, readyState: document.readyState,
      visibility: document.visibilityState, focused: document.hasFocus(),
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      scroll: { x: Math.round(scrollX), y: Math.round(scrollY), height: document.documentElement.scrollHeight, width: document.documentElement.scrollWidth },
    };
  }

  // ── Readiness ──────────────────────────────────────────────────────────────
  // When the DOM last changed, so the service worker can tell a single-page
  // app's empty shell from its finished content without fixed sleeps. Started
  // at document_start; the callback only stores a timestamp. Periscope's own
  // overlay host is ignored (its contents are in a closed shadow root anyway).

  let lastMutation = performance.now();
  try {
    const isOverlay = (n) => n?.nodeName === "PERISCOPE-OVERLAY";
    new MutationObserver((records) => {
      for (const r of records) {
        if (isOverlay(r.target)) continue;
        if (r.type === "childList" && [...r.addedNodes, ...r.removedNodes].every(isOverlay)) continue;
        lastMutation = performance.now();
        return;
      }
    }).observe(document, { childList: true, subtree: true, characterData: true });
  } catch {}

  function readiness() {
    return {
      readyState: document.readyState,
      sinceMutationMs: Math.round(performance.now() - lastMutation),
      elements: document.body ? document.body.getElementsByTagName("*").length : 0,
    };
  }

  // ── Overlay: cursor, glow, highlight, hand-off ─────────────────────────────

  const overlay = (() => {
    let host = null, root = null, cursor = null, label = null, glow = null, pill = null, pillText = null, pillBtn = null;
    let pos = { x: -40, y: -40 };
    let idleTimer = null;
    let paused = false;
    let who = "Periscope"; // assistant name, sent by the service worker

    const CSS = `
      :host { all: initial; }
      * { box-sizing: border-box; font-family: "IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif; }
      .layer { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; }
      .glow { position: fixed; inset: 0; pointer-events: none; opacity: 0; transition: opacity 240ms ease; will-change: opacity;
        box-shadow: inset 0 0 0 2px rgba(69,137,255,.9), inset 0 0 28px 4px rgba(15,98,254,.35); }
      .glow::after { content: ""; position: absolute; inset: 0; opacity: 0; will-change: opacity;
        box-shadow: inset 0 0 44px 10px rgba(15,98,254,.35); }
      .glow.on { opacity: 1; }
      .glow.on::after { animation: breathe 2.4s ease-in-out infinite; }
      @keyframes breathe { 50% { opacity: 1; } }
      .cursor { position: fixed; left: 0; top: 0; width: 32px; height: 32px; opacity: 0; will-change: transform;
        transition: transform var(--dur, 450ms) cubic-bezier(.2,.8,.2,1), opacity 160ms ease;
        filter: drop-shadow(0 2px 4px rgba(0,0,0,.35)); }
      .cursor.on { opacity: 1; }
      .cursor svg { width: 32px; height: 32px; display: block; transform-origin: 5px 5px; transition: transform 110ms ease; }
      .cursor.press svg { transform: scale(.82); }
      .tag { position: absolute; left: 26px; top: 26px; white-space: nowrap; max-width: 280px; overflow: hidden; text-overflow: ellipsis;
        background: #0f62fe; color: #fff; font-size: 12px; line-height: 16px; letter-spacing: .16px; padding: 4px 8px; }
      .tag:empty { display: none; }
      .tag .dots::after { content: ""; animation: dots 1s steps(4) infinite; }
      @keyframes dots { 0% { content: ""; } 25% { content: "."; } 50% { content: ".."; } 75% { content: "..."; } }
      .ripple { position: fixed; width: 12px; height: 12px; margin: -6px 0 0 -6px; border-radius: 50%;
        border: 2px solid #4589ff; animation: ripple 520ms ease-out forwards; }
      @keyframes ripple { to { transform: scale(4.5); opacity: 0; } }
      .hl { position: fixed; outline: 2px solid #0f62fe; outline-offset: 2px; background: rgba(15,98,254,.08);
        transition: opacity 200ms ease; }
      .hl-label { position: absolute; left: -2px; bottom: calc(100% + 6px); background: #0f62fe; color: #fff; font-size: 12px;
        line-height: 16px; padding: 4px 8px; white-space: nowrap; max-width: 320px; overflow: hidden; text-overflow: ellipsis; }
      .pill { position: fixed; top: 12px; left: 50%; transform: translate(-50%, -80px); display: flex; align-items: center; gap: 12px;
        background: #262626; color: #f4f4f4; padding: 0 0 0 16px; height: 40px; font-size: 14px; letter-spacing: .16px;
        box-shadow: 0 2px 6px rgba(0,0,0,.3); pointer-events: auto; transition: transform 240ms cubic-bezier(.2,.8,.2,1); }
      .pill.on { transform: translate(-50%, 0); }
      .pill.passive { pointer-events: none; }
      .pill .dot { position: relative; width: 8px; height: 8px; border-radius: 50%; background: #4589ff; }
      .pill .dot::after { content: ""; position: absolute; inset: 0; border-radius: 50%; background: #4589ff; animation: pulse 1.6s ease-out infinite; }
      .pill.paused .dot, .pill.paused .dot::after { background: #f1c21b; animation: none; }
      @keyframes pulse { from { transform: scale(1); opacity: .7; } to { transform: scale(3); opacity: 0; } }
      .pill button { height: 40px; border: 0; padding: 0 16px; background: #393939; color: #f4f4f4; font-size: 14px; cursor: pointer; }
      .pill button:hover { background: #4c4c4c; }
      .pill button:focus-visible { outline: 2px solid #fff; outline-offset: -2px; }
      .card { position: fixed; right: 16px; bottom: 16px; width: 360px; background: #262626; color: #f4f4f4; pointer-events: auto;
        border-top: 3px solid #0f62fe; box-shadow: 0 4px 16px rgba(0,0,0,.4); padding: 16px; transform: translateY(12px); opacity: 0;
        transition: transform 240ms cubic-bezier(.2,.8,.2,1), opacity 240ms ease; }
      .card.on { transform: none; opacity: 1; }
      .card h2 { margin: 0 0 8px; font-size: 16px; font-weight: 600; line-height: 22px; }
      .card p { margin: 0 0 16px; font-size: 14px; line-height: 20px; color: #c6c6c6; }
      .card textarea { width: 100%; min-height: 56px; margin: 0 0 16px; background: #393939; color: #f4f4f4; border: 0;
        border-bottom: 1px solid #8d8d8d; padding: 8px 12px; font-size: 14px; resize: vertical; }
      .card textarea:focus { outline: 2px solid #fff; outline-offset: -2px; }
      .card .row { display: flex; gap: 1px; margin: 0 -16px -16px; }
      .card .row button { flex: 1; height: 48px; border: 0; font-size: 14px; text-align: left; padding: 0 16px; cursor: pointer; }
      .card .primary { background: #0f62fe; color: #fff; } .card .primary:hover { background: #0353e9; }
      .card .secondary { background: #6f6f6f; color: #fff; } .card .secondary:hover { background: #606060; }
      .card .eyebrow { font-size: 12px; color: #a8a8a8; margin-bottom: 4px; letter-spacing: .32px; }
      @media (prefers-reduced-motion: reduce) { .cursor, .pill, .card { transition: none; } .glow.on::after, .pill .dot::after { animation: none; } }
    `;

    // Rounded "multiplayer" pointer: tip at (5,5) in a 32px box, white outline.
    const ARROW = `<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M6.4 5.1 C5.5 4.7 4.6 5.6 5 6.5 L12.9 27.3 C13.3 28.3 14.7 28.4 15.2 27.4 L18.6 20.8 C19.1 19.8 19.9 19.1 21 18.7 L27.9 16.1 C28.9 15.7 28.9 14.3 27.9 13.9 Z"
        fill="#0f62fe" stroke="#ffffff" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></svg>`;

    function ensure() {
      if (host?.isConnected) return;
      host = document.createElement("periscope-overlay");
      host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;display:block;";
      root = host.attachShadow({ mode: "closed" });
      root.innerHTML = `<style>${CSS}</style><div class="layer">
        <div class="glow"></div>
        <div class="cursor">${ARROW}<div class="tag"></div></div>
        <div class="pill" role="status"><span class="dot"></span><span class="txt"></span><button type="button">Stop</button></div>
      </div>`;
      glow = root.querySelector(".glow");
      cursor = root.querySelector(".cursor");
      label = root.querySelector(".tag");
      pill = root.querySelector(".pill");
      pillText = pill.querySelector(".txt");
      pillBtn = pill.querySelector("button");
      pillBtn.addEventListener("click", () => {
        try { chrome.runtime.sendMessage({ type: paused ? "SL_RESUME" : "SL_PAUSE" }); } catch {}
      });
      (document.documentElement || document).appendChild(host);
      cursor.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    }

    function activity(text) {
      ensure();
      glow.classList.add("on");
      pill.classList.add("on");
      if (!paused) pillText.textContent = text || `${who} is working in this tab`;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(idle, 4000);
    }

    function idle() {
      if (paused) return;
      glow?.classList.remove("on");
      pill?.classList.remove("on");
      cursor?.classList.remove("on");
    }

    function setPaused(arg) {
      if (arg && typeof arg === "object") { if (arg.who) who = arg.who; paused = !!arg.paused; } else paused = !!arg;
      ensure();
      pill.classList.toggle("paused", paused);
      pillText.textContent = paused ? `${who} is paused. You're in control.` : `${who} is working in this tab`;
      pillBtn.textContent = paused ? "Resume" : "Stop";
      if (paused) { glow.classList.remove("on"); cursor.classList.remove("on"); pill.classList.add("on"); clearTimeout(idleTimer); }
      else activity();
      return { ok: true };
    }

    function moveTo({ x, y, text, busy = false, who: name, maxMs = 320 }) {
      if (name) who = name;
      ensure();
      activity();
      pill.classList.add("passive"); // never intercept the click we are about to send
      const dx = x - pos.x, dy = y - pos.y;
      const dist = Math.hypot(dx, dy);
      const dur = pos.x < 0 ? 0 : Math.round(Math.min(maxMs, Math.max(Math.min(120, maxMs), dist * 0.4)));
      cursor.style.setProperty("--dur", `${dur}ms`);
      cursor.classList.add("on");
      label.innerHTML = "";
      if (text) {
        const span = document.createElement("span");
        span.textContent = text;
        if (busy) span.className = "dots";
        label.appendChild(span);
      }
      // Arrow tip is at (5,5) inside the 32px box.
      cursor.style.transform = `translate(${x - 5}px, ${y - 5}px)`;
      pos = { x, y };
      // The service worker waits out the animation; page timers can be throttled.
      return { ok: true, ms: dur };
    }

    function click({ x, y }) {
      ensure();
      cursor.classList.add("press");
      const ring = document.createElement("div");
      ring.className = "ripple";
      ring.style.left = `${x}px`; ring.style.top = `${y}px`;
      root.querySelector(".layer").appendChild(ring);
      setTimeout(() => ring.remove(), 600);
      setTimeout(() => { cursor.classList.remove("press"); pill.classList.remove("passive"); }, 140);
      return { ok: true };
    }

    // Hiding waits until a frame without the overlay has been drawn, so a
    // screenshot taken right after does not show the cursor or the glow.
    function setVisible(v) {
      if (!host) return { ok: true };
      host.style.display = v ? "block" : "none";
      if (v) return { ok: true };
      return new Promise((done) => {
        const t = setTimeout(() => done({ ok: true }), 300);
        requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); done({ ok: true }); }));
      });
    }

    function done() { pill?.classList.remove("passive"); if (label) label.innerHTML = ""; return { ok: true }; }

    async function highlight({ rect, text, durationMs = 4000 }) {
      ensure();
      const box = document.createElement("div");
      box.className = "hl";
      Object.assign(box.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px` });
      if (text) { const l = document.createElement("div"); l.className = "hl-label"; l.textContent = text; box.appendChild(l); }
      root.querySelector(".layer").appendChild(box);
      await moveTo({ x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2), text: "" });
      done();
      setTimeout(() => { box.style.opacity = "0"; setTimeout(() => box.remove(), 250); }, Math.min(durationMs, 30000));
      return { ok: true };
    }

    function handoff({ message, who: name, doneLabel = "Continue" }) {
      if (name) who = name;
      ensure();
      clearTimeout(idleTimer);
      glow.classList.remove("on");
      cursor.classList.remove("on");
      root.querySelector(".card")?.remove();
      const card = document.createElement("div");
      card.className = "card";
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-label", `${who} needs your help`);
      card.innerHTML = `<div class="eyebrow"></div><h2>Your turn</h2><p></p>
        <textarea></textarea>
        <div class="row"><button type="button" class="secondary">Cancel</button><button type="button" class="primary"></button></div>`;
      card.querySelector("p").textContent = message;
      card.querySelector(".primary").textContent = doneLabel === "Done" ? "Done" : "Continue";
      card.querySelector(".eyebrow").textContent = `${who} needs your help`;
      card.querySelector("textarea").placeholder = `Optional note for ${who}`;
      root.querySelector(".layer").appendChild(card);
      // Force a style flush instead of waiting for requestAnimationFrame, which
      // never fires while the page is hidden; the card must be there the
      // moment the user looks.
      void card.offsetWidth;
      card.classList.add("on");
      pill.classList.add("on");
      pillText.textContent = "Waiting for you";
      // Returns at once; the service worker polls handoffState(). A long-held
      // call would be lost on navigation and is slow on a throttled page.
      handoffAnswer = { status: "waiting" };
      const finish = (status) => {
        handoffAnswer = { status, note: card.querySelector("textarea").value.trim() };
        // Tell the service worker at once, so a navigation right after the
        // click (the page reacting to what the user did) cannot lose it.
        try { chrome.runtime.sendMessage({ type: "SL_CARD", answer: handoffAnswer }); } catch {}
        card.classList.remove("on");
        setTimeout(() => card.remove(), 250);
        pill.classList.remove("on");
      };
      card.querySelector(".primary").addEventListener("click", () => finish("continue"));
      card.querySelector(".secondary").addEventListener("click", () => finish("cancelled"));
      card.querySelector(".primary").focus();
      return { ok: true, shown: true };
    }

    let handoffAnswer = null; // { status: "waiting" | "continue" | "cancelled", note }

    /** Current hand-off answer; null means no card on this page (e.g. it navigated). */
    function handoffState() { return handoffAnswer; }

    function handoffClose() {
      root?.querySelector(".card")?.remove();
      pill?.classList.remove("on");
      handoffAnswer = null;
      return { ok: true };
    }

    return { moveTo, click, done, activity, highlight, handoff, handoffState, handoffClose, setPaused, setVisible };
  })();

  globalThis.__periscope = {
    version: 1,
    setFrame, frameInfo, frameCover, waitCheck, hasSelector,
    snapshot, find, getText, target, selectOption, prepareType, readValue, setChecked, fieldKind, isTextField, pageInfo, readiness, watchCheck, secretTarget, readSecret, fileTarget, setFile,
    domClick, domType, domScroll, domSubmit, audit, nextFrame,
    overlay,
  };
})();
