/**
 * approve.js: the approval window (approve.html#<id>).
 *
 * Shows one request from bg/approvals.js and sends back the user's answer. Only
 * real clicks count (event.isTrusted), and Approve is enabled only after a short
 * delay, so a stray Enter or a click aimed at the page underneath cannot approve.
 */
(async () => {
  const id = location.hash.slice(1);
  const $ = (s) => document.querySelector(s);
  let req = null;
  try { req = await chrome.runtime.sendMessage({ type: "APPROVAL_GET", id }); } catch {}
  if (!req) { $("#title").textContent = "This request is no longer waiting."; $("#approve").remove(); $("#deny").textContent = "Close"; $("#deny").onclick = () => window.close(); return; }
  document.title = req.title;
  $("#eyebrow").textContent = req.eyebrow ?? "";
  $("#title").textContent = req.title;
  for (const [k, v, plain] of req.rows ?? []) {
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = v; if (plain) dd.className = "plain";
    $("#rows").append(dt, dd);
  }
  if (req.note) { $("#note").textContent = req.note; $("#note").hidden = false; if (req.warn) $("#note").classList.add("warn"); }
  $("#approve").textContent = req.approveLabel ?? "Approve";
  const decide = (approve) => (e) => {
    if (!e.isTrusted) return;
    chrome.runtime.sendMessage({ type: "APPROVAL_DECIDE", id, approve }).catch(() => {}).finally(() => window.close());
  };
  $("#deny").addEventListener("click", decide(false));
  $("#approve").addEventListener("click", decide(true));
  $("#deny").focus();
  setTimeout(() => { $("#approve").disabled = false; }, 1200);
  // Say how long the request waits (bg/approvals.js closes the window then).
  if (req.expiresAt) {
    const left = () => Math.max(0, Math.round((req.expiresAt - Date.now()) / 1000));
    const tick = () => { $("#deny").textContent = `Deny (${left()} s)`; if (left() > 0) setTimeout(tick, 1000); };
    tick();
  }
})();
