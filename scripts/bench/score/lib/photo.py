"""Photo bytes for the Node scorers: decode a photo to raw RGB, turned as its EXIF
orientation says (as the app reads it), or encode raw RGB to a file.

    python3 -I photo.py decode <photo>              -> "<width> <height>\\n" + RGB bytes
    python3 -I photo.py encode <file> <width> <height>   RGB bytes on stdin
"""
import sys

from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = None

if sys.argv[1] == "decode":
    with Image.open(sys.argv[2]) as im:
        rgb = ImageOps.exif_transpose(im).convert("RGB")
        sys.stdout.buffer.write(f"{rgb.width} {rgb.height}\n".encode())
        sys.stdout.buffer.write(rgb.tobytes())
else:
    size = (int(sys.argv[3]), int(sys.argv[4]))
    Image.frombytes("RGB", size, sys.stdin.buffer.read()).save(sys.argv[2])
