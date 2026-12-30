"""An image file as raw RGB on stdout: width and height (little-endian uint32), then the bytes.

decode_image.py <image>
"""

import struct
import sys

from PIL import Image

Image.MAX_IMAGE_PIXELS = None
with Image.open(sys.argv[1]) as image:
    rgb = image.convert("RGB")
    sys.stdout.buffer.write(struct.pack("<II", *rgb.size))
    sys.stdout.buffer.write(rgb.tobytes())
