# Generates the app icons (run once; output is committed): python3 scripts/make-icons.py
from PIL import Image, ImageDraw, ImageFont
import os
OUT = os.path.join(os.path.dirname(__file__), '..', 'assets', 'app')
NAVY, WHITE, RED = (11, 26, 48), (255, 255, 255), (215, 38, 61)
FONT = '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf'

def icon(size, maskable=False, rounded=True):
    s = size * 4  # supersample
    im = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    if maskable or not rounded: d.rectangle([0, 0, s, s], fill=NAVY)
    else: d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.2), fill=NAVY)
    scale = 0.6 if maskable else 0.68  # maskable: keep inside the 80% safe zone
    f = ImageFont.truetype(FONT, int(s * 0.42 * scale / 0.8))
    text = 'LW'
    b = d.textbbox((0, 0), text, font=f)
    w, h = b[2] - b[0], b[3] - b[1]
    r = s * 0.075 * scale / 0.8
    gw = w + r * 1.9  # centre text + dot as one group
    x, y = (s - gw) / 2 - b[0], (s - h) / 2 - b[1] + r * 0.4
    d.text((x, y), text, font=f, fill=WHITE)
    cx, cy = x + b[0] + w + r * 0.9, y + b[1] - r * 0.2
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=RED)
    return im.resize((size, size), Image.LANCZOS)

for n in (192, 512): icon(n).save(f'{OUT}/icon-{n}.png')
for n in (192, 512): icon(n, maskable=True).save(f'{OUT}/icon-maskable-{n}.png')
icon(180, rounded=False).convert('RGB').save(f'{OUT}/apple-touch-icon.png')
print('ok')
