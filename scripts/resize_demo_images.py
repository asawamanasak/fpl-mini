#!/usr/bin/env python3
"""Make the smaller landing-page copies of images/screens/demo-*.webp. Run it after replacing a demo image."""

import glob
import os
import re

from PIL import Image

WIDTHS = (960, 1600)
SCREENS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "images", "screens")

for path in sorted(glob.glob(os.path.join(SCREENS, "demo-*.webp"))):
    if re.search(r"-\d+\.webp$", path):
        continue
    with Image.open(path) as image:
        for width in WIDTHS:
            small = image.resize((width, round(image.height * width / image.width)), Image.LANCZOS)
            target = path.replace(".webp", f"-{width}.webp")
            small.save(target, "WEBP", quality=80, method=6)
            print(os.path.basename(target), os.path.getsize(target) // 1024, "KB")
