// Like a password manager: focusing a field marked data-popup opens a frame of this extension.
addEventListener("focusin", (e) => {
  if (!e.target.matches?.("[data-popup]") || document.querySelector("#field-popup")) return;
  const f = document.createElement("iframe");
  f.id = "field-popup";
  f.src = chrome.runtime.getURL("popup.html");
  f.style.cssText = "position:fixed;right:8px;bottom:8px;width:200px;height:80px;border:1px solid #888";
  document.documentElement.append(f);
});
