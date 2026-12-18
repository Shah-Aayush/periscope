/**
 * End-to-end checks for frames and focus typing, against test-pages/frames/:
 * a same-origin frame, a frame from another site (its own process in Chrome),
 * and an xterm-like terminal in another-site frame whose only input is a
 * hidden helper textarea. Called by run.mjs.
 */

const REF = (name) => new RegExp(`${name}[^\\n]*\\[ref=((?:f\\d+:)?e\\d+)\\]`);

export async function frameChecks({ mcp, check, expect, base, textOf, swEval, sleep }) {
  const call = async (name, args = {}) => mcp.callTool({ name, arguments: args });
  const t = async (name, args) => textOf(await call(name, args));
  const ok = async (name, args) => {
    const r = await call(name, args);
    expect(!r.isError, `${name} ${JSON.stringify(args)} failed: ${textOf(r)}`);
    return textOf(r);
  };
  const refIn = (outline, name) => {
    const m = REF(name).exec(outline);
    if (!m) throw new Error(`no ref for ${name} in:\n${outline}`);
    return m[1];
  };
  const open = async () => {
    await ok("browser_navigate", { url: `${base}/frames/` });
    // The other-site frames load after the page itself.
    await ok("browser_wait_for", { text: "Welcome to the test shell", timeoutMs: 10000 });
  };

  await check("snapshot shows same-origin and other-site frames in place, with frame refs", async () => {
    await open();
    const s = await ok("browser_snapshot", {});
    expect(/iframe "Same-origin settings" \[frame=f\d+\]/.test(s), s);
    expect(/iframe "Key pairs console" \[frame=f\d+\] http:\/\/localhost:\d+\/frames\/cross\.html/.test(s), s);
    expect(/iframe "Terminal" \[frame=f\d+\]/.test(s), s);
    refIn(s, 'textbox "City"');
    refIn(s, 'textbox "Key pair name"');
    expect(/Frames: 4\./.test(s), `frame count line: ${s.slice(0, 400)}`);
    // A srcdoc frame inside the other-site frame is read too, nested under it.
    refIn(s, 'textbox "Card holder"');
    // A frame's content sits under its iframe line, indented one level deeper.
    const lines = s.split("\n");
    const at = lines.findIndex((l) => l.includes('iframe "Key pairs console"'));
    const indent = (l) => l.match(/^ */)[0].length;
    expect(lines.slice(at + 1).some((l) => l.includes('textbox "Key pair name"') && indent(l) > indent(lines[at])), "frame content is not nested under its iframe");
    expect(!s.includes("Hidden frame") || !/Hidden frame[^\n]*\n\s+- heading "Settings"/.test(s), "a hidden frame's content was shown");
    expect(!s.includes("ghp_abcdefghij") && s.includes("[REDACTED]"), "a token inside the other-site frame was not redacted");
    const g = await ok("browser_get_text", {});
    expect(g.includes("Import key pair") && g.includes("[Frame f") && !g.includes("ghp_abcdefghij"), g.slice(0, 1500));
    return `${s.split("\n").length} lines`;
  });

  await check("type and click by ref inside a same-origin frame", async () => {
    const s = await ok("browser_snapshot", { filter: "interactive" });
    await ok("browser_type", { ref: refIn(s, 'textbox "City"'), text: "Pune" });
    await ok("browser_click", { ref: refIn(s, 'button "Save city"') });
    await ok("browser_wait_for", { text: "Saved city: Pune", timeoutMs: 3000 });
  });

  await check("type, select and click by ref inside another site's frame, below the fold", async () => {
    const s = await ok("browser_snapshot", {});
    const typed = await ok("browser_type", { ref: refIn(s, 'textbox "Key pair name"'), text: "periscope-test" });
    expect(typed.includes('Field now contains: "periscope-test"'), typed);
    await ok("browser_select_option", { ref: refIn(s, 'combobox "Region'), values: ["ap-south-1"] });
    const clicked = await ok("browser_click", { ref: refIn(s, 'button "Import key pair"') });
    expect(clicked.includes('Clicked button "Import key pair"'), clicked);
    const w = await ok("browser_wait_for", { text: "Imported key pair periscope-test in ap-south-1", timeoutMs: 5000 });
    return w;
  });

  await check("browser_find searches frames and gives top-page points", async () => {
    const f = await ok("browser_find", { query: "Key pair name" });
    const m = /\[ref=(f\d+:e\d+)\] at \((\d+), (\d+)\) in frame (f\d+)/.exec(f);
    expect(m && m[1].startsWith(`${m[4]}:`), f);
  });

  await check("a selector is looked up in the frames, or only where frame says", async () => {
    const r = await ok("browser_type", { selector: "#key-name", text: "by-selector" });
    expect(r.includes('Field now contains: "by-selector"'), r);
    const top = await call("browser_type", { selector: "#key-name", frame: "top", text: "x" });
    expect(top.isError && /No element matches #key-name/.test(textOf(top)), textOf(top));
  });

  await check("a click at x and y gives focus inside another site's frame; typing then goes there", async () => {
    const f = await ok("browser_find", { query: "Key pair name" });
    const [, x, y] = /textbox "Key pair name"[^\n]*at \((\d+), (\d+)\)/.exec(f) ?? [];
    expect(x, f);
    await ok("browser_click", { x: Number(x), y: Number(y) });
    const r = await ok("browser_type", { text: "typed-by-focus", clear: true });
    expect(/textbox "Key pair name" \[ref=f\d+:e\d+\] in frame f\d+, which had focus/.test(r), r);
    expect(r.includes('Field now contains: "typed-by-focus"'), r);
  });

  await check("a web terminal with no field to point at: click into it, type, submit", async () => {
    const f = await ok("browser_find", { query: "Terminal screen" });
    const [, x, y] = /Terminal screen[^\n]*at \((\d+), (\d+)\) in frame/.exec(f) ?? [];
    expect(x, f);
    await ok("browser_click", { x: Number(x), y: Number(y) });
    const r = await ok("browser_type", { text: "echo hello from periscope", submit: true });
    expect(/Terminal input.*which had focus.*Pressed Enter/.test(r), r);
    await ok("browser_wait_for", { text: "$ echo hello from periscope", timeoutMs: 3000 });
    // A newline in the text runs the line too, as a pasted script would.
    const w = await ok("browser_type", { text: "whoami\n" });
    const seen = await call("browser_wait_for", { text: "cloudshell-user", timeoutMs: 3000 });
    expect(!seen.isError, `${textOf(seen)}\ntype said: ${w}\npage: ${(await t("browser_get_text", {})).slice(-400)}`);
    const g = await ok("browser_get_text", {});
    expect(/\$ echo hello from periscope[\s\S]*hello from periscope[\s\S]*\$ whoami[\s\S]*cloudshell-user/.test(g), g.slice(-800));
  });

  await check("typing with nothing focused says to click first", async () => {
    await open();
    const r = await call("browser_type", { text: "lost" });
    expect(r.isError && /Nothing on the page has focus/.test(textOf(r)), textOf(r));
  });

  await check("something in the top page over a frame is named before a click lands on it", async () => {
    let s = await ok("browser_snapshot", {});
    await ok("browser_click", { ref: refIn(s, 'button "Cover the page"') });
    const r = await call("browser_click", { ref: refIn(s, 'textbox "City"') });
    expect(r.isError && /covered by dialog "Busy veil/.test(textOf(r)) && /close control: button "Close"/.test(textOf(r)), textOf(r));
    const d = await ok("browser_click", { ref: refIn(s, 'textbox "City"'), dismissOverlay: true });
    expect(/Closed dialog "Busy veil[^"]*" \[ref=e\d+\] with button "Close"/.test(d), d);
  });

  await check("a ref from before its frame navigated fails clearly", async () => {
    const s = await ok("browser_snapshot", {});
    const ref = refIn(s, 'textbox "Key pair name"');
    await ok("browser_evaluate", { expression: "document.getElementById('cross').src = document.getElementById('cross').src + '?again=1'" });
    await ok("browser_wait_for", { timeMs: 800 });
    const r = await call("browser_type", { ref, text: "stale" });
    expect(r.isError && new RegExp(`Frame ${ref.split(":")[0]} is not on the page any more`).test(textOf(r)), textOf(r));
    const s2 = await ok("browser_snapshot", {});
    expect(refIn(s2, 'textbox "Key pair name"').split(":")[0] !== ref.split(":")[0], "the reloaded frame kept its old name");
  });

  await check("frames from a site the user blocked are not read", async () => {
    const before = await swEval("periscope.tools.getSettings().then((s) => s.blockedSites)");
    try {
      await swEval(`periscope.tools.saveSettings({ blockedSites: ["localhost"] })`);
      const s = await ok("browser_snapshot", {});
      expect(/iframe "Key pairs console" \(the user blocked Periscope on this frame's site\)/.test(s), s);
      expect(!s.includes("Key pair name") && !s.includes("Terminal input"), s);
      // A frame inside a blocked frame has no site of its own; it is blocked with it.
      expect(!s.includes("Card holder") && !s.includes("Nested card form"), s);
      const nested = await call("browser_type", { selector: "#holder", text: "x" });
      expect(nested.isError && !/Typed/.test(textOf(nested)), textOf(nested));
      const g = await ok("browser_get_text", {});
      expect(!g.includes("Import key pair") && !g.includes("Nested card form"), g);
      const f = await ok("browser_find", { query: "Key pair name" });
      expect(f.includes("Nothing on the page matches"), f);
    } finally {
      await swEval(`periscope.tools.saveSettings({ blockedSites: ${JSON.stringify(before ?? [])} })`);
    }
  });
  await check("frames a page fills by script (src empty or missing, document.write, blob:, late) are read and work", async () => {
    await ok("browser_navigate", { url: `${base}/frames/blank.html` });
    // One frame is written 2.5 s after load, after the page was already read once.
    await ok("browser_snapshot", {});
    await ok("browser_wait_for", { text: "Load balancers", timeoutMs: 6000 });
    await ok("browser_wait_for", { text: "Key pairs", timeoutMs: 3000 });
    const s = await ok("browser_snapshot", {});
    // src="" inside display: contents wrappers, with a blank frame nested in it.
    expect(/iframe "Instances" \[frame=f\d+\] about:blank/.test(s), s);
    expect(s.includes("Instance i-0abc123 is running"), s);
    for (const name of ['textbox "Find instance', 'textbox "Group name"', 'textbox "Key pair name"', 'textbox "Volume size"', 'button "Create load balancer"']) refIn(s, name);
    const g = await ok("browser_get_text", {});
    expect(g.includes("Instances (1)") && g.includes("Security groups") && g.includes("Volumes") && g.includes("Load balancers"), g.slice(0, 1500));

    await ok("browser_type", { ref: refIn(s, 'textbox "Find instance'), text: "web-1" });
    await ok("browser_click", { ref: refIn(s, 'button "Launch instances"') });
    await ok("browser_wait_for", { text: "Launch wizard opened for web-1", timeoutMs: 3000 });
    await ok("browser_type", { ref: refIn(s, 'textbox "Group name"'), text: "sg-web" });
    await ok("browser_click", { ref: refIn(s, 'button "Create security group"') });
    await ok("browser_wait_for", { text: "Created sg-web", timeoutMs: 3000 });
    await ok("browser_type", { ref: refIn(s, 'textbox "Key pair name"'), text: "deploy" });
    await ok("browser_click", { ref: refIn(s, 'button "Create key pair"') });
    await ok("browser_wait_for", { text: "Created key pair deploy", timeoutMs: 3000 });
    await ok("browser_type", { ref: refIn(s, 'textbox "Volume size"'), text: "20" });
    await ok("browser_click", { ref: refIn(s, 'button "Create volume"') });
    await ok("browser_wait_for", { text: "Volume of 20 GiB", timeoutMs: 3000 });
    await ok("browser_click", { ref: refIn(s, 'button "Create load balancer"') });
    await ok("browser_wait_for", { text: "Load balancer wizard", timeoutMs: 3000 });
    // Coordinate clicks reach into a blank frame too.
    await ok("browser_evaluate", { expression: "scrollTo(0, 0)" });
    const f = await ok("browser_find", { query: "Find instance" });
    const at = /at \((\d+), (\d+)\)/.exec(f);
    expect(at, f);
    await ok("browser_click", { x: Number(at[1]), y: Number(at[2]) });
    await ok("browser_type", { text: "db-2" });
    await ok("browser_click", { ref: refIn(s, 'button "Launch instances"') });
    await ok("browser_wait_for", { text: "Launch wizard opened for web-1db-2", timeoutMs: 3000 });
  });
}
