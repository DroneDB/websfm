# A bench run on a Windows laptop over SSH

The headless bench (`../websfm/`) on a second computer, on either of its two GPUs, with the
record brought back. Made for a Windows 11 laptop with an NVIDIA and an AMD GPU.

```sh
export WEBSFM_LAPTOP=user@host        # or "laptop": { "host": "user@host" } in ../paths.local.json
node scripts/bench/laptop/cli.mjs run --config <json> --build <frozen build> \
     --gpu nvidia|amd --out <folder>
node scripts/bench/laptop/cli.mjs state    # power scheme, tasks, processes, disk use
node scripts/bench/laptop/cli.mjs repair   # undo what a run that did not end left
node scripts/bench/laptop/cli.mjs clean    # repair, then remove C:\websfm-bench
```

`--stages`, `--limit` and `--stallMinutes` set the config's keys of those names. `--mode time`
samples only the machine (the default, `memory`, samples the browser too). `--maxMinutes`
ends a run that takes longer (360). `--headed` shows the browser's window.

The build is one made by `../campaign/cli.mjs freeze`. `--out` must be empty. The exit code is
that of `run-bench.mjs`: 0 done, 3 wrong backend or adapter, 1 anything else, a cancelled run
included.

## The laptop needs

- an SSH server, with this computer's key in `ssh-agent` (nothing asks for a passphrase);
- Node (a version `package.json` allows), Python 3 and Google Chrome;
- a user signed in at the desktop: a command over SSH runs in session 0, without a GPU
  session, so the run is started by a scheduled task with that user's interactive logon.

Nothing is installed on it. Everything is in `C:\websfm-bench`:

| folder | contents | stays |
|---|---|---|
| `agent\` | `agent/` of this folder | yes |
| `tree\` | the files the runner imports, and `node_modules` (`npm ci`, no install scripts) | yes |
| `builds\<hash>\`, `data\<set>\` | frozen builds and photos | yes |
| `runs\<id>\` | one run: config, console, results, samples, browser profile | until collected |
| `state\power.json` | the owner's power scheme while a run has set another | until restored |

A file is sent only when its size or SHA-256 differs, and a result is compared the same way
after it came back.

## What a run does to the laptop

It adds the task `websfm-bench-<id>`, sets the power scheme Balanced, asks Windows to stay
awake for as long as the sampler runs, and starts headless Chrome with a new profile. When it
ends, it restores the scheme, deletes the profile and the task. It changes no Windows setting
beside the scheme, and closes only browsers whose profile is under `runs\`.

The workstation sends a sign of life every 5 s. Without one for 45 s, or after Ctrl+C here,
the run ends and cleans up as above. When the laptop itself could not (switched off, the task
killed), the next `run`, `repair` or `clean` does. A scheme that someone chose since, neither
the noted one nor Balanced, is left as it is.

## The GPU

Chrome gets `--force_high_performance_gpu` (NVIDIA) or `--force_low_power_gpu` (AMD), which
hold for that browser only and change nothing in the Windows graphics settings.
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

`gpuThrottled` reads the driver's thermal bit, which a laptop's power management can set while
the GPU is cool: look at `gpuMaxTempC` before taking it for heat.
