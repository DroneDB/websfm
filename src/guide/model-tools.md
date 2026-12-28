---
id: model-tools
title: Image Quality, Region and Orientation
summary: Find blurry images before matching, limit the dense stages to the area you care about, and set which way is up for a project without coordinates.
category: Reconstruction pipeline
order: 45
---
These tools live in the **Tools** tab under **Images ▾** and **Model ▾**. Region and
Orient model are interactive: the ribbon opens the tool, and you work in a small
floating toolbox over the 3D view. Esc or the toolbox's × leaves it.

## Image quality
**Tools ▸ Images ▾ ▸ Image quality** scores every image's sharpness and exposure.
Motion blur from a moving drone is a common, silent cause of thin or failed
reconstructions, and it is hard to spot in thumbnails.

**Score all images** rates each image's sharpness relative to the set's median (only
the ranking within one set means anything), leaving masked areas out, and the
transparent background of a photo whose background was removed. Images below
**Blurry below**, or with over a quarter of their pixels black or blown out, are
flagged. So are near-duplicates: photos taken one after another with nearly the same
view, as a hovering drone or a burst takes them, which add no baseline and only cost
matching time; of each run the sharpest stays unflagged. **Group flagged** groups them
for review; **Remove flagged** removes them (after asking).
Check a flagged image before removing it: shallow depth of field can trigger it. In a
[workflow](guide:workflow-builder), the **Image Quality** block (`run imagequality`)
scores the images that have no score yet and groups the flagged ones; it removes none.

## Blurry below
<!-- param: minRelative  default: 0.5 -->
The [sharpness](help:image-sharpness), as a share of the set's median, under which an
image is flagged. Raise it (0.6–0.7) to catch a few soft frames among sharp ones; lower
it (0.3) when scenes vary a lot, such as water and land, since open water scores low
without blur.

## Region
**Tools ▸ Model ▾ ▸ Region** sets the area of interest: a box, or an outline seen from
above between a lowest and a highest height. It bounds the dense stages:

- **Depth maps** are made only for the photos that can see the region. The others get
  none, but the photos beside them are still matched against them. Where the far
  background lies behind the region, the depth search stops at its far side.
- **Fusion** never keeps a point outside the region.
- **Mesh** and **DEM** only use the points inside the region.

A box: **Fit to sparse** or **Fit to dense** fits it (ignoring stray points), or type the
bounds, or drag the face handles in the 3D view. An outline:

- **From the flight** takes the outline of the camera positions, widened by half a photo
  on the ground, which is about what the outer photos see straight below them. The
  console does the same with `region outline`.
- **From a shape** takes an area measured in the 3D view (**Tools ▸ Measure ▸ Measure in
  3D**, then **Area**), or, in a georeferenced project, a polygon of a map layer (an
  imported GeoJSON, KML, Shapefile or GeoPackage file).

Drag a corner of the outline in the 3D view, drag the middle of an edge to add a corner,
or the centre to move it all. The two heights are fitted to the tie points inside the
outline, with room above and below; widen them where something tall is missing.

Then **Apply**. The region shapes the next run; nothing already computed is cut.
**Remove region** goes back to unbounded runs. A region belongs to its sparse model and
is ignored after a new reconstruction until applied again. Depth maps made with a region
do not cover what was left out: after you remove or enlarge it, build them again before
the dense cloud and the orthophoto, which say in the log how many photos lack a map.

Where the photos see much more ground than the flight outline holds, and aim almost only
into it, **Build Depth Maps** offers the outline as the region, and the log says the same when
the maps start in a workflow. The run goes on either way. Object-capture projects get no
such offer. A shape with holes gives an outline without them: the region covers what lies
in them too, and the log says so.

## Orient model
A project without a georeference has no natural "up". WebSfM then guesses it from the
camera viewing directions, which is right for a nadir aerial block and wrong for a
turntable object or a façade. **Tools ▸ Model ▾ ▸ Orient model** sets it yourself:

- **Up**: **Pick 3 ground points**, then click three points on a floor, table or
  ground plane in the 3D view (green markers). Up is that plane's normal, on the side
  the cameras are on. **From cameras** returns to the automatic estimate.
- **Origin**: **Pick origin** and click a point (white marker), or **Model centre**.
- **X heading**: turns X and Y about up, counter-clockwise in degrees.

**Apply** stores it. The 3D view, DEM and orthophoto grids and exports (with *Apply
orientation*) then use this frame; the coordinates themselves are never rewritten. It
combines with [scale bars](guide:georeferencing); a georeference outranks it. Like a
region, it belongs to its sparse model.
