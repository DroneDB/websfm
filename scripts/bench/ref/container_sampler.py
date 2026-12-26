#!/usr/bin/env python3
"""What one container uses, with the field names of ../campaign/sampler.py (Linux, Docker).

  container_sampler.py --container <name> --cgroup <dir> --network <name> --data <dir>
                       --out <file.jsonl> --parent <pid> [--sensors-only]
      one JSON line every 0.5 s until SIGTERM, or until the process <pid>, which started it,
      is gone. That one has then left the container and its network behind (a SIGKILL gives no
      time to remove them): they are removed here, by these names.
      Read on the host: the CPU time and the OOM kills of the container's cgroup, the video
      memory and GPU use of its processes (NVML), and the sensors. A container runs as root,
      whose processes and folders the host's user cannot read in full, so a second container of
      the same image joins its PID namespace, mounts its data folder and reports the rest
      (--inside). It has a cgroup of its own: nothing of it counts.
      --sensors-only starts no second container.

  container_sampler.py --inside
      in that second container: PSS, anonymous memory and bytes written of the tree of PID 1,
      and the bytes the data folder (mounted at /data) holds on disk.

A value that cannot be read is null, never 0.
"""
import argparse
import json
import os
import signal
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BENCH = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(BENCH, 'campaign'))
import sampler  # noqa: E402

INSIDE_FIELDS = ('pssBytes', 'anonBytes', 'ioWriteBytes', 'profileBytes')
# A reading of the second container older than this says nothing of the present.
STALE = 3 * sampler.INTERVAL


class Tree(sampler.Browser):
    """The processes of a PID namespace: its first one and all that descend from it."""

    def __init__(self):
        super().__init__('/none')

    def is_root(self, pid):
        return pid == 1


def stop_on_signals():
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda *_: stop.set())
    return stop


def every_interval(stop, parent):
    """Each time a sample is due, and once more after the signal or the end of the parent."""
    next_at = time.time()
    while True:
        final = stop.is_set() or os.getppid() != parent
        yield
        if final:
            return
        next_at = max(next_at + sampler.INTERVAL, time.time())
        stop.wait(max(0, next_at - time.time()))


def inside():
    tree, gpu, disk = Tree(), sampler.Gpu(0), sampler.DiskUse('/data')
    for _ in every_interval(stop_on_signals(), os.getppid()):
        line = tree.sample(gpu, int(time.time() * 1e6))
        line['profileBytes'] = disk.bytes
        print(json.dumps({k: line[k] for k in INSIDE_FIELDS}), flush=True)


def keyed(path, key):
    """The number after `key` in a file of `key value` lines."""
    for line in (sampler.read(path) or '').splitlines():
        words = line.split()
        if len(words) == 2 and words[0] == key:
            return int(words[1])
    return None


def pids_of(cgroup):
    """The host's process ids of the cgroup and the ones below it."""
    pids = set()
    for folder, _, files in os.walk(cgroup):
        if 'cgroup.procs' in files:
            pids.update(int(p) for p in (sampler.read(os.path.join(folder, 'cgroup.procs')) or '').split())
    return dict.fromkeys(pids, {})


class Cgroup:
    def __init__(self, folder):
        self.folder = folder
        self.gpu_use = sampler.Browser('/none')
        self.before = {}  # the processes at the sample before

    def sample(self, gpu, since_us):
        mine = pids_of(self.folder)
        usec = keyed(os.path.join(self.folder, 'cpu.stat'), 'usage_usec')
        vram = util = None
        if mine:
            memory = gpu.memory_by_pid()
            if memory is not None:
                held = [memory[p] for p in mine if p in memory]
                vram = None if None in held else sum(held)
        # One that has ended since the sample before used the GPU in the time between too.
        used = {**self.before, **mine}
        if used:
            util = self.gpu_use.gpu_use(used, gpu, since_us, time.time())
        self.before = mine
        return {
            'cpuS': None if usec is None else round(usec / 1e6, 2),
            'vramBytes': vram,
            'gpuUtil': util,
            'oomKills': keyed(os.path.join(self.folder, 'memory.events'), 'oom_kill'),
        }


class Inside(threading.Thread):
    """The second container, and the last line it wrote."""

    def __init__(self, container, image, data, log):
        super().__init__(daemon=True)
        self.name_of = f'{container}-mem'
        self.last = None  # (time, values)
        self.process = subprocess.Popen(
            ['docker', 'run', '--rm', '--name', self.name_of, f'--pid=container:{container}', '--network', 'none',
             '-v', f'{BENCH}:/bench:ro', '-v', f'{data}:/data:ro', '--entrypoint', 'python3', image,
             '-I', '-B', '/bench/ref/container_sampler.py', '--inside'],
            stdout=subprocess.PIPE, stderr=log, text=True, start_new_session=True)
        self.start()

    def run(self):
        for text in self.process.stdout:
            try:
                self.last = (time.time(), json.loads(text))
            except ValueError:
                pass

    def values(self):
        if self.last and time.time() - self.last[0] <= STALE:
            return self.last[1]
        return dict.fromkeys(INSIDE_FIELDS)

    def close(self):
        subprocess.run(['docker', 'rm', '-f', self.name_of], capture_output=True, check=False)
        try:
            self.process.wait(10)
        except subprocess.TimeoutExpired:
            self.process.kill()


def remove(container, network):
    for command in (['rm', '-f', container], ['network', 'rm', network]):
        subprocess.run(['docker', *command], capture_output=True, check=False)


def on_host(args):
    gpu, cgroup = sampler.Gpu(args.gpu), Cgroup(args.cgroup)
    stop = stop_on_signals()
    second = None
    with open(args.out, 'w') as out:
        try:
            if not args.sensors_only:
                second = Inside(args.container, args.image, os.path.abspath(args.data), sys.stderr)
                # The first line comes when the second container is up: the run waits for it.
                for _ in range(100):
                    if second.last or stop.is_set() or os.getppid() != args.parent:
                        break
                    time.sleep(0.1)
            last = time.time()
            for _ in every_interval(stop, args.parent):
                now = time.time()
                line = {'t': round(now * 1000), **dict.fromkeys(INSIDE_FIELDS)}
                line.update(cgroup.sample(gpu, int(last * 1e6)))
                last = now
                if second:
                    line.update(second.values())
                line.update(
                    gpuTempC=gpu.temperature(),
                    cpuTempC=sampler.cpu_temperature(),
                    cpuMHz=sampler.cpu_mhz(),
                    throttle=gpu.throttle(),
                    gpuMHz=gpu.clock_mhz(),
                    gpuBusy=gpu.busy(),
                )
                out.write(json.dumps(line) + '\n')
                out.flush()
        finally:
            if second:
                second.close()
            if os.getppid() != args.parent:
                remove(args.container, args.network)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--inside', action='store_true')
    ap.add_argument('--container')
    ap.add_argument('--network')
    ap.add_argument('--image')
    ap.add_argument('--cgroup')
    ap.add_argument('--data')
    ap.add_argument('--out')
    ap.add_argument('--parent', type=int)
    ap.add_argument('--sensors-only', action='store_true')
    ap.add_argument('--gpu', type=int, default=0)
    args = ap.parse_args()
    if args.inside:
        return inside()
    needed = ('container', 'network', 'image', 'cgroup', 'data', 'out', 'parent')
    if not all(getattr(args, name) for name in needed):
        ap.error(f"required: {', '.join(f'--{name}' for name in needed)}")
    return on_host(args)


if __name__ == '__main__':
    main()
