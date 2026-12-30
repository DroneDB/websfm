"""Checkpoint inputs for the EuroSDR RPAS benchmark (Wards Hill Quarry, Newcastle University;
Zenodo 10.5281/zenodo.10059050, CC BY 4.0): image marks for its 59 surveyed points and the
RTK camera table, so WebSfM and Metashape are scored on the same checkpoints
(docs/BENCHMARKS.md). The set ships coordinates only, no marks.

    python eurosdr_marks.py --images <folder of the block's JPGs, sub-folders too> \
        --points <GCPsandCPs_coords.xlsx, or a points file> --out <dir> \
        [--run <WebSfM bench result> | --aligned <aligned .psx>]

1. Points: the set's spreadsheet, whose names sit one row above their coordinates (the
   name beside a row belongs to the row below it; the colour of the discs shows it), or a
   file of "label lat lon h" lines. Latitude, longitude and ellipsoidal height in ETRS89.
   G* are the set's GCPs, the rest its checkpoints; here all are scored as checkpoints
   (the solve uses RTK camera positions only). Written to <out>/points.txt.
2. Cameras, only to know where to look for each target, never to place a mark: with --run,
   those of a WebSfM run of these photos that is georeferenced and exported its cameras
   (bench key exportCameras; eurosdr_views.mjs reads it, so Node is needed). Else those of
   Metashape: --aligned, or the block aligned once with the EXIF RTK positions
   (<out>/aligned.psx).
3. Marks: the targets are discs about 20 px across at 55 m (yellow on the GCPs, white on the
   checkpoints) with a dark centre dot. Each point is projected into every photo; in a
   window around it the disc is the brightest round blob, and the mark is the darkness-
   weighted centroid of the dot inside it (the disc's own centroid when no dot shows),
   pixel-edge convention (pixel i covers [i, i+1), Metashape's and the bench's). Marks are
   triangulated with the same cameras and the worst dropped until every one is within 2 px
   of its point; a point with fewer than 3 marks is left out. A point whose target is not a
   disc gets no marks.
4. Camera table: EXIF GPS (ellipsoidal heights, RTK fixed: XMP drone-dji:RtkFlag 50) with
   the per-photo accuracy from XMP RtkStdLat / RtkStdLon / RtkStdHgt, as a reference.mjs
   camera table (sigmaColumns [4, 5, 6]).

Writes <out>/points.txt, <out>/marks.json, <out>/cameras_exif_rtk.txt, <out>/marks-sheet.png
(a crop of every point in up to four photos, the mark drawn: check by eye),
<out>/marks-sample.png (12 marks chosen at random) and, with Metashape, <out>/marks.psx (+
.files: the bench's `reference.metashape`, metashape_checkpoints.py --marks). Needs numpy,
scipy, PIL, exiftool and, without --run, Metashape (QT_QPA_PLATFORM=offscreen).
"""

import argparse
import json
import math
import os
import random
import re
import subprocess
import sys
import zipfile
from multiprocessing import Pool
from pathlib import Path
from xml.etree import ElementTree

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

R = 40  # search half-size around the projected point, px
MAXRES = 2.0  # px: a mark further from its triangulated point is dropped
MINMARKS = 3


def read_sheet(path):
    """The points of the set's spreadsheet: {row number: {column: text}} of its first sheet."""
    ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    with zipfile.ZipFile(path) as z:
        strings = ElementTree.fromstring(z.read("xl/sharedStrings.xml")).iter(ns + "si")
        shared = ["".join(t.text or "" for t in si.iter(ns + "t")) for si in strings]
        rows = {}
        for c in ElementTree.fromstring(z.read("xl/worksheets/sheet1.xml")).iter(ns + "c"):
            v = c.find(ns + "v")
            if v is None:
                continue
            col, row = re.match(r"([A-Z]+)(\d+)", c.get("r")).groups()
            rows.setdefault(int(row), {})[col] = shared[int(v.text)] if c.get("t") == "s" else v.text
    return rows


def read_points(path):
    if path.lower().endswith(".xlsx"):
        rows = read_sheet(path)
        if [rows[2].get(c) for c in "EFG"] != ["lat_ave", "lon_ave", "h_ave"]:
            sys.exit(f"{path}: columns E to G of row 2 are not lat_ave, lon_ave, h_ave")
        # The name of a row's coordinates is beside the row above.
        return [
            (rows[r - 1]["A"], float(rows[r]["E"]), float(rows[r]["F"]), float(rows[r]["G"]))
            for r in sorted(rows)
            if r >= 3 and "E" in rows[r]
        ]
    out = []
    for line in Path(path).read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        label, lat, lon, h = line.split()
        out.append((label, float(lat), float(lon), float(h)))
    return out


def align(images, out):
    import Metashape

    doc = Metashape.Document()
    doc.save(str(out / "aligned.psx"))
    c = doc.addChunk()
    c.addPhotos(images)
    c.crs = Metashape.CoordinateSystem("EPSG::4326")
    c.camera_location_accuracy = Metashape.Vector([0.03, 0.03, 0.05])
    c.matchPhotos(downscale=1, generic_preselection=True, reference_preselection=True,
                  keypoint_limit=40000, tiepoint_limit=4000)
    c.alignCameras()
    c.optimizeCameras()
    doc.save()
    n = sum(1 for x in c.cameras if x.transform)
    print(f"aligned {n}/{len(c.cameras)} photos", flush=True)
    return str(out / "aligned.psx")


class MetashapeCameras:
    """The cameras of an aligned Metashape project of the photos."""

    def __init__(self, psx):
        import Metashape

        self.ms = Metashape
        self.doc = Metashape.Document()
        self.doc.open(psx, read_only=True)
        self.chunk = self.doc.chunk
        self.cameras = {cam.label: cam for cam in self.chunk.cameras if cam.transform}
        self.marker = self.chunk.addMarker()  # triangulates the marks asked about

    def views(self, lat, lon, h):
        c = self.chunk
        v = c.transform.matrix.inv().mulp(c.crs.unproject(self.ms.Vector([lon, lat, h])))
        out = {}
        for label, cam in self.cameras.items():
            if cam.transform.inv().mulp(v).z <= 0:
                continue
            p = cam.project(v)
            if p is not None and R + 2 < p.x < cam.sensor.width - R - 2 and R + 2 < p.y < cam.sensor.height - R - 2:
                out[label] = (p.x, p.y)
        return out

    def residuals(self, marks):
        m = self.marker
        for cam in list(m.projections.keys()):
            m.projections[cam] = None
        for label, (x, y) in marks.items():
            m.projections[self.cameras[label]] = self.ms.Marker.Projection(self.ms.Vector([x, y]), True)
        res = {}
        if m.position is not None:
            for label, (x, y) in marks.items():
                q = self.cameras[label].project(m.position)
                res[label] = math.hypot(q.x - x, q.y - y)
        return res


class RunCameras:
    """The cameras of a WebSfM run, asked of eurosdr_views.mjs."""

    def __init__(self, run, labels):
        # The scorers know a photo by its name in lower case.
        self.labels = {label.lower(): label for label in labels}
        script = Path(__file__).with_name("eurosdr_views.mjs")
        self.node = subprocess.Popen(
            ["node", str(script), "--run", run], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
        )

    def ask(self, request):
        self.node.stdin.write(json.dumps(request) + "\n")
        self.node.stdin.flush()
        line = self.node.stdout.readline()
        if not line:
            sys.exit("eurosdr_views.mjs ended: its error is above")
        return {self.labels[k]: v for k, v in json.loads(line).items()}

    def views(self, lat, lon, h):
        return self.ask({"point": [lat, lon, h], "margin": R + 2})

    def residuals(self, marks):
        return self.ask({"marks": {k.lower(): v for k, v in marks.items()}})


def find_mark(image, x, y):
    """The disc's centre dot near (x, y): (x, y, contrast, kind) in image px, or None."""
    x0, y0 = int(x) - R, int(y) - R
    rgb = np.asarray(image.crop((x0, y0, x0 + 2 * R, y0 + 2 * R)), dtype=float)
    lum = rgb @ [0.299, 0.587, 0.114]
    sm = ndimage.gaussian_filter(lum, 1.0)
    resp = sm - ndimage.median_filter(sm, size=31)
    peak = resp.max()
    if peak < 30:
        return None
    lab, n = ndimage.label(resp > 0.5 * peak)
    best = None
    for i in range(1, n + 1):
        blob = lab == i
        disc = ndimage.binary_fill_holes(ndimage.binary_closing(blob, iterations=2)) | blob
        area = disc.sum()
        if not (60 <= area <= 1500):
            continue
        ys, xs = np.nonzero(disc)
        r = math.sqrt(area / math.pi)
        # Round: the blob fills most of its bounding circle, and is not a line or a sign.
        fill = area / (math.pi * (max(np.ptp(xs), np.ptp(ys)) / 2 + 0.5) ** 2)
        if fill < 0.6:
            continue
        score = resp[blob].mean()
        if best is None or score > best[0]:
            best = (score, blob, disc, r)
    if best is None:
        return None
    score, blob, disc, r = best
    hole = disc & ~blob
    gy, gx = np.mgrid[0 : 2 * R, 0 : 2 * R]
    cx, cy = gx[disc].mean(), gy[disc].mean()
    kind = "disc"
    if hole.sum() >= 3:
        w = np.where(hole, np.clip(sm[blob].mean() - sm, 0, None), 0)
        if w.sum() > 0:
            hx, hy = (w * gx).sum() / w.sum(), (w * gy).sum() / w.sum()
            if math.hypot(hx - cx, hy - cy) < 0.5 * r:
                cx, cy, kind = hx, hy, "dot"
    return (x0 + cx + 0.5, y0 + cy + 0.5, float(score), kind)


def find_marks(job):
    """The marks of one photo: (label, path, {point: (x, y)}) → (label, {point: mark})."""
    label, path, wanted = job
    with Image.open(path) as image:
        image.load()
        found = {point: find_mark(image, x, y) for point, (x, y) in wanted.items()}
    return label, {point: b for point, b in found.items() if b}


def drop_outliers(cameras, found):
    """{photo: mark} without the worst marks until each is within MAXRES of their point."""
    kept = {lab: (b[0], b[1]) for lab, b in found.items()}
    while True:
        res = cameras.residuals(kept)
        worst = max(res, key=res.get, default=None)
        if worst is None or res[worst] <= MAXRES:
            break
        del kept[worst]
    if len(res) < MINMARKS:
        return {}
    return {lab: [b[0], b[1], round(res[lab], 2), b[3]] for lab, b in found.items() if lab in res}


def crop(path, x, y, size, scale):
    """The picture around a mark, enlarged, with a cross on the mark."""
    x0, y0 = int(x) - size // 2, int(y) - size // 2
    im = Image.open(path).crop((x0, y0, x0 + size, y0 + size)).resize((size * scale, size * scale), Image.NEAREST)
    d = ImageDraw.Draw(im)
    px, py = (x - x0) * scale, (y - y0) * scale
    for a, b in ((-4, -1), (1, 4)):
        d.line((px + a * scale, py, px + b * scale, py), fill=(255, 0, 255))
        d.line((px, py + a * scale, px, py + b * scale), fill=(255, 0, 255))
    return im


def sample_sheet(images_by_label, marks, path, count=12, columns=4):
    every = sorted((point, lab) for point, ms in marks.items() for lab in ms)
    chosen = random.Random(0).sample(every, min(count, len(every)))
    out = Image.new("RGB", (columns * 364, -(-len(chosen) // columns) * 380), "white")
    d = ImageDraw.Draw(out)
    for i, (point, lab) in enumerate(chosen):
        x, y, res, kind = marks[point][lab]
        left, top = (i % columns) * 364, (i // columns) * 380
        out.paste(crop(images_by_label[lab], x, y, 60, 6), (left, top + 16))
        d.text((left + 4, top + 2), f"{point}  {lab}  {res:.2f} px  {kind}", fill="black")
    out.save(path)


def sheet(images_by_label, points, marks, path):
    tiles = []
    for label, *_ in points:
        ms = sorted(marks.get(label, {}).items(), key=lambda kv: kv[1][2])[:4]
        row = []
        for cam, (x, y, res, kind) in ms:
            row.append(crop(images_by_label[cam], x, y, 60, 2))
        tiles.append((label, row))
    W, H = 80 + 4 * 124, 124 * len(tiles)
    out = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(out)
    for i, (label, row) in enumerate(tiles):
        d.text((4, i * 124 + 54), f"{label} ({len(marks.get(label, {}))})", fill="black")
        for j, im in enumerate(row):
            out.paste(im, (80 + j * 124, i * 124))
    out.save(path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--images", required=True)
    ap.add_argument("--points", required=True)
    source = ap.add_mutually_exclusive_group()
    source.add_argument("--run", help="a WebSfM bench result of these photos with exported cameras")
    source.add_argument("--aligned", help="an aligned Metashape project of these photos (else one is made)")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    images = sorted(str(p) for p in Path(a.images).rglob("*") if p.suffix.lower() == ".jpg")
    by_label = {Path(p).stem: p for p in images}
    if len(by_label) != len(images):
        sys.exit("two photos have one name")
    points = read_points(a.points)
    (out / "points.txt").write_text(
        "# label lat lon h: ETRS89, ellipsoidal height (GRS80)\n"
        + "".join(f"{label} {lat:.9f} {lon:.9f} {h:.4f}\n" for label, lat, lon, h in points)
    )
    cameras = RunCameras(a.run, by_label) if a.run else MetashapeCameras(a.aligned or align(images, out))

    wanted = {}  # photo → {point: where to look}
    seen = {}
    for label, lat, lon, h in points:
        views = cameras.views(lat, lon, h)
        seen[label] = len(views)
        for lab, at in views.items():
            wanted.setdefault(lab, {})[label] = at
    jobs = [(lab, by_label[lab], wanted[lab]) for lab in sorted(wanted)]
    found = {label: {} for label, *_ in points}
    with Pool(len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else None) as pool:
        for lab, marked in pool.imap(find_marks, jobs):
            for label, b in marked.items():
                found[label][lab] = b

    marks = {}
    for label, *_ in points:
        kept = marks[label] = drop_outliers(cameras, found[label])
        med = np.median([v[2] for v in kept.values()]) if kept else float("nan")
        dots = sum(v[3] == "dot" for v in kept.values())
        print(
            f"{label}: {len(kept)} marks ({dots} on the dot) of {len(found[label])} found "
            f"in {seen[label]} photos, median residual {med:.2f} px",
            flush=True,
        )
    json.dump(marks, open(out / "marks.json", "w"), indent=1)
    res = [v[2] for ms in marks.values() for v in ms.values()]
    print(
        f"marks: {len(res)} of {sum(len(f) for f in found.values())} found, on "
        f"{len({lab for ms in marks.values() for lab in ms})} photos, {sum(bool(ms) for ms in marks.values())} "
        f"of {len(points)} points; residual median {np.median(res):.2f}, p95 {np.percentile(res, 95):.2f} px"
    )
    sheet(by_label, points, marks, out / "marks-sheet.png")
    sample_sheet(by_label, marks, out / "marks-sample.png")

    if not a.run:
        import Metashape

        mdoc = Metashape.Document()
        mdoc.save(str(out / "marks.psx"))
        mc = mdoc.addChunk()
        mc.addPhotos(images)
        mc.crs = mc.marker_crs = Metashape.CoordinateSystem("EPSG::4326")
        cams = {x.label: x for x in mc.cameras}
        for label, lat, lon, h in points:
            if not marks[label]:
                continue
            m = mc.addMarker()
            m.label = label
            m.reference.location = Metashape.Vector([lon, lat, h])
            m.reference.accuracy = Metashape.Vector([0.01, 0.01, 0.01])
            for lab, (x, y, _, _) in marks[label].items():
                m.projections[cams[lab]] = Metashape.Marker.Projection(Metashape.Vector([x, y]), True)
        mdoc.save()

    tags = ["-FileName", "-GPSLatitude", "-GPSLongitude", "-GPSAltitude"]
    tags += ["-XMP-drone-dji:RtkStdLat", "-XMP-drone-dji:RtkStdLon", "-XMP-drone-dji:RtkStdHgt", "-XMP-drone-dji:RtkFlag"]
    rows = subprocess.run(["exiftool", "-n", "-T", "-r", *tags, a.images], capture_output=True, text=True, check=True).stdout
    rows = sorted(r.split("\t") for r in rows.splitlines() if r.lower().split("\t")[0].endswith(".jpg"))
    notfixed = [r[0] for r in rows if r[7].strip() != "50"]
    print(f"cameras: {len(rows)} photos, {len(rows) - len(notfixed)} RTK fixed" + (f"; not fixed: {notfixed}" if notfixed else ""))
    (out / "cameras_exif_rtk.txt").write_text(
        "# file lat lon h(ellipsoidal) sn se su: EXIF GPS + XMP drone-dji:RtkStdLat/Lon/Hgt (P4 RTK, RtkFlag 50)\n"
        + "".join("\t".join(r[:7]) + "\n" for r in rows)
    )


if __name__ == "__main__":
    main()
