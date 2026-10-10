#!/usr/bin/env python3
"""
Builds README media from the e2e runs. Needs Pillow (pip install pillow).

  python e2e/make-media.py images [--out ../docs/images]   composites from e2e/out/*.png
  python e2e/make-media.py demo   [--out ../docs/images]   demo.gif from e2e/out/demo/
  python e2e/make-media.py video  [--out ../docs/media]    demo.mp4 from e2e/out/demo/ (needs ffmpeg)
  python e2e/make-media.py showcase [--out ../docs/media] [--name showcase.mp4]
                                                           the captioned showcase from e2e/out/showcase/

Run `node e2e/run.mjs --shots && node e2e/panel.mjs` first for images,
and `node e2e/demo.mjs` for the demo.
"""
import json
import os
import shutil
import subprocess
import sys
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "out")
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
FONTS = os.path.join(REPO, "extension", "fonts")


def arg(name, default):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


def load(name):
    return Image.open(os.path.join(OUT, name)).convert("RGB")


def row(imgs, h, gap=24, pad=24, bg=(244, 244, 244)):
    rs = [i.resize((round(i.width * h / i.height), h), Image.LANCZOS) for i in imgs]
    c = Image.new("RGB", (sum(r.width for r in rs) + gap * (len(rs) - 1) + pad * 2, h + pad * 2), bg)
    x = pad
    for r in rs:
        c.paste(r, (x, pad))
        x += r.width + gap
    return c


def save(img, dest, maxw):
    img.thumbnail((maxw, maxw), Image.LANCZOS)
    img.save(dest, optimize=True)
    print("wrote", dest)


def images(dest):
    os.makedirs(dest, exist_ok=True)
    save(row([load("act-page.png"), load("panel-act.png")], 900), os.path.join(dest, "hero.png"), 1800)
    save(row([load("panel-welcome.png"), load("panel-welcome-dark.png")], 900), os.path.join(dest, "panel-themes.png"), 1000)
    save(row([load("panel-console.png"), load("panel-network.png"), load("panel-ask.png")], 900), os.path.join(dest, "debugging.png"), 1500)
    save(row([load("panel-activity.png"), load("panel-settings.png")], 900), os.path.join(dest, "activity-settings.png"), 1000)
    for n in ["cursor-in-action.png", "handoff.png", "highlight.png"]:
        save(load(n), os.path.join(dest, n), 1400)


def demo(dest, fps=8, width=1280, video=False):
    src = os.path.join(OUT, "demo")
    tl = json.load(open(os.path.join(src, "timeline.json"), encoding="utf8"))
    scenes = tl["scenes"]
    end = next((s["t"] for s in scenes if s["caption"] == "end"), max(f["t"] for f in tl["page"]))
    start = scenes[0]["t"]
    bold = ImageFont.truetype(os.path.join(FONTS, "IBMPlexSans-SemiBold-Latin1.woff2"), 30)
    small = ImageFont.truetype(os.path.join(FONTS, "IBMPlexSans-Regular-Latin1.woff2"), 18)
    note = "Recorded live. Model replies are scripted so the demo is repeatable."

    def latest(frames, t):
        best = None
        for f in frames:
            if f["t"] <= t:
                best = f
            else:
                break
        return best or frames[0]

    cache = {}

    def frame_img(f):
        if f["file"] not in cache:
            cache.clear()
            cache[f["file"]] = Image.open(os.path.join(src, f["file"])).convert("RGB")
        return cache[f["file"]]

    # Fixed layout: screencast frames can change size mid-run, and a GIF whose
    # frames differ in size leaves stale pixels behind.
    W, H, bar, pad = 1600, 900, 64, 16
    box_h = H - bar - 2 * pad
    panel_w = round(box_h * 400 / 820)
    page_w = W - panel_w - 3 * pad

    def fit(img, w, h):
        img = img.copy()
        img.thumbnail((w, h), Image.LANCZOS)
        return img

    out_frames = []
    t = start
    step = 1000 / fps
    while t <= end:
        page = fit(frame_img(latest(tl["page"], t)), page_w, box_h)
        panel = fit(Image.open(os.path.join(src, latest(tl["panel"], t)["file"])).convert("RGB"), panel_w, box_h)
        canvas = Image.new("RGB", (W, H), (22, 22, 22))
        canvas.paste(Image.new("RGB", (W, H - bar), (224, 224, 224)), (0, bar))
        canvas.paste(page, (pad, bar + pad))
        canvas.paste(panel, (W - pad - panel_w, bar + pad))
        d = ImageDraw.Draw(canvas)
        caption = [s for s in scenes if s["t"] <= t and s["caption"] != "end"]
        d.rectangle([0, 0, 8, bar], fill=(15, 98, 254))
        d.text((28, bar / 2), caption[-1]["caption"] if caption else "", font=bold, fill=(244, 244, 244), anchor="lm")
        d.text((W - 24, bar / 2), note, font=small, fill=(168, 168, 168), anchor="rm")
        out_frames.append(canvas.resize((width, round(H * width / W)), Image.LANCZOS))
        t += step

    if video:
        # An MP4 for sharing: the same frames, smoother, at full colour.
        ffmpeg = os.environ.get("FFMPEG") or shutil.which("ffmpeg")
        if not ffmpeg:
            sys.exit("ffmpeg not found; install it or set FFMPEG")
        tmp = os.path.join(src, "video")
        shutil.rmtree(tmp, ignore_errors=True)
        os.makedirs(tmp)
        hold = round(fps * 2.5)  # rest on the last frame
        for i, f in enumerate(out_frames + [out_frames[-1]] * hold):
            f.save(os.path.join(tmp, f"{i:05d}.png"))
        os.makedirs(dest, exist_ok=True)
        mp4 = os.path.join(dest, "demo.mp4")
        subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-framerate", str(fps), "-i", os.path.join(tmp, "%05d.png"),
                        "-c:v", "libx264", "-crf", "23", "-pix_fmt", "yuv420p", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                        "-movflags", "+faststart", mp4], check=True)
        print(f"wrote {mp4}: {len(out_frames)} frames at {fps} fps, {os.path.getsize(mp4) / 1e6:.1f} MB")
        return

    # One shared palette keeps colours stable between frames and the file small.
    sample = Image.new("RGB", (out_frames[0].width, out_frames[0].height * 4))
    for i, k in enumerate([0, len(out_frames) // 3, 2 * len(out_frames) // 3, len(out_frames) - 1]):
        sample.paste(out_frames[k], (0, out_frames[0].height * i))
    pal = sample.quantize(colors=128, method=Image.Quantize.MEDIANCUT)
    frames = [f.quantize(palette=pal, dither=Image.Dither.NONE) for f in out_frames]
    durations = [round(step)] * len(frames)
    durations[-1] = 2500
    os.makedirs(dest, exist_ok=True)
    gif = os.path.join(dest, "demo.gif")
    frames[0].save(gif, save_all=True, append_images=frames[1:], duration=durations, loop=0, optimize=True, disposal=1)
    print(f"wrote {gif}: {len(frames)} frames, {os.path.getsize(gif) / 1e6:.1f} MB")

    ffmpeg = os.environ.get("FFMPEG")
    if ffmpeg:
        tmp = os.path.join(src, "video")
        os.makedirs(tmp, exist_ok=True)
        for i, f in enumerate(out_frames):
            f.save(os.path.join(tmp, f"{i:05d}.png"))
        webm = os.path.join(dest, "demo.webm")
        os.system(f'"{ffmpeg}" -y -loglevel error -framerate {fps} -i "{tmp}/%05d.png" -c:v libvpx -b:v 2M "{webm}"')
        print("wrote", webm)


def showcase(dest, name="showcase.mp4", fps=12, width=1600):
    """The window recording from e2e/showcase.mjs with a caption bar, as an MP4."""
    src = os.path.join(OUT, "showcase")
    tl = json.load(open(os.path.join(src, "timeline.json"), encoding="utf8"))
    rec = json.load(open(os.path.join(src, "frames.json"), encoding="utf8"))
    frames = rec["frames"]
    t0 = rec["start"] * 1000  # the capture's clock: frame times count from here
    scenes = [{"t": s["at"] - t0, "caption": s["caption"]} for s in tl["scenes"]]
    start = scenes[0]["t"]
    end = next((s["t"] for s in scenes if s["caption"] == "end"), frames[-1]["t"])
    bold = ImageFont.truetype(os.path.join(FONTS, "IBMPlexSans-SemiBold-Latin1.woff2"), 30)
    small = ImageFont.truetype(os.path.join(FONTS, "IBMPlexSans-Regular-Latin1.woff2"), 17)
    note = "Recorded live in Chrome. Model replies are scripted so it is repeatable."
    ffmpeg = os.environ.get("FFMPEG") or shutil.which("ffmpeg")
    if not ffmpeg:
        sys.exit("ffmpeg not found; install it or set FFMPEG")

    first = Image.open(os.path.join(src, frames[0]["file"]))
    bar = 64
    body_h = round(first.height * width / first.width)
    body_h -= body_h % 2
    tmp = os.path.join(src, "video")
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)

    def latest(t):
        best = frames[0]
        for f in frames:
            if f["t"] <= t:
                best = f
            else:
                break
        return best

    n = 0
    t = start
    step = 1000 / fps
    last = None
    while t <= end:
        f = latest(t)
        img = Image.open(os.path.join(src, f["file"])).convert("RGB").resize((width, body_h), Image.LANCZOS)
        canvas = Image.new("RGB", (width, bar + body_h), (22, 22, 22))
        canvas.paste(img, (0, bar))
        d = ImageDraw.Draw(canvas)
        caption = [s for s in scenes if s["t"] <= t and s["caption"] != "end"]
        d.rectangle([0, 0, 8, bar], fill=(15, 98, 254))
        text = caption[-1]["caption"] if caption else ""
        d.text((28, bar / 2), text, font=bold, fill=(244, 244, 244), anchor="lm")
        # The note only when the caption leaves room for it.
        if d.textlength(text, font=bold) + d.textlength(note, font=small) + 90 < width:
            d.text((width - 24, bar / 2), note, font=small, fill=(168, 168, 168), anchor="rm")
        canvas.save(os.path.join(tmp, f"{n:05d}.png"))
        last = canvas
        n += 1
        t += step
    for _ in range(round(fps * 2.5)):  # rest on the last frame
        last.save(os.path.join(tmp, f"{n:05d}.png"))
        n += 1
    os.makedirs(dest, exist_ok=True)
    mp4 = os.path.join(dest, name)
    subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-framerate", str(fps), "-i", os.path.join(tmp, "%05d.png"),
                    "-c:v", "libx264", "-crf", "22", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4], check=True)
    print(f"wrote {mp4}: {n} frames at {fps} fps ({n / fps:.0f} s), {os.path.getsize(mp4) / 1e6:.1f} MB")


if __name__ == "__main__":
    what = sys.argv[1] if len(sys.argv) > 1 else ""
    dest = os.path.abspath(arg("--out", os.path.join(REPO, "docs", "images")))
    if what == "images":
        images(dest)
    elif what == "demo":
        demo(dest)
    elif what == "showcase":
        showcase(os.path.abspath(arg("--out", os.path.join(REPO, "docs", "media"))), arg("--name", "showcase.mp4"))
    elif what == "video":
        demo(os.path.abspath(arg("--out", os.path.join(REPO, "docs", "media"))), fps=15, width=1600, video=True)
    else:
        print(__doc__)
        sys.exit(1)
