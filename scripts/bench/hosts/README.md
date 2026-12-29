# A bench run on another Linux computer over SSH

The headless bench (`../websfm/`) on a computer without a screen that belongs to others, with the
record brought back. The Windows counterpart is [`../laptop/`](../laptop/README.md).

```sh
node scripts/bench/hosts/cli.mjs run --on <name> --config <json> --build <frozen build> --out <folder>
node scripts/bench/hosts/cli.mjs collect --on <name> --out <folder> <run id>   # a run left there
```

`--stages`, `--limit`, `--stallMinutes` and `--memBudgetGb` set the config's keys of those names,
`--maxMinutes` ends a run that takes longer (360). `--mode time` samples only the machine. The
build is one made by `../campaign/cli.mjs freeze`, and `--out` must be empty. The exit code is
that of `run-bench.mjs`: 0 done, 3 wrong backend, 1 anything else; 75 when no run began.

## The computers

`"hosts"` in `../paths.local.json` (gitignored; `$WEBSFM_BENCH_LOCAL` names another file). No
address, user or name of a computer goes into the repository or into a record.

```json
{ "hosts": { "<name>": {
  "host": "user@address", "computer": "server, 6 cores, integrated AMD graphics", "gpu": "amd",
  "cpus": "8-11", "memoryGb": 20, "keepFreeGb": 8, "memBudgetGb": 10,
  "startBelowC": 75, "endAboveC": 88, "maxPhotos": 20, "busyWith": "runner-"
} } }
```

| setting | |
|---|---|
| `computer` | what kind it is, for the record |
| `cpus`, `memoryGb` | the processors and the most memory of a run (`taskset`, `systemd-run`) |
| `memBudgetGb` | the memory budget of the app, for the whole tab |
| `keepFreeGb` | a run ends when the computer has less free memory |
| `startBelowC`, `endAboveC` | a run begins below the one, and ends above the other, the warmer of processor and GPU |
| `maxPhotos` | a run with more is refused |
| `busyWith` | how the Docker containers of the owner's work are called (`runner-`: a GitLab CI job): no run begins beside one, and a run ends when one begins |
| `noGpuRuns` | why no run may use its GPU |

The last five may be left out. A setting that is not in this table is an error, as a limit that is
misspelt would be none; and so is a limit that cannot be watched: a run does not begin, or ends,
when the temperature or Docker does not answer.

A computer with `noGpuRuns` gets no run at all, since a browser uses the GPU also where the app
does not. It is refused before any connection, by its address, so under another name or user and
by the Windows runner too. An alias of `~/.ssh/config` is another address: mark that as well.
Only these two commands ask: a check that is started there by hand does not.

## What a run does there

Everything is in `websfm-bench/` in the user's home: `runner/` (the bench's files and
`node_modules`), `builds/`, `data/` (photos), `runs/<id>/` until it was collected. `node/` and
`chrome/` there hold an unpacked Node and Chrome, put there once by hand; nothing is installed.
The user needs `rsync`, `python3`, a systemd of their own and, for `busyWith`, Docker's group.

One run at a time (`flock` on `run.lock`), at the lowest priority, in a unit of its own that its
memory limit ends. The run ends when this end is gone: Ctrl+C ends it in order, and it is
collected all the same. Its files are compared by size and hash before its folder there goes.

The record is the campaign's (`../campaign/README.md`) with the limits, the lowest free memory,
the unit's peak and what others used of the processors (`otherCpus`): a time beside a busy
computer counts for little. The sampler reads an AMD or Intel GPU from the kernel. Most of its
memory is the computer's own, which is `peakVramSharedBytes`.
