# Campaigns: comparing two builds

A campaign runs two frozen builds, A and B, through the headless bench (`../websfm/`) on one
computer and gives the ratio B/A of each stage with its 95 % interval. Linux with an NVIDIA
GPU; `python3` (standard library only) and `sudo -n nvidia-smi` without a password.

```sh
node scripts/bench/campaign/cli.mjs freeze <tree of A> <build A>
node scripts/bench/campaign/cli.mjs freeze <tree of B> <build B>
node scripts/bench/campaign/cli.mjs run plan.json [--dir <campaign folder>]
node scripts/bench/campaign/cli.mjs ratio <campaign folder> [--limit 0.02] [--json]
node scripts/bench/campaign/cli.mjs pairs <A/A campaign folder> --limit 0.02
```

`run` needs a desktop session (the bench runs headed Chrome to reach the GPU). Wrap it in a
memory-capped scope as any heavy job (`../CLAUDE.md`). It ends with 0 (done), 1 (failed) or
2 (not run: the night ended).

`freeze` writes `frozen.json` beside the build: the commit, whether the tree had changes, the
hash of the WebAssembly modules. `run` refuses a build without it.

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
| `proof` | `card`, `group`, `baseline`, `capacity` or `release` |
| `pairs` | even, 6 to 20, fixed at the start. `"auto"` with `"aa": { "records", "limit", "stage", "metric" }` takes it from an A/A campaign (`total` and `engineSeconds` for the whole chain) |
| `gpuClockMHz` | the locked graphics clock (default 2100; the card may settle a step below, which each record gives as `gpuClockSeenMHz`) |
| `night` | `{ "start": "22:00", "end": "07:00" }` (the default), local time |
| `runMinutes` | how long one run takes, for the first check against the morning limit |
| `computer`, `limitedProfile`, `ramLimitBytes`, `detail`, `meshQuality`, `input` | recorded as they are (`input`: `{ name, version, sha256 }` of a frozen input) |

## The order

One warm-up pair (A, B), not used; then blocks of four runs, `ABBA`, `BAAB`, `ABBA`, … Two
adjacent runs are a pair; the result is the t interval of the mean of ln(B/A) over the pairs.
Each run reads the photos once first and gets a new browser profile, deleted afterwards.

A `time` campaign starts a run only at night with a 1-minute load below 2, CPU pressure
(`some avg10`) below 1, no process using the GPU for 10 s, the CPU below 60 °C and the GPU
below 45 °C. It waits and says why; it stops no program. A block that cannot end before the
morning limit does not start: the campaign ends as `not run` and the same command goes on
the next night, after the last complete block. Turn off automatic updates of Chrome for the
whole campaign: a new browser, driver or kernel stops it.

A run in which the GPU slows down for heat is rejected and its block repeated (three
attempts); so is a `time` run that cannot say whether it did. A crash, an out-of-memory stop, a lost GPU or a wrong backend ends the campaign
as `failed`; `ratio` lists these runs also after a later session has completed the block.

## GPU clock

The campaign locks the clock before its first run and releases it when it ends, also after
an error or `SIGINT`, `SIGTERM`, `SIGHUP`, `SIGQUIT`. A marker in `~/.cache/websfm-bench/` names the
holder: if a campaign was killed outright (`SIGKILL`), the next one releases its lock at the
start; the bench run it had started goes on until it ends by itself. To release by hand:
`sudo nvidia-smi -rgc`.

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
| `peakPssBytes`, `peakAnonBytes`, `peakVramBytes`, `peakDiskBytes` | largest sample: the browser's processes, their video memory (graphics and compute lists), its profile on disk |
| `cpuSeconds`, `bytesWritten` | growth of the counters, processes that ended included |
| `gpuBusySeconds` | NVML's per-process utilization over time; between two of its samples the last one stands for up to 2 s, then the value is `null` |
| `gpuPasses`, `gpuIdleMs` | from the bench, with `measureGpu`; the times are `null` when `gpuPassesDropped` (the passes that could not be timed) is not 0 |

A `time` campaign samples only the machine (throttling, temperatures, clocks), so its
resource fields are `null`: reading a browser's memory takes a lock in the process that is
being timed. `memory` campaigns give them; `quality` campaigns sample nothing.

`sampler.py --profile <dir>` and `sampler.py --probe` also work alone.
