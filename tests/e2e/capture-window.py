#!/usr/bin/env python3
"""
Records one application window (not the screen) as numbered JPEG frames, for
the showcase video. Windows only: it asks the window to draw itself
(PrintWindow), so it works while the window is behind other windows and never
captures anything else on the desktop.

  python e2e/capture-window.py --pid <browser pid> --out <dir> [--fps 12]

Finds the largest visible top-level window of that process (or of a child
process), writes <out>/<milliseconds>.jpg until <out>/stop exists, then
<out>/frames.json with the frame list.
"""
import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import time

from PIL import Image

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)  # real pixels on scaled displays
except Exception:
    pass
user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
user32.GetWindowDC.restype = wt.HDC
user32.GetWindowDC.argtypes = [wt.HWND]
user32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
user32.PrintWindow.argtypes = [wt.HWND, wt.HDC, wt.UINT]
user32.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
gdi32.CreateCompatibleDC.restype = wt.HDC
gdi32.CreateCompatibleDC.argtypes = [wt.HDC]
gdi32.CreateCompatibleBitmap.restype = wt.HBITMAP
gdi32.CreateCompatibleBitmap.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int]
gdi32.SelectObject.restype = wt.HGDIOBJ
gdi32.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
gdi32.DeleteObject.argtypes = [wt.HGDIOBJ]
gdi32.DeleteDC.argtypes = [wt.HDC]
gdi32.GetDIBits.argtypes = [wt.HDC, wt.HBITMAP, wt.UINT, wt.UINT, ctypes.c_void_p, ctypes.c_void_p, wt.UINT]
PW_RENDERFULLCONTENT = 2  # includes GPU-drawn content (a browser), unlike a plain window copy


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [("biSize", wt.DWORD), ("biWidth", wt.LONG), ("biHeight", wt.LONG), ("biPlanes", wt.WORD),
                ("biBitCount", wt.WORD), ("biCompression", wt.DWORD), ("biSizeImage", wt.DWORD),
                ("biXPelsPerMeter", wt.LONG), ("biYPelsPerMeter", wt.LONG), ("biClrUsed", wt.DWORD), ("biClrImportant", wt.DWORD)]


def grab(hwnd):
    """The window as it would be drawn right now, even when other windows cover it."""
    r = wt.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(r))
    w, h = r.right - r.left, r.bottom - r.top
    if w <= 0 or h <= 0:
        raise RuntimeError("window has no size")
    wdc = user32.GetWindowDC(hwnd)
    mdc = gdi32.CreateCompatibleDC(wdc)
    bmp = gdi32.CreateCompatibleBitmap(wdc, w, h)
    old = gdi32.SelectObject(mdc, bmp)
    try:
        if not user32.PrintWindow(hwnd, mdc, PW_RENDERFULLCONTENT):
            raise RuntimeError("PrintWindow failed")
        bi = BITMAPINFOHEADER(ctypes.sizeof(BITMAPINFOHEADER), w, -h, 1, 32, 0, 0, 0, 0, 0, 0)
        buf = ctypes.create_string_buffer(w * h * 4)
        gdi32.GetDIBits(mdc, bmp, 0, h, buf, ctypes.byref(bi), 0)
        return Image.frombuffer("RGB", (w, h), buf, "raw", "BGRX", 0, 1)
    finally:
        gdi32.SelectObject(mdc, old)
        gdi32.DeleteObject(bmp)
        gdi32.DeleteDC(mdc)
        user32.ReleaseDC(hwnd, wdc)


def arg(name, default=None):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


def child_pids(root):
    """root and every process started (directly or not) by it."""
    import subprocess
    out = subprocess.run(["wmic", "process", "get", "ProcessId,ParentProcessId"], capture_output=True, text=True).stdout
    parent = {}
    for line in out.splitlines()[1:]:
        p = line.split()
        if len(p) == 2 and p[0].isdigit() and p[1].isdigit():
            parent[int(p[1])] = int(p[0])
    pids = {root}
    grew = True
    while grew:
        grew = False
        for pid, par in parent.items():
            if par in pids and pid not in pids:
                pids.add(pid)
                grew = True
    return pids


def windows_of(pids, title_part=None):
    found = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    def each(hwnd, _):
        if not user32.IsWindowVisible(hwnd):
            return True
        pid = wt.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value not in pids:
            return True
        r = wt.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(r))
        buf = ctypes.create_unicode_buffer(300)
        user32.GetWindowTextW(hwnd, buf, 300)
        if title_part and title_part.lower() not in buf.value.lower():
            return True
        found.append((max(0, r.right - r.left) * max(0, r.bottom - r.top), hwnd, buf.value))
        return True

    user32.EnumWindows(each, 0)
    return sorted(found, reverse=True)


def main():
    pid = int(arg("--pid"))
    out = arg("--out")
    fps = float(arg("--fps", "12"))
    title = arg("--title")
    os.makedirs(out, exist_ok=True)
    try:
        pids = child_pids(pid)
    except Exception:
        pids = {pid}
    wins = windows_of(pids, title)
    if not wins:
        sys.exit(f"no visible window for process {pid}")
    hwnd = wins[0][1]
    print(f"capturing window {hwnd}: {wins[0][2]!r}", flush=True)
    t0 = time.time()
    frames = []
    step = 1.0 / fps
    while not os.path.exists(os.path.join(out, "stop")):
        started = time.time()
        try:
            img = grab(hwnd)
            ms = round((started - t0) * 1000)
            name = f"{ms:07d}.jpg"
            img.save(os.path.join(out, name), quality=90, subsampling=0)
            frames.append({"t": ms, "file": name})
        except Exception as err:  # the window may be mid-resize; try again next tick
            print("skip:", err, flush=True)
        time.sleep(max(0.0, step - (time.time() - started)))
    json.dump({"start": t0, "frames": frames}, open(os.path.join(out, "frames.json"), "w"))
    print(f"{len(frames)} frames", flush=True)


if __name__ == "__main__":
    main()
