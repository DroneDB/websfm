# A bench run on a Windows laptop over SSH

The headless bench (`../websfm/`) on a second computer, on either of its two GPUs, with the
record brought back. Made for a Windows 11 laptop with an NVIDIA and an AMD GPU.

```sh
export WEBSFM_LAPTOP=user@host        # or "laptop": { "host": "user@host" } in ../paths.local.json
node scripts/bench/laptop/cli.mjs run --config <json> --build <frozen build> \
     --gpu nvidia|amd|intel --out <folder>
node scripts/bench/laptop/cli.mjs collect <run id> --out <folder>   # a run left on the laptop
node scripts/bench/laptop/cli.mjs state    # power scheme, tasks, processes, disk use
node scripts/bench/laptop/cli.mjs repair   # undo what a run that did not end left
node scripts/bench/laptop/cli.mjs clean    # repair, then remove C:\websfm-bench
```

`--stages`, `--limit` and `--stallMinutes` set the config's keys of those names. `--mode time`
samples only the machine (the default, `memory`, samples the browser too). `--maxMinutes`
ends a run that takes longer (360). `--headed` shows the browser's window.

`--on <name>` takes [another Windows computer](#another-computer).

The build is one made by `../campaign/cli.mjs freeze`. `--out` must be empty. The exit code is
that of `run-bench.mjs`: 0 done, 3 wrong backend or adapter, 1 anything else, a cancelled run
or one that was not cleaned up after included (its record is still collected). `repair` and
`clean` end with 1 when they left something. `clean` refuses, naming them, while finished runs
were not collected; `clean --force` deletes them too. A Node and Chrome of the bench's own
(`portable`, below) stay, as `clean` runs on them: delete `C:\websfm-bench` by hand after it.

The files of a run are always brought back, also when it was cancelled or its agent was killed
(the record then says `crash`), and its folder is removed only after that. Ctrl+C cancels a run
that goes on; while it is being ended and collected, a further Ctrl+C changes nothing. When it
could not be collected, the message names its folder: `collect` brings it back and writes its
record.

## The laptop needs

- an SSH server, with this computer's key in `ssh-agent` (nothing asks for a passphrase);
- Node (a version `package.json` allows), Python 3 and Google Chrome;
- a user signed in at the desktop: a command over SSH runs in session 0, without a GPU
  session, so the run is started by a scheduled task with that user's interactive logon.

Nothing is installed on it. Everything is in `C:\websfm-bench`:

| folder | contents | stays |
|---|---|---|
| `agent\<hash>\` | `agent/` of this folder, named by its content | until a run with another one |
| `tree\` | the files the runner imports, and `node_modules` (`npm ci`, no install scripts) | yes |
| `builds\<hash>\`, `data\<set>\` | frozen builds and photos | yes |
| `runs\<id>\` | one run: config, console, results, samples, browser profile | until collected |
| `tmp\` | temporary files of npm, the bench and the browser (`TEMP` and `TMP`) | no |
| `state\power.json` | the owner's power scheme while a run has set another | until restored |
| `state\run.lock` | whose the laptop is: a run, a repair or a clean | until its end |

A file is sent only when its size or SHA-256 differs, and a result is compared the same way
after it came back.

## Another computer

In `../paths.local.json` (gitignored; `$WEBSFM_BENCH_LOCAL` names another file):

```json
{
  "windows": {
    "<name>": {
      "host": "<as ssh takes it>",
      "computer": "small computer, 4 cores, integrated Intel graphics",
      "portable": true,
      "busyWith": "gitlab-runner.exe"
    }
  },
  "noGpuRuns": { "<host as ssh takes it>": "<why>" }
}
```

- `computer`: what kind it is, for the record. A text with its name or user is refused.
- `portable`: it has no Node or Chrome of its own. Both are unpacked by hand in
  `C:\websfm-bench\node` and `C:\websfm-bench\chrome`.
- `busyWith`: a program of the owner's whose work goes before any run, such as the runner of CI
  jobs. While it has programs of its own at work, no run copies or starts anything, and one that
  goes on is ended, in a second or two. So it is when that program does not run, or nothing told
  of it for 10 s, as then nobody knows. A run there has the lowest priority of the task scheduler,
  which Chrome may raise for processes of its own.
- `noGpuRuns`: computers that no run may go to, as a browser uses the GPU even where the app does
  not. They are known by every alias, name or address that leads to them (`ssh -G` and the name
  service, before any connection); where that cannot be told, the run is refused. A port
  forwarded to such a computer is not seen, nor a check that is started there by hand.

A run has no limit for heat: such a computer may give no temperature without a program that would
have to be installed (`cpuMaxTempC` is `null`), and a limit that nobody can read protects nothing.

## What a run does to the laptop

One run at a time: a run takes the lock before it repairs or copies anything but the agent,
and keeps it by a connection of its own; another run, `repair` or `clean` is refused
meanwhile, and as long as a run goes on without its workstation. The lock of an owner that has
ended, or was silent for 5 minutes, is taken over. When the connection that keeps the lock ends
before the run has begun, or a signal comes, the command stops: with the copy that goes on, and
without a run folder there. What was copied until then stays for the next run.

Every command runs from the agent folder of its own code, whose hash is `agent` in the record: a
changed agent goes to a new folder and never into a run that goes on. Old folders are removed
under the lock, but not one that a program runs from or a run still to be collected was made with.

It adds the task `websfm-bench-<id>`, sets the power scheme Balanced, asks Windows to stay
awake for as long as the sampler runs, and starts headless Chrome with a new profile. When it
ends, it restores the scheme, deletes the profile and the task. It changes no Windows setting
beside the scheme, and closes only browsers whose `--user-data-dir` is under `runs\`.

The workstation sends a sign of life every 5 s. Without one for 45 s, or after Ctrl+C here,
the run ends and cleans up as above; so it does when the sampler ends before the bench, and
such a run is not `ok`. The power scheme goes back first, before anything that waits or can
fail. When the laptop itself could not (switched off, the task killed), the next `run`, `repair` or `clean` does. A scheme that someone chose since, neither
the noted one nor Balanced, is left as it is.

## The GPU

Chrome gets `--force_high_performance_gpu` (NVIDIA) or `--force_low_power_gpu` (AMD), which
hold for that browser only and change nothing in the Windows graphics settings. An Intel GPU is
taken as the only one of its computer.
`--use-webgpu-power-preference` cannot choose here: WebGPU only gets the adapter the GPU
process is on, or none. A run whose adapter is not of the asked vendor, or is a software one,
is ended as a wrong backend.

## The record

`<out>/records.jsonl` has one line in the campaign's record (`../campaign/README.md`). The
sampler (`agent/sampler.py`) writes the fields of `../campaign/sampler.py`; the differences:

| field | on Windows |
|---|---|
| `peakPssBytes` | `null`: there is no proportional set size |
| `peakAnonBytes` | the private working set |
| `peakWorkingSetBytes` | added: working sets, shared pages counted in each process |
| `peakVramBytes` | dedicated GPU memory of the browser's processes, on all adapters |
| `peakVramSharedBytes` | added: GPU memory taken from the RAM (most of the AMD GPU's) |
| `gpuBusySeconds` | from the busiest GPU engine of the browser's processes |
| `bytesWritten` | all writes, those to pipes and sockets too: not comparable with Linux |
| `cpuMaxTempC` | `null` |
| `gpuMaxTempC`, clock, throttling | NVIDIA only, by `nvidia-smi`; `null` in an AMD run |

`gpuUtil`, `gpuBusy` and the GPU memory are `null`, not 0, in a sample where Windows gave no
value or no adapter could be named.

`environment` has the power scheme and the mains power at the start and at the end
(`powerModeAtEnd`, `acPowerAtEnd`); no time of a run with `powerChanged` counts.

### Heat: a proposed rule, not confirmed yet

`gpuThrottled` follows a rule that the owner of these measurements has not confirmed. A
laptop's driver sets the software thermal reason (0x20) together with the power cap (0x04) also
in a cool GPU (seen at 48 °C), so the campaign's rule would call every run throttled. Here it is
`true` when a sample has

- the hardware thermal reason (0x40), at any temperature;
- 0x20 without 0x04, at any temperature;
- 0x20 with 0x04, when the GPU is at or above its own target temperature (`nvidia-smi -q`), or
  one of the two temperatures is unknown;

`null` when a sample without its reasons leaves it open, and `false` otherwise. The first sample
waits for the first answer of `nvidia-smi`. What the driver said stays in the record, to judge by
another rule: `gpuClockReasons` (each value of the bits with its samples and their highest
temperature), `gpuTargetTempC`, and `throttle` and `gpuTempC` in each line of `samples.jsonl`.
