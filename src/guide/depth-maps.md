---
id: depth-maps
title: Build Depth Maps
summary: Estimates a depth and surface normal for image pixels using neighbouring registered views.
category: Dense reconstruction
order: 50
---
Depth maps are the first stage of dense reconstruction: [PatchMatch](help:patchmatch)
estimates a depth for each pixel of each registered image from its neighbouring views.
Each photo is searched over the depths of the sparse points it sees. An aerial project
also searches nearer, so that trees and masts, which carry few sparse points, are found:
up to about 40 % of the flying height over level ground, a quarter on the top of a hill.
They are saved, because they are expensive and the orthophoto reuses them. A
[disabled](guide:getting-started) image gets no depth map.

The depth map shown over an image runs from red (near) to blue (far). Scattered dots in
another colour, common in trees, water and plain ground, are usually removed by the
cross-view check before fusion.

## Quality
<!-- param: quality  default: Automatic -->
**Automatic** takes **High** when its depth maps are estimated at 30 minutes or less, the
memory budget takes it with no coarser point cloud and the free storage holds it, else
**Medium**. It is shown with its reason before the start, and stays for later automatic runs
on the same photos and Region. A quality you pick yourself counts for that run. **Medium** works at a quarter of the native resolution, **High** at a half.
**Low** is a preview; **Ultra** costs the most. A photo too large for one pass (past the GPU's texture limit or its memory)
runs in tiles, which can change the map slightly; a notice says so. If the quality still doesn't fit the memory
budget, the run works at the largest size that does and says so in the log; on very
large photos, a higher limit in Settings ▸ Compute allows a larger size.

## Working resolution override
<!-- param: maxDim  default: auto -->
Fixes the long side, in pixels, that PatchMatch works at instead of Quality. Leave it
blank normally. It is never stepped down: a size past the GPU's limits or the memory
budget runs in tiles, and one that doesn't fit even so stops the run before it starts. A
Quality that doesn't fit is made smaller or computed in tiles. A notice says before the
start when the memory budget is the reason.

## Source views per image
<!-- param: maxSources  default: 10 -->
How many neighbouring cameras support each image. More views fill more of the surface
on close-range scenes with many viewpoints, at more cost; very oblique or distant
views add little.

## Sources aggregated (best-K)
<!-- param: bestK  default: auto -->
Each depth is scored on its K best-matching views. A small K tolerates occlusion; a
larger K is less noisy where all views see the surface. Blank picks about half the
views, 1–4.

## Keep valid depth maps
<!-- param: keepMaps  default: on -->
Keeps saved maps whose camera and neighbours haven't moved or changed their mask, and
whose settings (and tiles) are unchanged, and computes only the others: after [Add to the model](guide:sparse-reconstruction) with
fixed cameras, only the new images. Kept maps don't get the new images as neighbours;
turn it off for that. After a full rebuild, nothing can be kept.

## Method
<!-- param: method  default: Auto -->
**Full** adds better view selection, planar priors for plain surfaces between textured
edges, and a pass that favours depths agreeing with neighbouring maps: a more accurate,
more complete cloud for 2–3× the time on a GPU, more on the CPU. **Fast** is one pass.
**Auto** uses Full on the GPU and Fast on the CPU. It takes the CPU without a usable GPU,
and also where the GPU was measured to be slower than the CPU. The method is fixed when
the run starts. Before a run on the CPU, a message gives the reason and the estimated
time; before a Full run of more than 30 minutes on the GPU, it says how to choose Fast.

## Patch window radius
<!-- param: window  default: 3 -->
Half-size of the patch compared between images
([photometric consistency](help:photometric-consistency)); 3 compares 7×7 pixels.
Larger is steadier on weak texture but smooths detail and costs more; smaller keeps
edges but is noisier.

## Iterations (per level)
<!-- param: iterations  default: 5 -->
How many [PatchMatch](help:patchmatch) sweeps run at the finest level. More fill more of
weakly textured areas, at linear cost; lower it for a quick look.

## Speckle / median filter
<!-- param: speckleFilter  default: on -->
Removes flying pixels and single-pixel noise from each map against its local median.
Keep it on; turn it off only to inspect raw output.

## Speckle tolerance
<!-- param: filterRelTol  default: 10% -->
How far from the local median a depth may be before the speckle filter drops it. Raise
it if roof edges or façades come out frayed; lower it if spikes survive.

## Cross-view consistency
<!-- param: geomConsistency  default: on -->
Keep it on. Once all maps exist, each depth is checked against the overlapping maps and
removed when they don't confirm it ([geometric consistency](help:geometric-consistency)),
or when more of them see past it than confirm it (a floater). This removes most errors
on sky, foliage, water and silhouettes, in the saved maps themselves. Above Medium each part
of a photo is checked against photos that see that part, its edges as well as its middle, so
far fewer points stay in the air, but a thin thing that most photos see past, such as an
overhead cable, is kept less often.

## Agreement tolerance
<!-- param: maxGeomCost  default: 1.0 px -->
How far, in working pixels, a depth may land from itself after the round trip through
another view and still agree. Raise it to about 2 px when poses or calibration are
slightly off (scanned film) and the check removes most of every map.

## Consistent views
<!-- param: minConsistent  default: auto (1 object capture, 2 aerial / mapping) -->
How many other views must confirm a pixel. Blank follows the project type: 1 for an
object capture (fills more of walls and plain surfaces), 2 for aerial (removes glints
on water and stray points in the sky). Ground that only two photos see has its own setting, below. Raise it for a cleaner,
sparser result; 0 turns the check off, leaving only the Minimum NCC.

## Ground seen by two photos
<!-- param: twoPhotoDepths  default: where joined -->
Where only one other photo sees a point, its agreement is all there is. **Where joined** keeps
such ground next to ground that more photos confirm, so two photos cannot put a patch of their
own in the air; a depth map that two photos mostly cover keeps all of its ground, and what
rises above the sparse points only where it joins the rest. **Keep all** also keeps separate
surfaces, such as a high roof; **None** asks for Consistent views everywhere.

## Minimum parallax
<!-- param: minGeomAngleDeg  default: 3° -->
Only views that see a point at least this angle apart may confirm it, since a view
from nearly the same spot "agrees" with any depth, sky included. Lower it only for very
short baselines such as a slow video sweep.

## Minimum NCC
<!-- param: minNcc  default: 0.1 -->
Drops pixels whose best matches correlate below this
([photometric consistency](help:photometric-consistency)). Raising it also removes
weak-texture surfaces such as water and plain roofs, so raise it in small steps.

## Fill clipped surfaces
<!-- param: flatFill  default: on (off for an object capture) -->
A white roof clipped by the exposure has no depth. Where the depths around it lie on one
plane, it is filled with that plane and checked against the other photos; the cloud marks
such points synthetic. A region stays empty when it is darker, stands beside another surface,
is not flat or reaches the photo's border. Changing it on saved maps only makes or removes the
fill. Off for object captures, whose flat regions are often the backdrop.

## Compute and memory
With WebGPU (Settings ▸ Compute), the graphics card computes the maps; otherwise they
are computed on all CPU cores. The first run measures how fast this computer is, on a
photo or a part of one, and keeps the result in the browser. When the GPU is slow
(integrated graphics), the CPU is measured too and the run takes the faster; **Method ▸
Fast** then saves most of the time.
A time for matching is told before a run only where a whole photo could be measured, as on a
fast computer. Otherwise the run says that the time is not known, and for Full how to choose
Fast. Once several maps are made, the time left in the progress dialog and in the log comes
from them.
A map that doesn't fit the graphics memory is computed in tiles, and on the CPU only
where no tile fits. If the browser loses the graphics card, the run goes on with a new
connection and half the graphics memory, so the maps after that can be in tiles.
If the GPU fails for good during a run (two maps in a row, or results that disagree with
the CPU's), the run goes on with the same method on the CPU and says why and how long it
will take. **Cancel** keeps the completed maps and offers at once to continue, which can
use the GPU again.
A second loss within two minutes also moves the run to the CPU at once. There the run asks
the browser for the graphics card again after each map, and goes back to it when the
browser gives one, with half the graphics memory once more; browsers can refuse it for a
few minutes. A message says so each time. One more loss keeps the run on the CPU to its
end.
Each map is saved as soon as it is done, so the image count doesn't multiply memory.
If the browser runs out of memory, lower the quality first.

## Limit the area
With a **Region** set (**Tools ▸ Model ▾ ▸ Region**, see
[Image Quality, Region and Orientation](guide:model-tools)), photos that cannot see it get
no depth map, the depth search does not go past the far side of the region, and fusion
drops what lies outside.
Where the photos see much more ground than the flight outline holds, and aim almost only
into it, the dialog offers that outline as the region (not in object-capture projects). You can
run without answering.

## For experts
<!-- methods: 7-dense-multi-view-stereo -->
Multi-view PatchMatch stereo with slanted planes: red–black checkerboard propagation,
random refinement decaying coarse to fine, and bilaterally weighted ZNCC through the
plane-induced homography, aggregated over the best K sources. Full adds ACMH view
selection, ACMP planar priors from Delaunay-triangulated support points and a
geometric-consistency pass. A cross-view filter then keeps pixels whose forward–backward
reprojection agrees in enough views.
