"""Encodes packed RGB bytes from stdin as a JPEG: width height quality chroma out."""

import sys

from PIL import Image

width, height, quality = (int(a) for a in sys.argv[1:4])
chroma, out = sys.argv[4], sys.argv[5]
data = sys.stdin.buffer.read()
if len(data) != width * height * 3:
    sys.exit(f"{len(data)} bytes for {width}x{height}")
Image.frombytes("RGB", (width, height), data).save(out, "JPEG", quality=quality, subsampling=chroma)
