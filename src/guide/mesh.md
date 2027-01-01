---
id: mesh
title: Build Mesh
summary: Reconstructs a continuous screened-Poisson surface from a dense cloud and its normals, then trims it to the surface the points support.
category: Products and export
order: 100
---
Meshing turns a dense cloud into connected triangles with screened Poisson. On its own,
Poisson closes the surface past the data and wraps noise in small shells, so Build Mesh
also trims to what the points support, closes small holes and drops floating pieces,
then textures the mesh from the photos.

## Before you run
The source must be a dense cloud with normals. **Source** takes the cloud selected in
the 3D view, else your latest edited copy, else the fused cloud: clean the cloud first
(crop, filter, select) and mesh the clean copy. Far outliers are left out
automatically.

## Quality and octree depth
<!-- param: depth default: 0 (Auto) -->
The octree depth of the Poisson solve sets detail, time and memory; each level is about
four times the triangles. **Auto** (0) solves the surface at the detail of the cloud (the
**Leaf size** below, up to about 4 M triangles) and then simplifies it to the
**Triangle limit**, keeping detail where the surface bends and leaving open
borders where they are. A small mesh made this way follows the points far more closely
than a surface solved coarse, and takes longer: the solve is the long part, several minutes
for a flight of a hundred photos. The quality cards set the size of the mesh: Coarse
(350 k triangles) to view and share, Balanced (1 M) for most work, Fine (4 M) for close
inspection. A depth set by hand is the mesh as solved, not simplified; it is lowered only
when the cloud is too sparse for it.

A solve may use all that the memory budget has free. One that doesn't fit is made in tiles,
else at a coarser octree, with a notice before it starts: Auto makes the leaves only as much
larger as the memory asks, a depth set by hand goes down to the highest level that fits. When
neither helps, the mesh does not start. With a small memory budget the tiles are solved one
after another, which takes longer; where that would be more than 16 solves in a row, Auto
takes larger leaves too. The mesh has the same size then and is less accurate.

The surface is closed where the cameras saw nothing: walls under a straight-down flight and
the space under overhangs are bridged, not measured. Add oblique photos where those
matter.

## Leaf size
<!-- param: leafSpacings default: 2 -->
How fine Auto solves: the octree leaf it aims for, in point spacings of the dense cloud.
Smaller follows the points more closely and keeps more of their noise, at more time and
memory; larger smooths and is faster. All cards use 2.

## Triangle limit
<!-- param: maxTriangles default: 1,000,000 -->
The size of the mesh: Auto simplifies the solved surface to at most this many triangles.
Coarse keeps 350 k, Balanced 1 M, Fine 4 M. A smaller mesh is lighter to view, texture and
export. Past about 4 M the viewer may run out of memory.

## Screening weight
<!-- param: screening default: 4 -->
Higher pulls the surface tighter to the points; lower favours smoothness. Too much
reproduces noise, too little rounds edges.

## Tiles
<!-- param: tiles default: Auto -->
A scene too large to solve at once, or for the free memory, is solved in overlapping
tiles and welded at the seams, without cracks in continuous surface. Where a hole
crosses a seam, short open edges can remain; small openings along the seams are closed, and
the log counts them. With **Fill small holes** off only the slits the seams leave are. **Off** always solves
in one piece, with larger octree leaves where the memory asks for it.

## Surface trimming
<!-- param: trim default: Gentle -->
**Gentle** removes surface no points support: the hull Poisson extrapolates and shells
around stray specks. **Strong** also removes thinly observed surface, which can open
holes. **Off** keeps the closed surface, for a watertight solid with invented geometry
where nothing was seen. How far such a surface goes shows only after it is solved, so it is
planned by the most it can take: in tiles, or with larger octree leaves (a depth set by hand
is lowered), and a notice says so before the start.

In an aerial project, with **Gentle** trimming and **Octree depth** on Auto, ground that only
a few photos see, as at the edges of a flight, is kept too: surface that faces up, close to points that face the
same way, inside the outline of the points seen from above.

## Distance trim
<!-- param: distanceTrim default: 0 -->
Optionally cuts triangles farther than this many point spacings from any point. Use it
only for smooth extrapolated sheets that Gentle keeps.

## Fill small holes
<!-- param: fillHoles default: On -->
Closes small holes that trimming opened inside solid surface. The open edges of a scan
are never closed.

## Remove floating pieces
<!-- param: removeFloaters default: On -->
Drops disconnected pieces supported by few points: fusion noise and clutter. If a real
separate object disappears, lower **Floating piece size** or turn this off; clutter
that stays is well supported, so remove it from the cloud.

## Floating piece size
<!-- param: minPiecePct default: 1 % -->
A piece is dropped when fewer points lie on it than this share of the best-supported
piece. With **Octree depth** on Auto it is a smaller share in a large scene, so that a tree
standing alone stays, and the step says which. Raise it for larger clutter; lower it when a thin real object disappears.

## Transfer colour from the dense cloud
<!-- param: colorize default: on -->
Colours each vertex from the nearest dense point: fine for viewing, blurred where
vertices are sparse. A textured mesh keeps them too, for viewers that ignore the
texture and for faces no photo sees. Turn it off for geometry-only uses such as STL.

## Texture from the photos
<!-- param: texture default: On -->
Bakes a photo texture onto the new mesh, so it shows the photos' detail rather than
blurred vertex colours: the same run as [Texture Mesh](guide:texture-mesh), on the
mesh this run makes. It takes longer than the mesh itself. Turn it off for a quick look
at the shape, or to decimate first and texture with **Tools ▸ Mesh ▸ Texture**. Needs
registered photos.

## Texture resolution
<!-- param: textureQuality default: Full -->
The finest texture as a share of the photo pixels: **Full** (native, up to 16 atlas
pages, 8 with a memory budget of 5 GB or less), **Medium** (half, up to 4) or **Draft** (a quarter, up to 2). Lower is faster
and lighter to export; Texture Mesh has the finer settings.

## Replace the main mesh
<!-- param: replaceMain default: Off -->
Off, the new mesh is added beside the others ("Mesh 2") and becomes the
[main mesh](help:main-product). On, it takes the main mesh's place and name; edited and
imported meshes are never replaced. Products built on the old mesh are kept and marked
outdated.

## Export choice
**Export ▸ Mesh** offers every mesh in its **Source**. GLB and OBJ keep the texture;
PLY and GLB keep the vertex colours (OBJ vertex colour works only where the
application supports it); STL is geometry only. Check the target application's axes
and units.

A georeferenced mesh keeps its map coordinates exactly: PLY writes them in double
precision, GLB stores a rounded offset as its node translation, and STL, which has no
place for one, is written relative to an offset that the log and the file header name
("shift x y z"). Add it back to place an STL in the map.

## Cleaning, simplifying and measuring
**Tools ▸ Mesh ▾** works on any mesh, built or imported, and adds a new mesh each time.
Clean, Smooth and Decimate are also [Workflow Builder](guide:workflow-builder) blocks.
- **Clean mesh…** welds duplicate vertices (needed for STL imports), removes small
  pieces and long bridging triangles, fills holes up to a size and drops unused
  vertices. **Close all holes** makes it watertight for printing or volume; not for
  terrain, whose outer rim would be closed too ([Clean Mesh](guide:clean-mesh)).
- **Smooth…** removes small noise without shrinking ([Smooth Mesh](guide:smooth-mesh)).
- **Decimate…** reduces the triangle count, keeping detail where the surface bends and
  preserving boundaries ([Decimate Mesh](guide:decimate-mesh)).
- **Crop…** keeps triangles inside a box ([Crop](guide:crop-cloud)).
- **Sample to points…** turns the surface into a dense cloud, for the point-cloud tools
  and DEMs ([Sample Mesh to Points](guide:sample-mesh)).
- **Texture…** paints the mesh with the photos ([Texture Mesh](guide:texture-mesh)).
- **Mesh area & volume…** (in **Tools ▸ Measure ▾**) reports the area and, for a closed
  mesh, the volume; an open mesh reports its open edges instead.

## For experts
<!-- methods: 85-mesh-screened-poisson-surface-reconstruction -->
Screened Poisson surface reconstruction (Kazhdan & Hoppe) on an octree, solved by a
cascadic multigrid with conjugate gradients and extracted by marching cubes, using the
oriented PatchMatch normals. The iso-level is the support-weighted mean at the samples;
low-support triangles are trimmed, as PoissonRecon's trimming step does, small closed
holes are refilled and floating pieces are dropped by their support.
