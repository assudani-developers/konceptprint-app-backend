#!/usr/bin/env python3
"""Put the business logo (or its name) on a product photo.

    python3 watermark.py <photo> <out.jpg> <logo file or ""> <text>
"""
import sys
from PIL import Image, ImageDraw, ImageFont, ImageOps

src, out, logo, text = sys.argv[1:5]
img = ImageOps.exif_transpose(Image.open(src)).convert("RGBA")
img.thumbnail((1600, 1600))
bg = Image.new("RGBA", img.size, (255, 255, 255, 255))
img = Image.alpha_composite(bg, img)
w, h = img.size
layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
if logo:
    mark = Image.open(logo).convert("RGBA")
    mark.thumbnail((max(60, w // 4), max(40, h // 5)))
    mark.putalpha(mark.getchannel("A").point(lambda a: int(a * 0.6)))
    layer.paste(mark, (w - mark.width - w // 40, h - mark.height - h // 40), mark)
else:
    size = max(16, w // 18)
    try:
        font = ImageFont.load_default(size)
    except TypeError:
        font = ImageFont.load_default()
    d = ImageDraw.Draw(layer)
    x0, y0, x1, y1 = d.textbbox((0, 0), text, font=font)
    d.text((w - (x1 - x0) - w // 40, h - (y1 - y0) - h // 25), text, font=font, fill=(255, 255, 255, 190), stroke_width=max(1, size // 18), stroke_fill=(0, 0, 0, 110))
Image.alpha_composite(img, layer).convert("RGB").save(out, "JPEG", quality=86)
