#!/usr/bin/env python3
"""Read a product catalogue (PDF or photo) into products: name, price, details and photos.

Works on any kind of catalogue PDF:
  * digital PDFs with real text  -> text is read directly, photos are cut from the page
  * scanned / exported-as-image PDFs -> each page is read with OCR (tesseract), including
    prices printed as light text on a dark pill ("₹180"), and photos are found on the page
  * one photo showing several products numbered 1..N with a price under each -> the photo
    is cut into N parts, one per product, following where each price sits

Usage: catalogue_extract.py <file> <out_dir> [max_pages]
Prints JSON: {"pages", "method", "title", "items": [...], "text"}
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
PRICE_RE = re.compile(r"(?:₹|\brs\.?|\binr\b|\bmrp\b|\bprice\b\s*[:\-]?)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)", re.I)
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
    m = PRICE_RE.search(line["text"])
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


def photo_regions_text(page):
    pa = page.rect.width * page.rect.height
    out = []
    for info in page.get_image_info():
        r = fitz.Rect(info["bbox"]) & page.rect
        if r.is_empty or r.width * r.height < 0.02 * pa:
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


def page_items(page, pno, out_dir, skip, scanned, pre):
    lines, img = pre
    pw, ph = page.rect.width, page.rect.height
    prices = [ln for ln in lines if price_of(ln) is not None]
    if not prices:
        return [], lines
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
        print(json.dumps({"error": f"Could not open the file: {e}"}))
        return
    pages = list(doc)[:max_pages]
    scanned_flags = [len(p.get_text().strip()) < 20 for p in pages]
    if any(scanned_flags) and not TESS:
        print(json.dumps({"error": "This catalogue is scanned (photos of pages). Install tesseract on the server to read it."}))
        return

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
    items, all_text = [], []
    for pno, (p, sc) in enumerate(zip(pages, scanned_flags), start=1):
        its, lines = page_items(p, pno, out_dir, skip, sc, pre[pno - 1])
        all_text.append("\n".join(l["text"] for l in pre[pno - 1][0]))
        items.extend(its)
    title = ""
    header_counts = sorted(((c, t) for t, c in counts.items() if t in skip and len(t) > 6), reverse=True)
    for ls in (scanned_lines or text_pages):
        for l in ls:
            if norm(l["text"]) in skip and len(l["text"]) > 6 and not PAGE_NO_RE.match(l["text"]):
                title = l["text"]
                break
        if title:
            break
    for it in items:
        if norm(it["name"]) in skip:
            it["name"] = ""
        nm = re.sub(r"^\s*\d{1,3}\s*[.)|-]\s+", "", it["name"])
        # OCR noise in front of a name ("CO) C) Pure Brass")
        nm = re.sub(r"^(?:\W*[A-Za-z]{0,2}\W+\s*)+(?=[A-Z0-9])", "", nm) if re.match(r"^\W*[A-Za-z]{0,2}\)", nm) else nm
        it["name"] = nm.strip(" |-–·")[:120]
    # A summary price-list page repeats products already found with their photo: keep one.
    seen, unique = {}, []
    for it in items:
        k = re.sub(r"[^a-z0-9]", "", it["name"].lower())
        if k and k in seen:
            first = seen[k]
            if not first["images"] and it["images"]:
                first["images"] = it["images"]
            if first["price"] != it["price"]:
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
        "items": items,
        "text": "\n\n".join(all_text)[:20000],
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
