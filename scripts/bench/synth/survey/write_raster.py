"""A raw raster to a cell-registered Float32 GeoTIFF with nodata -9999.

write_raster.py job.json, job = {out, width, height, west, north, cell, epsg,
heights: Float32 file, rgb: packed 8-bit file or null}. With `rgb` the output has its three
colour bands, without it the heights; a cell the heights call nodata is nodata in both.
"""

import json
import sys

import numpy as np
from osgeo import gdal, osr

gdal.UseExceptions()
NODATA = -9999.0

job = json.load(open(sys.argv[1]))
width, height = job["width"], job["height"]
heights = np.memmap(job["heights"], dtype="<f4", mode="r", shape=(height, width))
rgb = np.memmap(job["rgb"], dtype=np.uint8, mode="r", shape=(height, width, 3)) if job["rgb"] else None
crs = osr.SpatialReference()
crs.ImportFromEPSG(job["epsg"])
out = gdal.GetDriverByName("GTiff").Create(
    job["out"],
    width,
    height,
    3 if rgb is not None else 1,
    gdal.GDT_Float32,
    ["TILED=YES", "COMPRESS=DEFLATE", "PREDICTOR=3", "BIGTIFF=IF_SAFER"],
)
out.SetGeoTransform((job["west"], job["cell"], 0, job["north"], 0, -job["cell"]))
out.SetProjection(crs.ExportToWkt())
out.SetMetadataItem("AREA_OR_POINT", "Area")
for i in range(out.RasterCount):
    band = out.GetRasterBand(i + 1)
    band.SetNoDataValue(NODATA)
    values = heights
    if rgb is not None:
        values = rgb[:, :, i].astype(np.float32)
        values[heights == NODATA] = NODATA
    band.WriteArray(values)
out = None
