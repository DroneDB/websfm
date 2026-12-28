# Campaigns: comparing two builds

A campaign runs two frozen builds, A and B, through the headless bench (`../websfm/`) on one
computer and gives the ratio B/A of each stage with its 95 % interval. Linux with an NVIDIA
GPU; `python3` (standard library only) and `sudo -n nvidia-smi` without a password.

```sh
node scripts/bench/campaign/cli.mjs freeze <tree of A> <build A>
node scripts/bench/campaign/cli.mjs freeze <tree of B> <build B>
node scripts/bench/campaign/cli.mjs run plan.json [--dir <campaign folder>]
node scripts/bench/campaign/cli.mjs ratio <campaign folder> [--limit 0.02] [--json]
node scripts/bench/campaign/cli.mjs verdict <campaign folder>... --class exact [--stage depth]
node scripts/bench/campaign/cli.mjs pairs <A/A campaign folder> --limit 0.02
```

`run` needs a desktop session (the bench runs headed Chrome to reach the GPU). Wrap it in a
memory-capped scope as any heavy job (`../CLAUDE.md`). It ends with 0 (done), 1 (failed) or
2 (not run: the night ended).

`freeze` writes `frozen.json` beside the build: the commit, whether the tree had changes, the
hash of the WebAssembly modules and of the bench page. `run` refuses a build without it, and
two builds whose bench pages differ: they would not measure in the same way. A campaign from
a frozen input needs builds whose page knows them: freeze again after the bench page changes.

The page that a run drives (`tests/bench/`) is part of the build, so an older version is
frozen with the measurement code of today: the commits that made or changed the bench, its
digests and the GPU timing, on top of the old commit, and nothing else.

```sh
git worktree add -b start-measured ../websfm-start <start commit>
cd ../websfm-start && git cherry-pick <the measurement commits, oldest first> && npm ci
git diff --stat <start commit> -- src crates   # only measurement code may show here
cd - && node scripts/bench/campaign/cli.mjs freeze ../websfm-start <build A>
```

The record then names the commit of that branch: keep the branch. Freeze both builds again when
the measurement code changes.

The rest of the measurement code, the headless runner with all it imports, the sampler and
the campaign itself, has one hash (`driver` in `campaign.json` and in each record). When it
changes, the campaign stops before its next run and cannot go on: start a new one.

## Plan

```json
{
  "name": "aukerman-match",
  "mode": "time",
  "proof": "card",
  "pairs": 8,
  "config": "scripts/bench/configs/aukerman.json",
  "a": { "build": "/path/build-a" },
  "b": { "build": "/path/build-b", "args": ["--match", "{\"ratioThreshold\":0.8}"] },
  "dataset": { "name": "aukerman", "variant": null, "role": "development" }
}
```

Relative paths are relative to the repository. Both builds run under the bench driver of this
tree (`driver` names another), on the one bench config; `args` and `env` of a side are what
differs beside the build. The config must not set `dev`; its `out`, `profile` and `build`
are overridden.

| key | meaning |
|---|---|
| `mode` | `time`, `memory` or `quality`: measured in separate campaigns |
| `proof` | `card`, `group`, `baseline`, `capacity`, `release`, or `self-test`: the runner tried on one or two blocks, never evidence |
| `followApp` | the stages follow each other at once, as in the app, and the bench's own work waits for the end (`../README.md`): by default for `memory` campaigns and for the proof `capacity`. A `time` campaign lets each stage end, with its octree, before the next |
| `pairs` | even, 6 to 20 (a self-test: from 2), fixed at the start. `"auto"` with `"aa": { "records", "limit", "stage", "metric" }` takes it from an A/A campaign (`total` and `engineSeconds` for the whole chain) |
| `gpuClockMHz` | the locked graphics clock (default 2700, below; the card may settle a step below, which each record gives as `gpuClockSeenMHz`) |
| `night` | `{ "start": "22:00", "end": "07:00" }` (the default), local time |
| `runMinutes` | how long one run takes, for the first check against the morning limit |
| `computer`, `limitedProfile`, `ramLimitBytes`, `detail`, `meshQuality` | recorded as they are |
| `input` | `{ set, stage, version }` of a frozen input ([../README.md](../README.md) ▸ *Frozen stage inputs*), below |
| `variants` | variants of the photo set, below |

## From a frozen input

With `input`, each run opens the published project file and runs the one stage (the octree's
input: the build that happens while it opens). Its SHA-256 is held to the manifest once, at
the start, and each record has `input: { name, version, sha256 }` (else null). The archive,
not the photo folder, is read before each run. The record's stages are those that run from
the input; opening it counts nowhere. `environment` has the memory budget, its scope and the
depth maps' `maxDim`. The octree is built while the photos are still being restored: a `time`
run from the octree's input is rejected, and its block repeated, when the opening ran beside
more than 2 % of the build (`overlapSeconds`) or the run does not tell.

The bench config must take the photos the input was made from, and gives the stage its
settings: the manifest's `settings` is the config to start from. A config or a side with a
stage's `memBudgetBytes` is refused, and a side's `args` may not set `--stages`,
`--openProject` or `--input`.

## Variants

`"variants": [{ "name": "v1", "exclude": ["a.jpg"] }, { "name": "v2", "include": ["b.jpg"] },
{ "name": "v3", "reversePairs": true }]` in a `quality` campaign: one run of A and one of B
for each variant (a pair; AB and BA in turn), no warm-up, `pairs` left out. A record names
its variant (`dataset.variant`), and digests are compared within one variant. A name that is
no photo of the set fails the run. `reversePairs` matches the pairs last to first; which
photo of a pair is matched from the other stays the app's choice, by name. The quality of the
products is the scorers' work; `verdict` does not judge it.

## The order

Each session (a night, or a start of the command) begins with one warm-up pair (A, B), not
used; then blocks of four runs, `ABBA`, `BAAB`, `ABBA`, … Two
adjacent runs are a pair; the result is the t interval of the mean of ln(B/A) over the pairs.
Each run reads the photos once first and gets a new browser profile, deleted afterwards.

A `time` campaign starts a run only at night with a 1-minute load below 3, CPU pressure
(`some avg10`) below 1 and no process using the GPU (5 % or more as a mean over 10 s). The
temperatures of CPU and GPU are recorded and hold no run back: the warm-up pair heats both,
and the order ABBA shares what is left. It waits and says why; it stops no program. A block that cannot end before the
morning limit does not start: the campaign ends as `not run` and the same command goes on
the next night, after the last complete block. Turn off automatic updates of Chrome for the
whole campaign: a new browser, driver or kernel stops it.

A run in which the GPU slows down for heat is rejected and its block repeated (three
attempts); so is a `time` run in which the GPU, while it works, is more than 5 % away from the
locked clock in more than one sample of 20, and one that cannot say. A crash, an out-of-memory
stop, a lost GPU or a wrong backend ends the campaign as `failed`; `ratio` lists these runs
also after a later session has completed the block. A run that went on to its end is a crash
too when a stage says it failed (`ok: false`, the octree in the background for one) or the app
logged an error.

## What the ratios say

`ratio` gives a verdict for each metric of each stage, from the ratio B/A and its interval:

| verdict | when |
|---|---|
| `better` | the estimate is 0.97 or less, and the interval excludes 1 |
| `no loss` | the interval ends at or below 1 + the limit: 2 % for time, 3 % for RAM, video memory and disk (`--limit` sets another) |
| `worse` | the whole interval is above 1, and it ends beyond the limit |
| `not proved` | anything else, fewer pairs than planned, or no pair with both values |

Beside a time, `ratio` and `verdict` name a number of points or triangles that B made fewer of
than A (means over the pairs; the chain's line has those of every stage): a run that makes less
can be faster for that alone.

`verdict` judges a change as a whole, from a `time` and a `memory` campaign of the same two
builds on each dataset (all folders in one command), and ends with 0 (`accept`), 1 (`reject`)
or 2 (`not proved`). It looks at the whole chain: no loss on any dataset, a gain on one.

| `--class` | besides no loss |
|---|---|
| `exact` | every digest equal; a gain of 3 % of the chain in one resource, or of 10 % of the stage named with `--stage` |
| `equivalent`, `method` | a gain of 3 % of the chain; their quality is judged by the scorers, not here |
| `necessary` | no gain needed: other work needs the change |
| `defect` | no gain needed; the time a correction costs is recorded and has no limit |

A chain that is slower is still accepted when its peak RAM (`peakPssBytes`) or video memory is
20 % lower or more, the interval excludes 1, and the whole interval of its time is within
+5 %: memory first. Keep the sum of the time such trades cost. A run of B that crashes, runs out
of memory or leaves the GPU rejects the change when A completes one, whatever the ratios.

A peak shorter than the sampler's interval is seen in some runs and missed in others. On 12
photos of Aukerman the video memory of matching, still held as the depth maps begin, made the
chain's `peakVramBytes` 354 to 844 MB for one build: look at the variation of an A/A campaign
before a campaign that must prove video memory.

## GPU clock

The campaign locks the clock before its first run and releases it when it ends, also after
an error or `SIGINT`, `SIGTERM`, `SIGHUP`, `SIGQUIT`. A marker in `~/.cache/websfm-bench/` names
the holder. A watchdog (`gpu-watchdog.mjs`), started with the lock as a service of the user's
systemd, releases it within a second when the holder is gone without having done so
(`SIGKILL`, the kernel out of memory); the next campaign does the same at its start. The bench
run of a campaign that was killed goes on until it ends by itself. To release by hand:
`sudo nvidia-smi -rgc`.

The default, 2700 MHz, is for the RTX PRO 6000 Blackwell (driver 595.112.07) and was chosen
with the depth step of Aukerman, the longest GPU step, while the lock went down in steps of 8
or 9 s. Each step read the clock, the power and the heat ten times a second, and NVML's
counters of the time the card held its clock down (`nvidia-smi -q -d PERFORMANCE`). Other GPU
work ran beside it, so this is hotter than a campaign.

| lock (MHz) | clock while busy (MHz) | power, median / highest (W, limit 600) | hottest (°C) |
|---|---|---|---|
| 3090 (the highest supported) | 2835 to 2857 | 348 / 378 | 58 |
| 2850 | 2812 to 2842 | 383 / 403 | 62 |
| 2835 | 2790 to 2812 | 407 / 428 | 78 |
| 2805 | 2782 to 2797 | 414 / 438 | 80 |
| 2775 | 2767 | 403 / 437 | 81 |
| 2745 | 2737 | 351 / 384 | 81 |
| 2700 | 2692 | 319 to 326 / 364 | 61 to 78 |
| 2400 | 2385 to 2392 | 234 / 275 | 60 |
| 2100 | 2085 | 201 / 208 | 58 |

No counter moved at any lock: neither power nor heat held the card back. Above 2775 MHz it
does not reach the locked clock, and the clock it does reach falls as it warms up, so times
drift with the heat of the runs before. 2775 is the highest clock it keeps; 2700 leaves 3 %
for a warmer room or a heavier step. For another card, or after a driver update, look for the
highest clock that stays the same while the card is hot, and set `gpuClockMHz`.

## What a campaign folder holds

Under `exp/<date>-campaign-<name>/` of the eval root (`../lib/paths.mjs`):

| file | contents |
|---|---|
| `campaign.json` | the plan, the pairs, what must not change between nights, the state |
| `records.jsonl` | one line for each run (`schema: 2`) |
| `campaign.log` | what the runner did and what it waited for |
| `runs/<n>-<side>/` | `run.json` and `run.log` of the bench, `console.log`, `samples.jsonl` |

`records.mjs` documents the record by building it. A value that cannot be known is `null`,
never 0. The stages take their values from the sampler's lines in the times the app worked on
them; `total` takes them from the times it worked on any stage, the octree built in the
background included, a time two stages share once. What the bench does between (hashing,
garbage collection, files) counts in neither, so it can set no peak. A stage shorter than the
sampler's interval (0.5 s) may hold no line: its peaks are then `null`.

| field | how |
|---|---|
| `engineSeconds` | the app's time, from the bench: what `ratio` compares and decides on |
| `wallSeconds` | from start to end, the bench's own work included (about 5 % of a run): information, without a verdict |
| `overlapSeconds` | of an octree build: how long other stages, or the opening of the input, ran beside it; null for the other stages |
| `ok`, `error` | whether the stage says that it failed |
| `peakPssBytes`, `peakAnonBytes`, `peakVramBytes`, `peakDiskBytes` | largest sample: the browser's processes, their video memory (graphics and compute lists), its profile on disk |
| `cpuSeconds`, `bytesWritten` | growth of the counters, processes that ended included: information |
| `gpuBusySeconds` | information: NVML's per-process utilization over time, which misses work shorter than its samples (the GPU time of a stage is `gpuPasses`, with `measureGpu`); between two of its samples the last one stands for up to 2 s, then the value is `null` |
| `gpuPasses`, `gpuIdleMs` | from the bench, with `measureGpu`; the times are `null` when `gpuPassesDropped` (the passes that could not be timed) is not 0 |

A `time` campaign samples only the machine (throttling, temperatures, clocks), so its
resource fields are `null`: reading a browser's memory takes a lock in the process that is
being timed. `memory` campaigns give them; `quality` campaigns sample nothing.

The record also has `driver` and `followApp`, and in `environment` how the page got the
photos (`photoSource`, [../README.md](../README.md#the-run-record)), the locked clock, the lowest
and highest clock seen (`gpuClockSeenMHz`) and whether the GPU held it while it worked
(`gpuClockHeld`).

`sampler.py --profile <dir>` and `sampler.py --probe` also work alone.
