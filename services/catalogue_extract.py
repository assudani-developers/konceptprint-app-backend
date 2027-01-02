#!/usr/bin/env python3
"""Read a product catalogue (PDF or photo) into products: name, price, details and photos.

Works on any kind of catalogue PDF:
  * digital PDFs with real text  -> text is read directly, photos are cut from the page
  * scanned / exported-as-image PDFs -> each page is read with OCR (tesseract), including
    prices printed as light text on a dark pill ("₹180"), and photos are found on the page
  * one photo showing several products numbered 1..N with a price under each -> the photo
    is cut into N parts, one per product, following where each price sits
  * price lists in columns (Code | Item | MOQ | Rate), with or without a rupee sign
  * photos with names and no price, or photos with nothing written at all: every photo still
    becomes a draft, and "needs" says what a person has to fill in

Usage: catalogue_extract.py <file> <out_dir> [max_pages]
       catalogue_extract.py --page <file> <out_file.jpg> <page>              one page as a picture
       catalogue_extract.py --crop <file> <out_dir> <page> <x0> <y0> <x1> <y1>   part of a page (0..1)
Prints JSON: {"pages", "method", "title", "items": [...], "text", "emptyPages": [...]}
Needs: PyMuPDF (fitz), Pillow, tesseract on PATH (for scanned pages).
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid

try:
    import fitz  # PyMuPDF
    from PIL import Image, ImageOps
except Exception as e:  # pragma: no cover
    print(json.dumps({"error": f"PyMuPDF and Pillow are needed: pip install pymupdf pillow ({e})"}))
    sys.exit(0)

TESS = os.environ.get("TESSERACT_BIN") or shutil.which("tesseract") or next(
    (p for p in ("/opt/homebrew/bin/tesseract", "/usr/local/bin/tesseract", "/usr/bin/tesseract") if os.path.exists(p)), None)
OCR_DPI = 200
PRICE_RE = re.compile(r"(?:₹|\brs\.?|\binr\b|\bm\.?r\.?p\b\.?|\b(?:price|rate|cost)\b)\s*[:\-=]?\s*(?:₹|rs\.?|inr)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)", re.I)
# The other way round: "345/-", "345 INR", "1,200 Rs"
PRICE_AFTER_RE = re.compile(r"(?<![\w.,])([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:/-|/=|₹|(?:inr|rs|rupees?)\b)", re.I)
SKU_RE = re.compile(r"\b(?:sku|model(?:\s*no)?|(?:item|product|art(?:icle)?|design)?\s*(?:code|no))\b\.?\s*[:#\-]?\s*([A-Z0-9][A-Z0-9/\-]*\d[A-Z0-9/\-]*)", re.I)
MOQ_RE = re.compile(r"\b(?:moq|min(?:imum)?\.?\s*(?:order|qty|quantity)?(?:\s*(?:qty|quantity))?)\b\D{0,8}(\d{1,5})", re.I)
# "Size: 10 inch", "Colour - Black": a detail of the product, not its name
DETAIL_RE = re.compile(r"^\s*(?:size|colou?rs?|code|sku|model|moq|min\b|material|capacity|weight|pack(?:ing|aging)?|dimensions?|qty|hsn|gst|branding|note)\b", re.I)
PAGE_NO_RE = re.compile(r"^\s*(?:page\s*)?\d{1,3}(?:\s*(?:/|of)\s*\d{1,3})?\s*$", re.I)
TMP = tempfile.mkdtemp(prefix="kp-cat-")


def norm(t):
    return re.sub(r"\s+", " ", re.sub(r"\d+", "#", t.lower())).strip()


def run_tess(img, psm, extra=()):
    if not TESS:
        return ""
    f = os.path.join(TMP, f"{uuid.uuid4().hex}.png")
    img.save(f)
    try:
        return subprocess.run([TESS, f, "stdout", "--psm", str(psm), *extra], capture_output=True, text=True, timeout=60).stdout
    except Exception:
        return ""
    finally:
        try:
            os.unlink(f)
        except OSError:
            pass


# ---------------- connected regions on a small mask ----------------
def components(mask, W, H):
    seen = bytearray(W * H)
    out = []
    for i in range(W * H):
        if not mask[i] or seen[i]:
            continue
        st = [i]
        seen[i] = 1
        x0 = y0 = 10 ** 9
        x1 = y1 = -1
        n = 0
        while st:
            j = st.pop()
            x, y = j % W, j // W
            n += 1
            if x < x0: x0 = x
            if x > x1: x1 = x
            if y < y0: y0 = y
            if y > y1: y1 = y
            for k in (j - 1, j + 1, j - W, j + W):
                if 0 <= k < W * H and not seen[k] and mask[k] and abs(k % W - x) <= 1:
                    seen[k] = 1
                    st.append(k)
        out.append((x0, y0, x1, y1, n))
    return out


# ---------------- prices on dark pills (light text on dark) ----------------
def is_rupee_glyph(c, g, H):
    """₹ has two horizontal bars in its top part; digits have at most one there."""
    px = c.load()
    x0, x1 = g
    w = x1 - x0 + 1
    rows = [y for y in range(H) if any(px[x, y] < 110 for x in range(x0, x1 + 1))]
    if not rows:
        return False
    t, b = rows[0], rows[-1]
    h = b - t + 1
    runs, inrun = [], False
    for i, y in enumerate(range(t, b + 1)):
        s = sum(1 for x in range(x0, x1 + 1) if px[x, y] < 110) / w
        if s >= 0.6 and not inrun:
            runs.append([i, i]); inrun = True
        elif s >= 0.6:
            runs[-1][1] = i
        else:
            inrun = False
    bars = [r for r in runs if (r[0] + r[1]) / 2 < 0.38 * h]
    return len(bars) >= 2 and runs[0][0] <= 0.08 * h


def read_pill(gray, box):
    c = ImageOps.invert(gray.crop(box))
    W, H = c.size
    full = run_tess(c.resize((W * 2, H * 2)), 7).strip()
    m = PRICE_RE.search(full)
    if m:
        return float(m.group(1).replace(",", ""))
    px = c.load()
    cols = [sum(1 for y in range(int(H * .15), int(H * .85)) if px[x, y] < 110) for x in range(W)]
    groups, cur = [], None
    for x, v in enumerate(cols):
        if v > 0 and cur is None:
            cur = [x, x]
        elif v > 0:
            cur[1] = x
        elif cur is not None and x - cur[1] > 2:
            groups.append(cur); cur = None
    if cur:
        groups.append(cur)
    groups = [g for g in groups if g[0] > H * 0.3 and g[1] < W - H * 0.3]
    if not groups:
        return None
    def digits_of(im):
        t = run_tess(im.resize((W * 2, H * 2)), 7, ("-c", "tessedit_char_whitelist=0123456789.,")).replace(",", "")
        m = re.search(r"\d+(?:\.\d{1,2})?", t.replace(" ", ""))
        return m.group(0) if m else ""
    full = digits_of(c)
    if len(groups) >= 2 and is_rupee_glyph(c, groups[0], H):
        # The ₹ sign is read as a digit: drop it. Cross-check with the pill read without it.
        img = c.copy()
        from PIL import ImageDraw
        ImageDraw.Draw(img).rectangle((0, 0, groups[0][1] + 2, H), fill=255)
        masked = digits_of(img)
        # How many digits are printed = glyphs after the ₹. Pick the reading with that many digits.
        want = len(groups) - 1
        cands = [x for x in (full, full[1:] if len(full) >= 2 else "", masked) if x]
        exact = [x for x in cands if len(x.replace(".", "")) == want]
        val = exact[0] if exact else (masked or full)
    else:
        val = full
    try:
        return float(val) if val else None
    except ValueError:
        return None


def find_pills(gray, scale_to_page):
    sc = 4
    small = gray.resize((max(1, gray.width // sc), max(1, gray.height // sc)))
    W, H = small.size
    px = small.load()
    mask = bytearray(1 if px[i % W, i // W] < 70 else 0 for i in range(W * H))
    out = []
    for (x0, y0, x1, y1, n) in components(mask, W, H):
        w, h = x1 - x0 + 1, y1 - y0 + 1
        if n < 40 or h < 6 or h > 0.08 * H or w < h * 1.4 or w > W * 0.5 or n < 0.6 * w * h:
            continue
        box = (x0 * sc + 4, y0 * sc + 4, (x1 + 1) * sc - 4, (y1 + 1) * sc - 4)
        price = read_pill(gray, box)
        if price and price > 0:
            out.append({"text": f"₹{price:g}", "price": price, "bbox": [v * scale_to_page for v in box], "size": (box[3] - box[1]) * scale_to_page, "pill": True})
    return out


# ---------------- lines of text on a page ----------------
def text_lines(page):
    lines = []
    for b in page.get_text("dict").get("blocks", []):
        for ln in b.get("lines", []):
            spans = [s for s in ln.get("spans", []) if s.get("text", "").strip()]
            if not spans:
                continue
            t = " ".join(s["text"].strip() for s in spans)
            x0 = min(s["bbox"][0] for s in spans); y0 = min(s["bbox"][1] for s in spans)
            x1 = max(s["bbox"][2] for s in spans); y1 = max(s["bbox"][3] for s in spans)
            lines.append({"text": t, "bbox": [x0, y0, x1, y1], "size": max(s.get("size", 0) for s in spans)})
    return lines


def ocr_lines(page):
    pix = page.get_pixmap(dpi=OCR_DPI)
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    k = 72.0 / OCR_DPI
    gray = img.convert("L")
    tsv = run_tess(gray, 11, ("tsv",))
    groups = {}
    for row in tsv.splitlines()[1:]:
        parts = row.split("\t")
        if len(parts) < 12 or not parts[11].strip():
            continue
        try:
            conf = float(parts[10])
        except ValueError:
            continue
        if conf < 35:
            continue
        key = (parts[2], parts[3], parts[4])
        x, y, w, h = (int(v) for v in parts[6:10])
        groups.setdefault(key, []).append((x, y, w, h, parts[11]))
    lines = []
    for ws in groups.values():
        t = " ".join(w[4] for w in ws).strip()
        if not re.search(r"[A-Za-z0-9]", t):
            continue
        x0 = min(w[0] for w in ws); y0 = min(w[1] for w in ws)
        x1 = max(w[0] + w[2] for w in ws); y1 = max(w[1] + w[3] for w in ws)
        hs = sorted(w[3] for w in ws)
        lines.append({"text": t, "bbox": [x0 * k, y0 * k, x1 * k, y1 * k], "size": hs[len(hs) // 2] * k * 0.75})
    lines += find_pills(gray, k)
    return lines, img


def price_of(line):
    if "price" in line:
        return line["price"]
    m = PRICE_RE.search(line["text"]) or PRICE_AFTER_RE.search(line["text"])
    if m:
        try:
            v = float(m.group(1).replace(",", ""))
            return v if 0 < v < 10_000_000 else None
        except ValueError:
            return None
    return None


# ---------------- photos on a page ----------------
def photo_regions_scanned(img, page_w, page_h, avoid):
    """Find big photo blocks on a scanned page: areas that differ from the page background."""
    sc = max(1, img.width // 160)
    small = img.convert("RGB").resize((max(1, img.width // sc), max(1, img.height // sc)))
    W, H = small.size
    px = small.load()
    border = [px[x, 0] for x in range(W)] + [px[x, H - 1] for x in range(W)] + [px[0, y] for y in range(H)] + [px[W - 1, y] for y in range(H)]
    bg = tuple(sorted(c[i] for c in border)[len(border) // 2] for i in range(3))
    mask = bytearray(W * H)
    for i in range(W * H):
        c = px[i % W, i // W]
        if abs(c[0] - bg[0]) + abs(c[1] - bg[1]) + abs(c[2] - bg[2]) > 36:
            mask[i] = 1
    fx, fy = page_w / W, page_h / H
    out = []
    for (x0, y0, x1, y1, n) in components(mask, W, H):
        w, h = x1 - x0 + 1, y1 - y0 + 1
        if w * h < 0.03 * W * H or w < 0.12 * W or h < 0.08 * H or n < 0.35 * w * h:
            continue
        r = [x0 * fx, y0 * fy, (x1 + 1) * fx, (y1 + 1) * fy]
        if any(overlap(r, a) > 0.5 * area(a) for a in avoid):
            continue
        out.append(r)
    return out


# Pictures that are page furniture (background, logo, flag): the same file on many pages.
FURNITURE = set()


def find_furniture(pages):
    seen = {}
    for p in pages:
        pa = p.rect.width * p.rect.height
        for i in p.get_image_info(hashes=True):
            share = area(list(fitz.Rect(i["bbox"]) & p.rect)) / pa
            if share > 0.8 or share < 0.015:
                seen[i["digest"]] = seen.get(i["digest"], set()) | {p.number}
    FURNITURE.update(d for d, on in seen.items() if len(on) >= max(5, 0.3 * len(pages)))


def photo_regions_text(page, min_share=0.02):
    pa = page.rect.width * page.rect.height
    out = []
    for info in page.get_image_info(hashes=True):
        if info["digest"] in FURNITURE:
            continue
        r = fitz.Rect(info["bbox"]) & page.rect
        if r.is_empty or r.width * r.height < min_share * pa:
            continue
        out.append([r.x0, r.y0, r.x1, r.y1])
    # drop images fully inside a bigger one
    out.sort(key=area, reverse=True)
    keep = []
    for r in out:
        if not any(overlap(r, k) > 0.9 * area(r) for k in keep):
            keep.append(r)
    return keep


def area(r):
    return max(0, r[2] - r[0]) * max(0, r[3] - r[1])


def overlap(a, b):
    return area([max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])]) if a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3] else 0


def photo_markers(page, rect, n):
    """Numbers 1..N printed in white on a group photo: their x positions (page units), or None."""
    r = fitz.Rect(rect) & page.rect
    pix = page.get_pixmap(dpi=110, clip=r)
    g = Image.frombytes("RGB", (pix.width, pix.height), pix.samples).convert("L")
    sc = max(1, g.width // 400)
    s = g.resize((max(1, g.width // sc), max(1, g.height // sc)))
    W, H = s.size
    px = s.load()
    mask = bytearray(1 if px[i % W, i // W] > 228 else 0 for i in range(W * H))
    blobs = []
    for x0, y0, x1, y1, c in components(mask, W, H):
        w, h = x1 - x0 + 1, y1 - y0 + 1
        if 0.04 * H <= h <= 0.2 * H and w <= h * 1.1 and c >= 0.15 * w * h:
            blobs.append(((x0 + x1) / 2 * sc, (y0 + y1) / 2 * sc, h * sc))
    best = []
    for b in blobs:
        row = [o for o in blobs if abs(o[1] - b[1]) < b[2] * 0.4 and abs(o[2] - b[2]) < b[2] * 0.35]
        if len(row) > len(best):
            best = row
    if len(best) != n:
        return None
    k = r.width / g.width
    return sorted(r.x0 + o[0] * k for o in best)


def save_region(page, rect, out_dir, tag):
    r = fitz.Rect(rect) & page.rect
    if r.is_empty:
        return ""
    zoom = min(3.0, max(1.0, 1100 / max(r.width, r.height)))
    pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=r)
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    name = f"cat-{uuid.uuid4().hex[:10]}-{tag}.jpg"
    img.save(os.path.join(out_dir, name), "JPEG", quality=84, optimize=True)
    return name


# ---------------- products on one page ----------------
def is_label(line, skip):
    t = line["text"].strip()
    if norm(t) in skip or PAGE_NO_RE.match(t) or len(re.sub(r"[^A-Za-z]", "", t)) < 3:
        return False
    if price_of(line) is not None:
        return False
    return True


def name_left(price, lines, used, skip):
    """Price-list tables: the name sits on the same row, to the left of the price."""
    pcy = (price["bbox"][1] + price["bbox"][3]) / 2
    ph = price["bbox"][3] - price["bbox"][1]
    best, best_dx = None, None
    for i, ln in enumerate(lines):
        if i in used or not is_label(ln, skip):
            continue
        cy = (ln["bbox"][1] + ln["bbox"][3]) / 2
        dx = price["bbox"][0] - ln["bbox"][2]
        if abs(cy - pcy) <= max(4, ph * 0.6) and 0 <= dx <= 450 and (best_dx is None or dx < best_dx):
            best, best_dx = i, dx
    return best


def name_above(price, lines, used, skip):
    left = name_left(price, lines, used, skip)
    if left is not None:
        return lines[left]["text"].strip(), [left]
    px = (price["bbox"][0] + price["bbox"][2]) / 2
    best, best_score = None, None
    for i, ln in enumerate(lines):
        if i in used or not is_label(ln, skip):
            continue
        gap = price["bbox"][1] - ln["bbox"][3]
        if gap < -4 or gap > 260:
            continue
        cx = (ln["bbox"][0] + ln["bbox"][2]) / 2
        dx = abs(cx - px)
        if dx > max(140, (ln["bbox"][2] - ln["bbox"][0])):
            continue
        score = gap + dx * 1.5
        if best_score is None or score < best_score:
            best, best_score = i, score
    if best is None:
        return None, []
    # names that wrap onto two lines: take the line right above it too
    picked = [best]
    top = lines[best]
    for i, ln in enumerate(lines):
        if i in used or i in picked or not is_label(ln, skip):
            continue
        g = top["bbox"][1] - ln["bbox"][3]
        cx1 = (ln["bbox"][0] + ln["bbox"][2]) / 2
        cx2 = (top["bbox"][0] + top["bbox"][2]) / 2
        if -2 <= g <= top["size"] * 0.9 and abs(cx1 - cx2) < 40 and abs(ln["size"] - top["size"]) < 1.5:
            picked.insert(0, i)
            break
    return " ".join(lines[i]["text"].strip() for i in picked), picked


def good_text(t):
    letters = re.sub(r"[^A-Za-z]", "", t)
    if re.search(r"\d", t) and len(letters) >= 1:
        return True  # "500 ml", "24* hours"
    return len(letters) >= 4 and re.search(r"[aeiouAEIOU]", letters) is not None


def gap(a, b):
    """Distance between two boxes, 0 when they touch. Straight below or beside counts as nearer than diagonal."""
    dx = max(0, a[0] - b[2], b[0] - a[2])
    dy = max(0, a[1] - b[3], b[1] - a[3])
    return (dx * dx + dy * dy) ** 0.5 + (60 if dx > 0 and dy > 0 else 0)


def cell_items(lines, regions, skip):
    """One product per photo: whatever is written nearest to a photo belongs to it, on any side of it.
    The biggest writing is the name. Works with the price above, below, beside, or missing."""
    if not regions:
        return []
    cells = [{"rect": r, "labels": [], "prices": []} for r in regions]
    top = min(r[1] for r in regions)
    late = []
    # Lines written right under each other are one block and stay together, even when the last of
    # them ("Code: 204") is closer to the next photo than to its own.
    blocks = []
    for ln in sorted(lines, key=lambda l: (l["bbox"][1], l["bbox"][0])):
        if price_of(ln) is None and not is_label(ln, skip):
            continue
        b = ln["bbox"]
        home = next((k for k in reversed(blocks) if -3 <= b[1] - k[-1]["bbox"][3] <= max(ln["size"], k[-1]["size"]) * 1.1
                     and min(b[2], k[-1]["bbox"][2]) - max(b[0], k[-1]["bbox"][0]) > 0), None)
        if home:
            home.append(ln)
        else:
            blocks.append([ln])
    placed = []
    for block in blocks:
        # Measured from the line that is closest to a photo.
        near = min(cells, key=lambda c: min(gap(l["bbox"], c["rect"]) for l in block))
        placed += [(ln, near, min(gap(l["bbox"], near["rect"]) for l in block)) for ln in block]
    for ln, near, far in placed:
        priced = price_of(ln) is not None
        if far > 230:
            continue
        if priced:
            near["prices"].append(ln)
        elif ln["bbox"][3] <= top + 2:
            late.append((near, ln))  # above every photo: a page heading, unless a photo has no other words
        else:
            near["labels"].append(ln)
    if any(not c["labels"] for c in cells):
        for c, ln in late:
            if not c["labels"]:
                c["labels"].append(ln)
    items = []
    for c in sorted(cells, key=lambda c: (round(c["rect"][1] / 40), c["rect"][0])):
        names = sorted([l for l in c["labels"] if not DETAIL_RE.match(l["text"])], key=lambda l: (-round(l["size"]), l["bbox"][1]))
        name, used = "", []
        if names:
            t0 = names[0]
            name, used = t0["text"].strip(), [t0]
            for ln in names[1:]:
                if abs(ln["size"] - t0["size"]) <= 0.6 and 0 <= ln["bbox"][1] - t0["bbox"][3] <= t0["size"] * 0.7 and len(name) + len(ln["text"]) < 90:
                    name, used = f"{name} {ln['text'].strip()}", used + [ln]
                    break
        rest = [l["text"].strip() for l in sorted(c["labels"], key=lambda l: l["bbox"][1]) if l not in used and len(l["text"]) <= 90]
        # The selling rate wins over an MRP printed next to it.
        ps = sorted(c["prices"], key=lambda l: (bool(re.search(r"m\.?r\.?p", l["text"], re.I)), l["bbox"][1]))
        items.append({"name": name, "price": price_of(ps[0]) if ps else None, "rect": c["rect"], "highlights": rest[:8],
                      "words": " \n ".join([*rest, *[p["text"] for p in ps]])})
    return items


HEAD = {
    "price": re.compile(r"\b(?:rate|price|amount|cost|mrp|dp|selling)\b", re.I),
    "moq": re.compile(r"\b(?:moq|min|minimum|qty|quantity)\b", re.I),
    "sku": re.compile(r"\b(?:code|sku|model|art|article|item\s*no|design\s*no)\b", re.I),
    "name": re.compile(r"\b(?:item|product|name|description|particulars?|details)\b", re.I),
}
NUM_CELL = re.compile(r"^(?:₹|rs\.?|inr)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:/-|/=)?(?:\s*(?:/|per)?\s*(?:pcs?|pieces?|each|unit|nos?|set))?$", re.I)


def table_items(lines, skip):
    """Price lists in columns. Column headings are used when there are any; otherwise the last number
    in a row is the price, the longest words are the name."""
    rows = []
    for ln in sorted(lines, key=lambda l: ((l["bbox"][1] + l["bbox"][3]) / 2, l["bbox"][0])):
        cy = (ln["bbox"][1] + ln["bbox"][3]) / 2
        if rows and abs(rows[-1]["cy"] - cy) <= max(3, ln["size"] * 0.45):
            rows[-1]["cells"].append(ln)
        else:
            rows.append({"cy": cy, "cells": [ln]})
    cols, items = {}, []
    for row in rows:
        cells = sorted(row["cells"], key=lambda l: l["bbox"][0])
        kinds = {}
        for c in cells:
            for k in ("price", "moq", "sku", "name"):
                if len(c["text"]) <= 30 and k not in kinds and not re.search(r"\d", c["text"]) and HEAD[k].search(c["text"]):
                    kinds[k] = c
                    break
        if len(kinds) >= 2 and "price" in kinds:
            cols = {k: (c["bbox"][0] + c["bbox"][2]) / 2 for k, c in kinds.items()}
            starts = {k: c["bbox"][0] for k, c in kinds.items()}
            continue
        if len(cells) < 2:
            continue
        got = {}
        if cols:
            for c in cells:
                k = min(cols, key=lambda k: min(abs(c["bbox"][0] - starts[k]), abs((c["bbox"][0] + c["bbox"][2]) / 2 - cols[k])))
                got.setdefault(k, []).append(c["text"].strip())
            m = NUM_CELL.match(" ".join(got.get("price", [])))
            price = float(m.group(1).replace(",", "")) if m else None
            name = " ".join(got.get("name", []))
            sku = " ".join(got.get("sku", []))
            q = re.search(r"\d{1,5}", " ".join(got.get("moq", [])))
            moq = int(q.group(0)) if q else 0
        else:
            nums = [(i, NUM_CELL.match(c["text"].strip())) for i, c in enumerate(cells)]
            nums = [(i, m) for i, m in nums if m]
            words = [c["text"].strip() for c in cells if len(re.sub(r"[^A-Za-z]", "", c["text"])) >= 3]
            if not nums or nums[-1][0] == 0 or not words:
                continue
            price = float(nums[-1][1].group(1).replace(",", ""))
            name = max(words, key=len)
            sku = next((c["text"].strip() for c in cells if c["text"].strip() != name and re.fullmatch(r"[A-Z]{1,5}[-/ ]?\d{1,6}[A-Z]?", c["text"].strip())), "")
            whole = [int(float(m.group(1).replace(",", ""))) for i, m in nums[:-1] if i > 0 and "." not in m.group(1)]
            moq = whole[-1] if whole else 0
        if len(re.sub(r"[^A-Za-z]", "", name)) < 3 or norm(name) in skip:
            continue
        if price is None and not sku:
            continue
        items.append({"name": name, "price": price, "sku": sku[:40], "minQty": moq if 0 < moq <= 100000 else 0, "highlights": [], "images": []})
    # One lucky row on a cover or a contact page is not a price list.
    return items if cols or len(items) >= 3 else []


def finish(items, page, pno, out_dir):
    """Cut the photos of cell_items and drop the working fields."""
    for k, it in enumerate(items):
        rect = it.pop("rect", None)
        it["images"] = [x for x in [save_region(page, rect, out_dir, f"p{pno}-{k}")] if x] if rect else it.get("images", [])
        it["page"] = pno
    return items


# ---------------- grids: photo, name or code under it, price under that ----------------
CODE_RE = re.compile(r"^[A-Za-z]{1,5}[-/ ]?\d{1,5}[A-Za-z]?$")
SOON_RE = re.compile(r"coming\s*soon|new\s*product|out\s*of\s*stock", re.I)
EXTRA_VIEW_RE = re.compile(r"^(?:inside|back|front|side|open|close[- ]?up|other\s*view)(?:\s*view|\s*side)?$", re.I)
CONTENTS_RE = re.compile(r"^\s*(?:category\s*list|table\s*of\s*contents|contents|index)\s*:?\s*$", re.I)
KEEP_CAPS = {"LED", "KK", "WSK", "UV", "USB", "MOQ", "ID", "PVC", "ABS", "SS", "TV", "DTF"}


def nice(t):
    """SHOUTED NAMES read better in title case; codes and sizes stay as printed."""
    if t != t.upper():
        return t
    return " ".join(w if w in KEEP_CAPS or re.search(r"\d", w) else "-".join(x[:1] + x[1:].lower() for x in w.split("-")) for w in t.split())


def merge_regions(rects):
    """One card is sometimes drawn with two overlapping pictures."""
    out = [list(r) for r in rects]
    again = True
    while again:
        again = False
        for i in range(len(out)):
            for j in range(i + 1, len(out)):
                if overlap(out[i], out[j]) > 0.25 * min(area(out[i]), area(out[j])):
                    a, b = out[i], out.pop(j)
                    out[i] = [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]
                    again = True
                    break
            if again:
                break
    return out


def cx(b):
    return (b[0] + b[2]) / 2


def page_title(lines, regions, skip):
    """The heading above the photos, e.g. "VEGAN PASSPORT COVERS"."""
    top = min((r[1] for r in regions), default=1e9)
    sizes = sorted(l["size"] for l in lines)
    mid = sizes[len(sizes) // 2] if sizes else 0
    heads = [l for l in lines if l["bbox"][3] <= top + 4 and price_of(l) is None and is_label(l, skip) and l["size"] >= 1.15 * mid]
    return max(heads, key=lambda l: l["size"]) if heads else None


ON_DEMAND_RE = re.compile(r"^(?:price\s*)?(?:on\s*(?:demand|request)|call\s*for\s*price|dm\s*for\s*price|ask\s*for\s*price)$", re.I)
# "1 - 45, 2 - 70, 9 - X" or "15 TO 20 - 60": numbered pieces in one photo, each with its own price.
NUMBERED_RE = re.compile(r"(\d{1,3})(?:\s*to\s*(\d{1,3}))?\s*[-–:=]\s*(\d{1,6}(?:\.\d{1,2})?(?![\d.])|x\b)", re.I)


def numbered_items(page, pno, out_dir, skip, lines, regions):
    rows = []
    for l in lines:
        t = l["text"].strip()
        found = list(NUMBERED_RE.finditer(t))
        if found and not re.sub(r"[\s,;&/.|]+", "", NUMBERED_RE.sub("", t)):
            rows.append((l, found))
    if sum(len(f) for _, f in rows) < 2 and not any(m.group(2) for _, f in rows for m in f):
        return []
    head = page_title(lines, regions, skip)
    title = nice(head["text"].strip()) if head else "Item"
    photos, items = {}, []
    for l, found in rows:
        over = [r for r in regions if r[0] - 20 <= cx(l["bbox"]) <= r[2] + 20 and r[1] < l["bbox"][1]]
        rect = max(over, key=lambda r: r[3], default=None)
        key = tuple(rect) if rect else None
        if key and key not in photos:
            photos[key] = save_region(page, rect, out_dir, f"p{pno}-{len(photos)}")
        for m in found:
            if m.group(3).lower() == "x":
                continue
            first, last = int(m.group(1)), int(m.group(2) or m.group(1))
            for n in range(first, min(last, first + 60) + 1):
                items.append({"name": f"{title} - No. {n}", "sku": "", "price": float(m.group(3)), "highlights": [l["text"].strip()],
                              "images": [photos[key]] if photos.get(key) else [], "fromGroupPhoto": True, "page": pno, "category": title, "n": n})
    items.sort(key=lambda it: it.pop("n"))
    return items


def code_grid(page, pno, out_dir, skip, lines):
    """Many small items, each with only a code under it, and one price for the page (charms, beads)."""
    codes = [l for l in lines if CODE_RE.match(l["text"].strip())]
    prices = [l for l in lines if price_of(l) is not None]
    if len(codes) < 8 or len(prices) > 3:
        return []
    head = page_title([l for l in lines if l not in codes], [l["bbox"] for l in codes], skip)
    title = nice(head["text"].strip()) if head else "Item"
    xs = sorted(cx(l["bbox"]) for l in codes)
    steps = sorted(b - a for a, b in zip(xs, xs[1:]) if b - a > 8)
    wide = steps[len(steps) // 2] if steps else 60
    best = max((price_of(p) for p in prices), default=None)
    items = []
    for l in sorted(codes, key=lambda l: (round(l["bbox"][1] / 10), l["bbox"][0])):
        x, y = cx(l["bbox"]), l["bbox"][1]
        above = [o["bbox"][3] for o in codes if abs(cx(o["bbox"]) - x) < wide / 2 and o["bbox"][3] < y - 8]
        start = max(above) + 2 if above else max(y - wide, head["bbox"][3] + 2 if head else 0)
        photo = save_region(page, [x - wide * 0.47, max(start, y - wide * 1.25), x + wide * 0.47, y - 1], out_dir, f"p{pno}-{len(items)}")
        code = l["text"].strip()
        items.append({"name": f"{title} - {code}", "sku": code, "price": best, "images": [photo] if photo else [], "page": pno,
                      "highlights": [p["text"].strip() for p in prices], "category": title,
                      "otherPrices": sorted({price_of(p) for p in prices if price_of(p) != best}), "minQty": 1})
    return items


def grid_items(page, pno, out_dir, skip, lines, regions):
    regions = merge_regions(regions)
    prices = sorted([l for l in lines if price_of(l) is not None or ON_DEMAND_RE.match(l["text"].strip())], key=lambda l: (l["bbox"][1], l["bbox"][0]))
    if len(prices) < 2 or len(regions) < 2:
        return []
    inside = lambda b: any(overlap(b, r) > 0.6 * area(b) for r in regions)
    head = page_title(lines, regions, skip)
    title = nice(head["text"].strip()) if head else ""
    labels = [l for l in lines if price_of(l) is None and not ON_DEMAND_RE.match(l["text"].strip()) and l is not head and norm(l["text"]) not in skip and not inside(l["bbox"])]
    used = set()

    def stacked(anchor):
        """Lines written one above the other, going up from a price or from a photo's caption."""
        block, top = [], anchor["bbox"][1]
        width = max((r[2] - r[0] for r in regions), default=120)
        for l in sorted(labels, key=lambda l: -l["bbox"][3]):
            if id(l) in used or abs(cx(l["bbox"]) - cx(anchor["bbox"])) > max(30, 0.45 * width):
                continue
            if l["bbox"][3] > top + l["size"] * 0.45 or top - l["bbox"][3] > max(14, l["size"] * 1.4):
                continue
            if any(o is not anchor and abs(cx(o["bbox"]) - cx(anchor["bbox"])) < 40 and l["bbox"][3] - 4 <= o["bbox"][1] < top - 4 for o in prices):
                break
            block.insert(0, l)
            top = l["bbox"][1]
        return block, top

    free = list(regions)

    def photo_over(x, top):
        near = [r for r in free if r[0] - 8 <= x <= r[2] + 8 and r[3] <= top + 12 and top - r[3] < 0.1 * page.rect.height]
        if not near:
            return None
        r = max(near, key=lambda r: r[3])
        free.remove(r)
        return r

    found, extra = [], []
    for p in prices:
        block, top = stacked(p)
        rect = photo_over(cx(p["bbox"]), top) if block else None
        if rect is None:
            extra.append(p)
            continue
        used.update(id(l) for l in block)
        found.append((rect, block, p))
    if len(found) < max(2, 0.6 * (len(prices) - len([e for e in extra if any(abs(cx(e["bbox"]) - cx(f[2]["bbox"])) < 60 and 0 <= e["bbox"][1] - f[2]["bbox"][1] < 40 for f in found)]))):
        return []
    # Something written right under a price (a code, an MOQ) belongs to that card. These rules only read
    # upwards from the price, so leave such a layout to the general rules, which read all sides.
    for l in labels:
        if id(l) not in used and any(abs(cx(l["bbox"]) - cx(p["bbox"])) < 60 and -3 <= l["bbox"][1] - p["bbox"][3] < 24 for _, _, p in found):
            return []
    views, unpriced = [], []
    for rect in list(free):
        caption = [l for l in labels if id(l) not in used and abs(cx(l["bbox"]) - cx(rect)) < (rect[2] - rect[0]) * 0.6 and -12 <= l["bbox"][1] - rect[3] < 60]
        text = " ".join(l["text"].strip() for l in sorted(caption, key=lambda l: l["bbox"][1]))
        if not text or SOON_RE.search(text):
            continue
        if EXTRA_VIEW_RE.match(text):
            views.append(rect)
        else:
            unpriced.append((rect, sorted(caption, key=lambda l: l["bbox"][1]), None))
    shared = [x for x in (save_region(page, r, out_dir, f"p{pno}-view{k}") for k, r in enumerate(views[:3])) if x]
    items = []
    for k, (rect, block, p) in enumerate(found + unpriced):
        names = [l["text"].strip() for l in block if not DETAIL_RE.match(l["text"])]
        details = [l["text"].strip() for l in block if DETAIL_RE.match(l["text"])]
        name = " ".join(names)
        if SOON_RE.search(name):
            continue
        sku = ""
        if CODE_RE.match(name) or (len(name) <= 4 and re.search(r"[a-z][A-Z]", name)):
            sku, name = name, f"{title} - {name}" if title else name
        else:
            name = nice(name)
        others, notes = [], []
        if p is not None and price_of(p) is None:
            notes = ["Price on demand"]
        elif p is not None:
            for e in extra:
                if abs(cx(e["bbox"]) - cx(p["bbox"])) < 60 and 0 <= e["bbox"][1] - p["bbox"][1] < 40:
                    others.append(price_of(e))
                    notes += [p["text"].strip(), e["text"].strip()]
        photo = save_region(page, rect, out_dir, f"p{pno}-{k}")
        items.append({"name": name, "sku": sku, "price": price_of(p) if p is not None else None, "otherPrices": others,
                      "highlights": details + notes, "words": " \n ".join(details), "page": pno, "category": title,
                      "images": ([photo] if photo else []) + shared})
    return items


def page_items(page, pno, out_dir, skip, scanned, pre):
    lines, img = pre
    pw, ph = page.rect.width, page.rect.height
    if any(CONTENTS_RE.match(ln["text"]) for ln in lines):
        return [], lines
    if not scanned:
        found = code_grid(page, pno, out_dir, skip, lines) or numbered_items(page, pno, out_dir, skip, lines, photo_regions_text(page, 0.008)) or grid_items(page, pno, out_dir, skip, lines, photo_regions_text(page, 0.008))
    else:
        found = []  # read word positions are too rough for the grid rules; the general ones below do better
    if found:
        return found, lines
    prices = [ln for ln in lines if price_of(ln) is not None]
    if not prices:
        rows = table_items(lines, skip) if len(lines) >= 4 else []
        if rows:
            for it in rows:
                it["page"] = pno
            return rows, lines
    if not prices or not scanned:
        found = photo_regions_scanned(img, pw, ph, []) if scanned else photo_regions_text(page)
        if found:
            # Small logos and icons beside real product photos are not products.
            big = sorted(area(r) for r in found)[-1]
            found = [r for r in found if area(r) >= 0.2 * big]
        inside = lambda ln: any(overlap(ln["bbox"], r) > 0.6 * area(ln["bbox"]) for r in found)
        cells = cell_items([ln for ln in lines if not inside(ln) and (not scanned or price_of(ln) is not None or good_text(ln["text"]))], found, skip)
        if not prices:
            return finish(cells, page, pno, out_dir), lines
        # Every price sits beside its own photo: the plainest layout there is, on whichever side it is written.
        # A photo with a name and no price among them is kept too, for a person to price.
        priced = sum(c["price"] is not None for c in cells)
        if len(found) >= 2 and priced == len(prices) and priced >= 0.5 * len(cells) and sum(bool(c["name"]) for c in cells) >= 0.7 * len(cells):
            return finish(cells, page, pno, out_dir), lines
    regions = photo_regions_scanned(img, pw, ph, []) if scanned else photo_regions_text(page)
    regions.sort(key=area, reverse=True)
    # A dark patch inside a photo is not a price pill.
    def inside_photo(ln):
        cx, cy = (ln["bbox"][0] + ln["bbox"][2]) / 2, (ln["bbox"][1] + ln["bbox"][3]) / 2
        return any(r[0] <= cx <= r[2] and r[1] <= cy <= r[3] and area(r) > 6 * area(ln["bbox"]) for r in regions)
    real = [ln for ln in prices if not (ln.get("pill") and inside_photo(ln))]
    if real and len(real) < len(prices):
        lines = [ln for ln in lines if not (ln.get("pill") and inside_photo(ln))]
        prices = real
    # A photo that is mostly a price pill / label is not a product photo.
    regions = [r for r in regions if not any(overlap(r, p["bbox"]) > 0.5 * area(r) for p in prices)]
    # Words printed on the product photo (an engraved name, a logo) are not the product's name.
    def on_photo(ln):
        cx, cy = (ln["bbox"][0] + ln["bbox"][2]) / 2, (ln["bbox"][1] + ln["bbox"][3]) / 2
        return any(r[0] <= cx <= r[2] and r[1] <= cy <= r[3] for r in regions)
    lines = [ln for ln in lines if price_of(ln) is not None or (not on_photo(ln) and (not scanned or good_text(ln["text"])))]
    prices = [ln for ln in lines if price_of(ln) is not None]
    used = set(i for i, ln in enumerate(lines) if price_of(ln) is not None)
    items = []
    if len(prices) == 1:
        p = prices[0]
        labels = [(i, ln) for i, ln in enumerate(lines) if is_label(ln, skip)]
        # the title is the biggest text on the page (not the running header)
        labels.sort(key=lambda x: (-round(x[1]["size"], 1), x[1]["bbox"][1]))
        name, picked = (labels[0][1]["text"].strip(), [labels[0][0]]) if labels else ("", [])
        if labels:
            # Titles that wrap onto a second line of the same size ("Imported Leather Coin / Pouch Series")
            t0 = labels[0][1]
            for i, ln in labels[1:]:
                if abs(ln["size"] - t0["size"]) <= 0.6 and 0 <= ln["bbox"][1] - t0["bbox"][3] <= t0["size"] * 0.7 and abs(ln["bbox"][0] - t0["bbox"][0]) < t0["size"] * 3:
                    name = f"{name} {ln['text'].strip()}"
                    picked.append(i)
                    break
        used.update(picked)
        rest = [ln for i, ln in sorted(labels, key=lambda x: (x[1]["bbox"][1], x[1]["bbox"][0])) if i not in used and len(ln["text"]) <= 70]
        hl = []
        for ln in rest:
            for part in re.split(r"\s*[·•|]\s*", ln["text"]):
                part = part.strip(" -–•·")
                if scanned and re.fullmatch(r"[A-Z]{2,}", part):
                    continue  # bits of a running header / labels read by OCR ("JEWELEERY", "SIZE")
                if len(part) >= 3 and norm(part) not in skip and good_text(part):
                    hl.append(part)
        items.append({"name": name, "price": price_of(p), "bbox": p["bbox"], "highlights": hl[:8]})
    else:
        for p in sorted(prices, key=lambda l: (round(l["bbox"][1] / 20), l["bbox"][0])):
            name, picked = name_above(p, lines, used, skip)
            used.update(picked)
            items.append({"name": name or "", "price": price_of(p), "bbox": p["bbox"], "highlights": []})

    if len(items) == 1:
        it = items[0]
        it["images"] = [save_region(page, r, out_dir, f"p{pno}-{k}") for k, r in enumerate(regions[:5])]
    else:
        n = len(items)
        if len(regions) >= n:
            free = list(regions[: max(n * 2, n)])
            for it in items:
                bx = it["bbox"]
                cx = (bx[0] + bx[2]) / 2
                def d(r):
                    rcx = (r[0] + r[2]) / 2
                    below = 0 if r[3] <= bx[1] + 10 else 400
                    return abs(rcx - cx) + max(0, bx[1] - r[3]) * 0.5 + below
                free.sort(key=d)
                r = free.pop(0) if free else None
                it["images"] = [save_region(page, r, out_dir, f"p{pno}")] if r else []
            # A photo left over beside priced ones is a product whose price could not be read, not nothing.
            if n < len(regions) < 2 * n:
                sizes = sorted(area(r) for r in regions[:n])
                named = {tuple(c["rect"]): c for c in cell_items([ln for i, ln in enumerate(lines) if i not in used or price_of(ln) is not None], regions, skip)}
                for r in list(free):
                    if area(r) >= 0.5 * sizes[len(sizes) // 2]:
                        c = named.get(tuple(r), {})
                        items.append({"name": c.get("name", "") if c.get("price") is None else "", "price": None, "highlights": c.get("highlights", []) if c.get("price") is None else [],
                                      "bbox": r, "images": [save_region(page, r, out_dir, f"p{pno}-x")]})
        elif regions:
            # One photo with several products: cut it where the prices sit.
            big = regions[0]
            row = sorted(items, key=lambda it: (it["bbox"][0] + it["bbox"][2]) / 2)
            xs = [(it["bbox"][0] + it["bbox"][2]) / 2 for it in row]
            horizontal = max(it["bbox"][1] for it in row) - min(it["bbox"][1] for it in row) < ph * 0.15
            if horizontal:
                # Prefer the numbers printed on the photo itself; else where the prices sit.
                xs = (photo_markers(page, big, len(row)) if not scanned else None) or xs
                cuts = [big[0]] + [(xs[i] + xs[i + 1]) / 2 for i in range(len(xs) - 1)] + [big[2]]
                for i, it in enumerate(row):
                    x0, x1 = max(big[0], cuts[i]), min(big[2], cuts[i + 1])
                    it["images"] = [save_region(page, [x0, big[1], x1, big[3]], out_dir, f"p{pno}-{i}")] if x1 - x0 > 8 else []
                    it["fromGroupPhoto"] = True
                group = save_region(page, big, out_dir, f"p{pno}-all")
                for it in row:
                    it["images"].append(group)
            else:
                col = sorted(items, key=lambda it: it["bbox"][1])
                ys = [(it["bbox"][1] + it["bbox"][3]) / 2 for it in col]
                cuts = [big[1]] + [(ys[i] + ys[i + 1]) / 2 for i in range(len(ys) - 1)] + [big[3]]
                for i, it in enumerate(col):
                    it["images"] = [save_region(page, [big[0], cuts[i], big[2], cuts[i + 1]], out_dir, f"p{pno}-{i}")]
                    it["fromGroupPhoto"] = True
        for it in items:
            it.setdefault("images", [])
    for it in items:
        it["images"] = [x for x in it["images"] if x]
        it["page"] = pno
        it.pop("bbox", None)
    return items, lines


def main():
    if len(sys.argv) < 3:
        print(json.dumps({"error": "usage: catalogue_extract.py <file> <out_dir> [max_pages]"}))
        return
    src, out_dir = sys.argv[1], sys.argv[2]
    max_pages = int(sys.argv[3]) if len(sys.argv) > 3 else 120
    os.makedirs(out_dir, exist_ok=True)
    try:
        doc = fitz.open(src)
    except Exception as e:
        print(json.dumps({"error": "This file is damaged and could not be opened. Please send the PDF again or try another copy."}))
        return
    if doc.needs_pass:
        print(json.dumps({"error": "This PDF has a password. Open it, save a copy without the password, and add that copy."}))
        return
    pages = list(doc)[:max_pages]
    if not pages:
        print(json.dumps({"error": "This PDF has no pages."}))
        return
    scanned_flags = [len(p.get_text().strip()) < 20 for p in pages]
    # Without tesseract the words on scanned pages can't be read, but their photos still can.

    # Text that repeats on most pages is a running header/footer, never a product name.
    first_pass = []
    for p, sc in zip(pages, scanned_flags):
        first_pass.append(None if sc else text_lines(p))
    counts = {}
    text_pages = [ls for ls in first_pass if ls is not None]
    H0 = pages[0].rect.height if pages else 800
    edge = lambda l: l["bbox"][1] < 0.12 * H0 or l["bbox"][3] > 0.9 * H0  # headers/footers live at the edges
    for ls in text_pages:
        for t in set(norm(l["text"]) for l in ls if edge(l)):
            counts[t] = counts.get(t, 0) + 1
    skip = {t for t, c in counts.items() if len(text_pages) >= 3 and c >= max(3, 0.4 * len(text_pages))}

    # Read every page once (OCR for scanned ones), then learn the running header from all of them.
    pre = [ocr_lines(p) if sc else (ls, None) for p, sc, ls in zip(pages, scanned_flags, first_pass)]
    scanned_lines = [pr[0] for pr, sc in zip(pre, scanned_flags) if sc]
    if scanned_lines:
        c2 = {}
        for ls in scanned_lines:
            for t in set(norm(l["text"]) for l in ls if edge(l)):
                c2[t] = c2.get(t, 0) + 1
        skip |= {t for t, c in c2.items() if len(scanned_lines) >= 3 and c >= max(3, 0.4 * len(scanned_lines))}
        # OCR misreads of the header ("BOTTEES COLEEC TION") are close to it: skip them too.
        import difflib
        tops = [norm(l["text"]) for ls in scanned_lines for l in ls if edge(l) and len(l["text"]) >= 5]
        for t in set(tops):
            similar = sum(1 for u in tops if difflib.SequenceMatcher(None, t, u).ratio() > 0.6)
            if len(scanned_lines) >= 3 and similar >= max(3, 0.4 * len(scanned_lines)):
                skip.add(t)
        heads = [t for t in skip if len(t) > 8]
        for ls in scanned_lines:
            for l in ls:
                t = norm(l["text"])
                if l["bbox"][1] < 60 and any(difflib.SequenceMatcher(None, t, h).ratio() > 0.75 for h in heads):
                    skip.add(t)
    find_furniture(pages)
    items, all_text, section = [], [], ""
    for pno, (p, sc) in enumerate(zip(pages, scanned_flags), start=1):
        its, lines = page_items(p, pno, out_dir, skip, sc, pre[pno - 1])
        all_text.append("\n".join(l["text"] for l in pre[pno - 1][0]))
        # A page with nothing but a big heading starts a section ("T-SHIRTS", "MUGS").
        if not sc and not its and not photo_regions_text(p):
            words = [l for l in lines if norm(l["text"]) not in skip and len(re.sub(r"[^A-Za-z]", "", l["text"])) >= 3]
            if words:
                big = max(l["size"] for l in words)
                # Top to bottom, with the "&" that stands on a line of its own ("BOTTLES / & / TUMBLERS").
                head = [l for l in lines if l["size"] >= big - 0.5 and (l in words or l["text"].strip() == "&")]
                section = nice(" ".join(l["text"].strip() for l in sorted(head, key=lambda l: (l["bbox"][1], l["bbox"][0]))))[:60]
        for it in its:
            it["section"] = section
        items.extend(its)
    # A cover picture on the first page is not a product when the pages after it have products.
    first = [it for it in items if it["page"] == 1]
    if len(first) == 1 and len(items) > 1 and first[0].get("price") is None and len(pages) > 1:
        r = max((photo_regions_text(pages[0]) if not scanned_flags[0] else [[0, 0, pages[0].rect.width, pages[0].rect.height]]) or [[0, 0, 0, 0]], key=area)
        if area(r) > 0.6 * pages[0].rect.width * pages[0].rect.height:
            items.remove(first[0])
    title = ""
    header_counts = sorted(((c, t) for t, c in counts.items() if t in skip and len(t) > 6), reverse=True)
    for ls in (scanned_lines or text_pages):
        for l in ls:
            if norm(l["text"]) in skip and len(l["text"]) > 6 and not PAGE_NO_RE.match(l["text"]) and not re.search(r"\d{5}", l["text"]):
                title = l["text"]
                break
        if title:
            break
    for it in items:
        if norm(it["name"]) in skip:
            it["name"] = ""
        # Serial numbers in front of a name are dropped; in a grid they are the product's code ("503 - BLACK").
        nm = it["name"] if "category" in it else re.sub(r"^\s*\d{1,3}\s*[.)|-]\s+", "", it["name"])
        # OCR noise in front of a name ("CO) C) Pure Brass")
        nm = re.sub(r"^(?:\W*[A-Za-z]{0,2}\W+\s*)+(?=[A-Z0-9])", "", nm) if re.match(r"^\W*[A-Za-z]{0,2}\)", nm) else nm
        it["name"] = nm.strip(" |-–·")[:120]
    # A summary price-list page repeats products already found with their photo: keep one.
    seen, unique = {}, []
    for it in items:
        words = it.pop("words", "") or " \n ".join(it.get("highlights") or [])
        if not it.get("sku"):
            m = SKU_RE.search(words)
            it["sku"] = m.group(1)[:40] if m else ""
        if not it.get("minQty"):
            m = MOQ_RE.search(words)
            it["minQty"] = int(m.group(1)) if m and 0 < int(m.group(1)) <= 100000 else 1
        k = re.sub(r"[^a-z0-9]", "", it["name"].lower())
        # Only a bare repeat (a summary price list) is merged; two photos mean two products.
        if k and k in seen and not (it["images"] and seen[k]["images"]) and (None in (it["price"], seen[k]["price"]) or it["price"] == seen[k]["price"]):
            first = seen[k]
            if not first["images"] and it["images"]:
                first["images"] = it["images"]
            if first["price"] is None:
                first["price"] = it["price"]
            elif it["price"] is not None and first["price"] != it["price"]:
                first.setdefault("otherPrices", []).append(it["price"])
            continue
        if k:
            seen[k] = it
        unique.append(it)
    items = unique
    print(json.dumps({
        "pages": len(pages),
        "method": "pdf-ocr" if all(scanned_flags) else ("pdf-mixed" if any(scanned_flags) else "pdf-text"),
        "title": title,
        "items": items[:2000],
        "truncated": len(doc) > len(pages) or len(items) > 2000,
        "emptyPages": [n for n in range(1, len(pages) + 1) if not any(it["page"] == n for it in items)],
        "text": "\n\n".join(all_text)[:20000],
    }, ensure_ascii=False))


def one_page(argv):
    """--page and --crop: for marking a product by hand on a page that could not be read."""
    crop = argv[1] == "--crop"
    try:
        doc = fitz.open(argv[2])
        page = doc[int(argv[4]) - 1]
    except Exception:
        return {"error": "This page could not be opened."}
    r = page.rect
    if crop:
        x0, y0, x1, y1 = (min(1.0, max(0.0, float(v))) for v in argv[5:9])
        if x1 - x0 < 0.02 or y1 - y0 < 0.02:
            return {"error": "Mark a bigger area around the product."}
        os.makedirs(argv[3], exist_ok=True)
        name = save_region(page, [r.x0 + x0 * r.width, r.y0 + y0 * r.height, r.x0 + x1 * r.width, r.y0 + y1 * r.height], argv[3], f"m{argv[4]}")
        return {"image": name}
    zoom = min(3.0, 1100 / max(1, r.width))
    pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom))
    Image.frombytes("RGB", (pix.width, pix.height), pix.samples).save(argv[3], "JPEG", quality=78)
    return {"width": pix.width, "height": pix.height, "pages": len(doc)}


if __name__ == "__main__":
    try:
        if len(sys.argv) > 4 and sys.argv[1] in ("--page", "--crop"):
            print(json.dumps(one_page(sys.argv)))
        else:
            main()
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
