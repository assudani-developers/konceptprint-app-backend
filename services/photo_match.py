#!/usr/bin/env python3
"""Search by photo: find the products that look like a photo, and read any text on it.

Called by routes/workspace.js (POST /workspace/photo-search/image):

    python3 photo_match.py <query image> <cache file>   (product list as JSON on stdin)

stdin:  [{"id": "...", "image": "/abs/path.jpg" | "https://..."}, ...]
stdout: {"matches": [{"id": "...", "score": 0.0-1.0}], "text": "words read from the photo", "indexed": n}

How a photo is compared, all with Pillow + numpy (no AI service, no API key):
  * shape: a 16x16 difference hash of the greyscale picture (outline and layout),
  * colour: a 4x4x4 RGB histogram of the middle of the picture (backgrounds trimmed),
  * edges: a 12x12 grid of how much detail each part of the picture has,
  * outline: how tall or wide the product is once the plain background is cut away.
Each product photo's numbers are kept in the cache file, so only new photos are read.
Text on the photo (model numbers, brand names) is read with the tesseract program when installed.
"""
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import urllib.request

try:
    import numpy as np
    from PIL import Image, ImageOps
except ImportError:  # The Node side falls back to text search.
    print(json.dumps({"error": "Pillow and numpy are needed: pip install pillow numpy"}))
    sys.exit(2)

MAX_BYTES = 8 * 1024 * 1024
VERSION = 3


def load(src):
    if src.startswith("http://") or src.startswith("https://"):
        req = urllib.request.Request(src, headers={"User-Agent": "koncept-photo-match/1"})
        with urllib.request.urlopen(req, timeout=8) as r:
            data = r.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise ValueError("image too large")
        img = Image.open(io.BytesIO(data))
    else:
        if os.path.getsize(src) > MAX_BYTES:
            raise ValueError("image too large")
        img = Image.open(src)
    img = ImageOps.exif_transpose(img)
    if img.mode in ("RGBA", "LA", "P"):
        img = img.convert("RGBA")
        bg = Image.new("RGBA", img.size, (255, 255, 255, 255))
        img = Image.alpha_composite(bg, img)
    return img.convert("RGB")


def trim(img):
    """Cut plain borders (white studio backgrounds) so the product itself is compared."""
    a = np.asarray(img.resize((96, 96)), dtype=np.int16)
    corner = np.median(np.concatenate([a[0], a[-1], a[:, 0], a[:, -1]]), axis=0)
    diff = np.abs(a - corner).sum(axis=2) > 40
    ys, xs = np.where(diff)
    if len(xs) < 40:
        return img
    w, h = img.size
    x0, x1 = xs.min() / 96 * w, (xs.max() + 1) / 96 * w
    y0, y1 = ys.min() / 96 * h, (ys.max() + 1) / 96 * h
    if (x1 - x0) < w * 0.2 or (y1 - y0) < h * 0.2:
        return img
    return img.crop((int(x0), int(y0), int(x1), int(y1)))


def features(img):
    img = trim(img)
    aspect = img.size[0] / max(1, img.size[1])
    grey = np.asarray(img.convert("L").resize((17, 16)), dtype=np.float32)
    dhash = (grey[:, 1:] > grey[:, :-1]).flatten()
    small = np.asarray(img.resize((48, 48)), dtype=np.int32) // 64
    idx = small[..., 0] * 16 + small[..., 1] * 4 + small[..., 2]
    hist = np.bincount(idx.flatten(), minlength=64).astype(np.float32)
    hist /= hist.sum() or 1
    g = np.asarray(img.convert("L").resize((96, 96)), dtype=np.float32)
    ex = np.abs(np.diff(g, axis=1))[:, :95]
    ey = np.abs(np.diff(g, axis=0))[:95, :]
    e = (ex[:95] + ey[:, :95])[:84, :84].reshape(12, 7, 12, 7).mean(axis=(1, 3)).flatten()
    e /= np.linalg.norm(e) or 1
    return {"h": "".join("1" if b else "0" for b in dhash), "c": [round(float(x), 5) for x in hist], "e": [round(float(x), 4) for x in e], "a": round(aspect, 4)}


def similarity(q, p):
    hq = np.frombuffer(q["h"].encode(), dtype=np.uint8)
    hp = np.frombuffer(p["h"].encode(), dtype=np.uint8)
    shape = 1 - np.count_nonzero(hq != hp) / len(hq)
    colour = float(np.minimum(np.array(q["c"]), np.array(p["c"])).sum())
    edges = float(np.dot(np.array(q["e"]), np.array(p["e"])))
    # Shape alone is ~0.5 for unrelated pictures; stretch it so 0.5 counts as nothing.
    shape = max(0.0, (shape - 0.5) * 2)
    aq, ap = q.get("a", 1) or 1, p.get("a", 1) or 1
    aspect = min(aq, ap) / max(aq, ap)
    return round(0.30 * colour + 0.25 * edges + 0.20 * shape + 0.25 * aspect, 4)


def read_text(path):
    tess = os.environ.get("TESSERACT_BIN") or shutil.which("tesseract")
    for cand in [tess, "/opt/homebrew/bin/tesseract", "/usr/local/bin/tesseract", "/usr/bin/tesseract"]:
        if cand and os.path.exists(cand):
            try:
                out = subprocess.run([cand, path, "stdout", "-l", "eng", "--psm", "11"], capture_output=True, text=True, timeout=25)
                return " ".join(out.stdout.split())[:400]
            except Exception:
                return ""
    return ""


def cache_key(src):
    if src.startswith("http"):
        return "u:" + src
    try:
        st = os.stat(src)
        return "f:%s:%d:%d" % (src, int(st.st_mtime), st.st_size)
    except OSError:
        return "f:" + src


def main():
    if len(sys.argv) < 3:
        print(json.dumps({"error": "usage: photo_match.py <image> <cache.json>"}))
        return 2
    query_path, cache_path = sys.argv[1], sys.argv[2]
    products = json.loads(sys.stdin.read() or "[]")
    try:
        with open(cache_path) as f:
            cache = json.load(f)
        if cache.get("v") != VERSION:
            cache = {"v": VERSION, "items": {}}
    except Exception:
        cache = {"v": VERSION, "items": {}}
    items = cache["items"]

    q = features(load(query_path))
    text = read_text(query_path)
    seen, scores, changed = set(), {}, False
    for p in products[:3000]:
        src = str(p.get("image") or "")
        pid = str(p.get("id") or "")
        if not src or not pid:
            continue
        key = hashlib.sha1(cache_key(src).encode()).hexdigest()
        seen.add(key)
        feat = items.get(key)
        if feat is None:
            try:
                feat = features(load(src))
            except Exception:
                feat = {"bad": True}
            items[key] = feat
            changed = True
        if feat.get("bad"):
            continue
        s = similarity(q, feat)
        if s > scores.get(pid, -1):
            scores[pid] = s
    # Forget photos no product uses any more.
    for k in [k for k in items if k not in seen]:
        del items[k]
        changed = True
    if changed:
        tmp = cache_path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(cache, f)
        os.replace(tmp, cache_path)
    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    print(json.dumps({"matches": [{"id": k, "score": v} for k, v in ranked[:40]], "text": text, "indexed": len(items)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
