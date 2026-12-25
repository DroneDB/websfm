# WebSfM for DroneDB

This repository is DroneDB's fork of [WebSfM](https://github.com/fdahle/websfm) by Felix
Dahle, under the [MIT License](LICENSE). DroneDB Registry serves a build of it below
`/websfm/`, on the same origin as its web client (the Hub), so that a user can process the
photos of a dataset in their own browser. The work is on the branch `dronedb`, which
starts at upstream v1.2.0.

[README.md](README.md) is upstream's and describes websfm.app.

## Difference from upstream

Changes that both builds have:

- ground control lists of ODM (`gcp_list.txt`) are read, with check points and photo marks;
- a GCP mark whose photo name fits several photos waits for the user;
- an adjustment after an edit keeps the tie point weight and the camera rig of its run;
- large clouds are classified in tiles on the worker pool;
- the 64-bit mesh solver runs after a capacity overflow, and a lower quality is offered
  where no solver can take the mesh;
- a DEM waits for the index of its point cloud.

Changes of the DroneDB build only (`VITE_HUB_BUILD=1`):

- **Added:** a project starts from a selection in the Hub, with the session of the Hub.
  It can be saved to and opened from its dataset, and its products can be published there.
  It starts with the limits of the computer.
- **Removed:** the assistant, everything that needs model weights (the build has none), the
  example projects, the place search, the satellite and Copernicus catalogues, the IIIF
  server lookup, the list of GitHub issues, tile servers that the user types, What's New,
  the list of versions, the update check and the service worker. The server's Content
  Security Policy stops requests to other services, so no button for them may stay.

The folders are in [ARCHITECTURE.md](ARCHITECTURE.md#the-dronedb-build). Keep the changes
small, so that taking a new upstream version stays easy.

`version` in `package.json` stays the upstream version. It is written into project files,
so upstream opens ours. Photos that a file leaves in a dataset are not in it
([project-format.md](docs/project-format.md#the-document-of-a-file-in-a-dataset)).

## Build and pack

```bash
npm ci
npm run check        # format, types, lint, unit tests
npm run pack:hub
npx playwright test tests/browser/dronedb- --project=chromium
```

`npm run pack:hub` builds for `/websfm/`, checks `dist/`
([check-release.mjs](scripts/check-release.mjs)) and writes
`release-hub/websfm-hub-<version>-dronedb.<n>.tgz`. It holds `dist/`, `LICENSE` and
`licenses/`. It prints the size and the sha512 of the file. No Rust toolchain is needed:
the WebAssembly files are committed.

After a change in `crates/`, build that module again with the versions upstream uses: Rust 1.99.0
and wasm-pack 0.15.0 give upstream's `src/wasm/matching/` byte for byte (checked 2026-12-25, with
the `rust:1.99.0-slim` container). Then run `node scripts/wasm-stamp.mjs --write`.

The upstream build (`npm run build`) must keep working. Do not run `npm run release` in
this fork: it raises the upstream version and tags it. Changes of the fork stay under
`[Unreleased]` in [CHANGELOG.md](CHANGELOG.md).

## Release

1. Do the [release checklist](#release-checklist).
2. Run `npm run pack:hub` on the commit to release. Keep the file.
3. In the Hub, pin the address of the release asset in `package.json`, and the sha512 of
   that file in the lockfile. Until the release is published, `npm ci` there works only
   after `npm cache add <file>`.
4. Publish a GitHub release in `DroneDB/websfm` with the tag `v<version>-dronedb.<n>` and
   the same file as its asset.
5. Release Registry with the Hub.

The tag starts upstream's `Verify` workflow. Its deploy job stops where it compares the tag
with the version in `package.json`, so it deploys nothing.

## Take a new upstream version

1. Add upstream once: `git remote add upstream https://github.com/fdahle/websfm.git`.
2. `git fetch upstream --tags`, then merge the release tag into `dronedb`. Merge, do not
   rebase: the released commits must stay.
3. Check the resolver plugin and the stubs
   ([vite-plugin.mjs](scripts/hub/vite-plugin.mjs), `src/stubs/`):
   - The build stops when a replaced module or a removed help document no longer exists, or
     when the guide is no longer loaded the same way. Update the lists.
   - A stub must export every name that the app imports from the module it replaces.
4. Read what is new upstream. A new function that needs weights or another service must be
   left out. Add its host or a text that only it holds to
   [check-dist.mjs](scripts/hub/check-dist.mjs). Check that the old texts are still in the
   sources: a text that upstream renamed finds nothing.
5. A new kind of project file goes into the list in `src/core/io/projectArchive.js`,
   or a save into a dataset leaves it out.
6. `npm ci`, `npm run check`, `npm run pack:hub`. The last one runs `check-release` on the
   DroneDB build. Then run the browser tests of the fork.
7. Raise the build number and do the release checklist.

## Build number

`HUB_BUILD_NUMBER` in `src/core/dronedb/hubBuild.js` is the DroneDB build. The release is
`<upstream version>-dronedb.<number>`, for example `1.2.0-dronedb.1`, and About shows it.

- Raise it with every DroneDB release.
- Never start again at 1 for a new upstream version.

Each project file saved to a dataset records the number, and a build refuses a file with a
higher one. A restart at 1 would let an older build open files of a newer one. For the same
reason, a Hub that goes back to an older build cannot open files that the newer one saved.

## Candidates for upstream

Offer these as small pull requests without DroneDB code. A release does not wait for them.

- the reader and writer of `gcp_list.txt`, with check points;
- marks that fit several photos wait for the user;
- the tie point weight and the rig after an edit;
- the accuracy of a pose after a change of the coordinate system, which dropped the georeference
  at the next reload;
- the accuracy of GCPs in a project in degrees, which counted as none;
- the question about a project that another tab has open, in place of an error;
- the mesh fallback: 64-bit solver, then a lower quality;
- classification of large clouds in tiles, without the voxel limit, and the correct read of
  their classes after a reopen;
- the DEM that waits for the point cloud index;
- later, in a general form: photos from a list of addresses, and a second place to save to.

The DroneDB client, the build flag, the stubs and the capacity limits stay in the fork.

## Release checklist

The developer prepares the release. The owner is DroneDB's owner. Write the name, the date
and the result beside each line.

| Done | Check | Who |
| --- | --- | --- |
| [ ] | Review of the changes and of the dependencies (`package.json`, lockfile, `crates/`, `src/wasm/`) since the last release, before the version is raised in the Hub. The page shares the origin and the session of the Hub | Developer who did not write the changes |
| [ ] | Code: the licence check of 2026-12-25 found two routines after *Numerical Recipes*, whose licences do not permit distribution of the source; both are replaced (`realEigenvalues` in `essential.js`, `erfc` in `magsac.rs`). Search each upstream merge for the name of the book before a release | Developer |
| [ ] | Satellite map: permission of Esri for World Imagery in a commercial product, or a different source | Owner |
| [ ] | Licences in the package: `LICENSE`, `licenses/`, `THIRD_PARTY_NOTICES.txt`. The `NOTICE.md` files of Registry and Hub agree with them | Developer |
| [ ] | The file at `https://github.com/DroneDB/websfm/releases/download/v1.2.0-dronedb.1/websfm-hub-1.2.0-dronedb.1.tgz` is the exact file whose sha512 is in the Hub lockfile. Download it and compare. Do not rebuild it for the upload | Owner publishes, developer compares |
| [ ] | Runs on real computers, see [below](#runs-on-real-computers) | Owner |
| [ ] | Time estimate: the time from the first depth maps to the orthophoto is between 0.5 and 2 times the estimate shown then | Owner, during those runs |
| [ ] | Project folder with the real folder picker and the permission prompts of Chrome: choose, reload, open again, deny once | Developer, by hand |
| [ ] | NodeODX run with a `gcp_list.txt` that WebSfM exported: the file is accepted and the check points are reported as check points | Developer |
| [ ] | Surveyed set with check points: gradual selection, then two adjustments. With no point removed between them, the check point errors differ by less than 1 mm | Developer |
| [ ] | Complete run with a GPU against a real Registry: start from the Hub, all products, save, open, publish. The browser asks only Registry, the map and terrain servers and epsg.io | Developer |
| [ ] | Switch the feature on at one server first (`AppSettings:LocalProcessing:Enabled`, off by default), then at the others | Owner |

The release tag and address in the checklist are those of the first release. Put the new
number in for a later one.

### Runs on real computers

The limits come from one workstation with a large GPU. On each computer below, run the 77
photos of the Aukerman set, and one selection at the limit of photos for Medium detail. All
products must complete. If one does not, lower the limits in the Hub and run again.

| Computer | Limit for 12 MP | 20 MP | 48 MP |
| --- | --- | --- | --- |
| Laptop, 8 GB, integrated graphics | 77 | 69 | 29 |
| Laptop, 16 GB, integrated graphics | 363 | 218 | 91 |
| 32 GB with a GPU of 6 to 8 GB | 1,859 | 1,859 | 860 |
| Apple Mac, 16 GB, in Chrome and in Safari | 363 in Chrome | 218 in Chrome | 91 in Chrome |

Safari does not report the memory size, so it gets the limits of the 8 GB row. On the
32 GB computer, also run High detail at its limit: 860, 516 or 215 photos of 12, 20 or
48 MP.
