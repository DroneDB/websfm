#!/usr/bin/env python3
"""What one bench browser uses, and what the machine does meanwhile (Linux, standard library).

  sampler.py --profile <dir> [--out <file.jsonl>] [--sensors-only]
      one JSON line every 0.5 s until SIGTERM, or until the process that started it ends.
      The browser is the processes with `--user-data-dir=<dir>` on their command line, and
      their descendants: no other browser on the machine is counted.
      --sensors-only leaves the browser and its profile unread (all their fields null), so a
      timed run pays nothing for the sampling but a few sensor reads.

  sampler.py --probe [--window 10]
      one JSON object: load, CPU pressure, temperatures, and the processes that used the GPU
      during the window.

A value that cannot be read is null, never 0. GPU values come from NVML through ctypes; on a
computer without it, from what the kernel says of an AMD or Intel GPU (DrmGpu), whose memory
is mostly the computer's own: `vramSharedBytes`, a field of its own beside `vramBytes`.
"""
import argparse
import ctypes as C
import glob
import json
import os
import re
import signal
import sys
import threading
import time

INTERVAL = 0.5
NVML_SUCCESS, NVML_NOT_FOUND, NVML_INSUFFICIENT_SIZE = 0, 6, 7
NOT_AVAILABLE = 2**64 - 1
CARRY = 2  # seconds a GPU use without a newer sample still stands for


def read(path):
    try:
        with open(path, 'rb') as f:
            return f.read().decode('utf8', 'replace')
    except OSError:
        return None


def number(path, scale=1):
    text = read(path)
    try:
        return int(text) / scale
    except (TypeError, ValueError):
        return None


class ProcessInfo(C.Structure):
    _fields_ = [('pid', C.c_uint), ('mem', C.c_ulonglong), ('gi', C.c_uint), ('ci', C.c_uint)]


class UtilizationSample(C.Structure):
    _fields_ = [('pid', C.c_uint), ('ts', C.c_ulonglong), ('sm', C.c_uint), ('mem', C.c_uint),
                ('enc', C.c_uint), ('dec', C.c_uint)]


class UtilizationRates(C.Structure):
    _fields_ = [('gpu', C.c_uint), ('mem', C.c_uint)]


class Gpu:
    """One NVIDIA GPU. Every reading is None where NVML cannot give it."""

    def __init__(self, index=0):
        self.lib = None
        self.handle = C.c_void_p()
        try:
            lib = C.CDLL('libnvidia-ml.so.1')
            if lib.nvmlInit_v2() == NVML_SUCCESS and \
                    lib.nvmlDeviceGetHandleByIndex_v2(index, C.byref(self.handle)) == NVML_SUCCESS:
                self.lib = lib
        except (OSError, AttributeError):
            pass

    def _read(self, name, kind, *args):
        if not self.lib:
            return None
        out = kind()
        try:
            code = getattr(self.lib, name)(self.handle, *args, C.byref(out))
        except AttributeError:
            return None
        return out if code == NVML_SUCCESS else None

    def _value(self, name, kind, *args):
        out = self._read(name, kind, *args)
        return None if out is None else out.value

    def temperature(self):
        return self._value('nvmlDeviceGetTemperature', C.c_uint, 0)

    def clock_mhz(self):
        return self._value('nvmlDeviceGetClockInfo', C.c_uint, 0)

    def throttle(self):
        """The bit mask of the reasons that hold the clock down now."""
        return self._value('nvmlDeviceGetCurrentClocksThrottleReasons', C.c_ulonglong)

    def _array(self, name, kind, args):
        if not self.lib:
            return None
        size = 128
        for _ in range(3):
            count, items = C.c_uint(size), (kind * size)()
            try:
                code = getattr(self.lib, name)(self.handle, *args(count, items))
            except AttributeError:
                return None
            if code == NVML_SUCCESS:
                return items[:count.value]
            if code == NVML_NOT_FOUND:
                return []
            if code != NVML_INSUFFICIENT_SIZE:
                return None
            size = max(count.value, size) * 2
        return None

    def memory_by_pid(self):
        """pid -> bytes of video memory (None: in use, size unknown), from both process lists."""
        seen = {}
        for name in ('nvmlDeviceGetGraphicsRunningProcesses_v3', 'nvmlDeviceGetComputeRunningProcesses_v3'):
            items = self._array(name, ProcessInfo, lambda count, out: (C.byref(count), out))
            if items is None:
                return None
            for p in items:
                mem = None if p.mem == NOT_AVAILABLE else p.mem
                old = seen.get(p.pid, 0)
                seen[p.pid] = None if mem is None or old is None else max(old, mem)
        return seen

    def busy(self):
        """The share of the time the whole GPU works, in percent."""
        rates = self._read('nvmlDeviceGetUtilizationRates', UtilizationRates)
        return None if rates is None else rates.gpu

    def utilization(self, since_us):
        """The per-process utilization samples newer than `since_us`; none for an idle GPU,
        and also while the driver has taken no new sample of a busy one."""
        return self._array('nvmlDeviceGetProcessUtilization', UtilizationSample,
                           lambda count, out: (out, C.byref(count), C.c_ulonglong(since_us)))


class DrmGpu:
    """An AMD or Intel GPU as the kernel's drm drivers tell of it: what each process holds and
    how long its engines worked is in /proc/<pid>/fdinfo, once for each open device file."""
    UNIT = {'': 1, 'KiB': 2**10, 'MiB': 2**20, 'GiB': 2**30}
    # The regions that are the GPU's own; every other one is the computer's memory.
    OWN = re.compile(r'(vram|local)\d*')

    def __init__(self):
        cards = sorted(glob.glob('/sys/class/drm/card[0-9]'))
        self.card = cards[0] if cards else None
        self.engines = None  # (time, {(client, engine): ns}) of the last sample

    @staticmethod
    def parse(text):
        """One fdinfo of a drm device: (client, {region: bytes}, {engine: ns}), or None."""
        values = dict(line.split(':', 1) for line in text.splitlines() if ':' in line)
        if 'drm-client-id' not in values:
            return None
        client = (values.get('drm-pdev', '').strip(), values['drm-client-id'].strip())
        memory, engines = {}, {}
        # What a region really holds, by the newer name of the key and the older one.
        for kind in ('drm-memory-', 'drm-resident-'):
            for key, value in values.items():
                if key.startswith(kind):
                    n, _, unit = value.strip().partition(' ')
                    memory[key[len(kind):]] = int(n) * DrmGpu.UNIT[unit.strip()]
        for key, value in values.items():
            if key.startswith('drm-engine-') and value.strip().endswith(' ns'):
                engines[key[len('drm-engine-'):]] = int(value.split()[0])
        return client, memory, engines

    def clients(self, pids):
        """client -> (memory, engines) of these processes, each client once."""
        found = {}
        for pid in pids:
            try:
                fds = os.listdir(f'/proc/{pid}/fd')
            except OSError:
                continue
            for fd in fds:
                try:
                    if not os.readlink(f'/proc/{pid}/fd/{fd}').startswith('/dev/dri/'):
                        continue
                except OSError:
                    continue
                said = self.parse(read(f'/proc/{pid}/fdinfo/{fd}') or '')
                if said:
                    found[said[0]] = said[1:]
        return found

    def sample(self, pids, now):
        found = self.clients(pids)
        own = shared = 0
        engines = {}
        for client, (memory, times) in found.items():
            for region, size in memory.items():
                if self.OWN.fullmatch(region):
                    own += size
                else:
                    shared += size
            for name, ns in times.items():
                engines[(client, name)] = ns
        before, self.engines = self.engines, (now, engines)
        use = None
        if found and before and now > before[0]:
            busy = {}
            for (client, name), ns in engines.items():
                grown = ns - before[1].get((client, name), ns)
                busy[name] = busy.get(name, 0) + max(0, grown)
            use = min(100, round(max(busy.values(), default=0) / (now - before[0]) / 1e7))
        return {
            'vramBytes': own if found else None,
            'vramSharedBytes': shared if found else None,
            'gpuUtil': use,
        }

    def sensors(self):
        if not self.card:
            return {}
        temperature = glob.glob(f'{self.card}/device/hwmon/hwmon*/temp1_input')
        clock = glob.glob(f'{self.card}/device/hwmon/hwmon*/freq1_input')
        return {
            'gpuTempC': number(temperature[0], 1000) if temperature else None,
            'gpuMHz': number(clock[0], 1e6) if clock else number(f'{self.card}/gt_act_freq_mhz'),
            'gpuBusy': number(f'{self.card}/device/gpu_busy_percent'),
        }


def cpu_temperature():
    for hwmon in sorted(glob.glob('/sys/class/hwmon/hwmon*')):
        name = (read(f'{hwmon}/name') or '').strip()
        if name not in ('k10temp', 'coretemp', 'zenpower'):
            continue
        for label in sorted(glob.glob(f'{hwmon}/temp*_label')):
            if (read(label) or '').strip() in ('Tctl', 'Package id 0'):
                return number(label.replace('_label', '_input'), 1000)
        return number(f'{hwmon}/temp1_input', 1000)
    return None


def cpu_mhz():
    """The mean clock of all CPUs."""
    values = [number(p, 1000) for p in glob.glob('/sys/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_cur_freq')]
    values = [v for v in values if v is not None]
    return round(sum(values) / len(values), 1) if values else None


def stat_of(pid, hz=os.sysconf('SC_CLK_TCK')):
    text = read(f'/proc/{pid}/stat')
    if not text:
        return None
    f = text[text.rindex(')') + 2:].split()
    # utime + stime, and cutime + cstime: the CPU of the children this process has waited for.
    cpu = sum(int(x) for x in f[11:15]) / hz
    return {'state': f[0], 'ppid': int(f[1]), 'start': int(f[19]), 'cpu': cpu}


def has_argument(cmdline, argument):
    """Chrome rewrites some command lines into one string, so a space ends an argument too."""
    at = cmdline.find(argument)
    while at >= 0:
        before = cmdline[at - 1] if at else '\0'
        after = cmdline[at + len(argument):at + len(argument) + 1]
        if before in '\0 ' and after in ('', '\0', ' '):
            return True
        at = cmdline.find(argument, at + 1)
    return False


class Browser:
    """The processes of one browser profile, with totals that keep those that have ended."""

    def __init__(self, profile):
        self.argument = f'--user-data-dir={profile}'
        self.known = {}  # pid -> stat, plus 'io', as last seen
        self.retired_cpu = 0.0
        self.retired_io = 0
        self.cpu = None
        self.io = None
        self.util = None  # (time, percent) of the last known GPU use

    def is_root(self, pid):
        """Whether this process starts a tree that is counted."""
        return has_argument(read(f'/proc/{pid}/cmdline') or '', self.argument)

    def scan(self):
        """pid -> stat of every process of the browser that is there now."""
        stats = {}
        for d in os.listdir('/proc'):
            if d.isdigit():
                s = stat_of(d)
                if s:
                    stats[int(d)] = s
        roots = {p for p, k in self.known.items() if p in stats and stats[p]['start'] == k['start']}
        roots |= {p for p in stats if p not in roots and self.is_root(p)}
        children = {}
        for p, s in stats.items():
            children.setdefault(s['ppid'], []).append(p)
        mine, queue = {}, list(roots)
        while queue:
            p = queue.pop()
            if p not in mine:
                mine[p] = stats[p]
                queue += children.get(p, [])
        self._retire(mine)
        return mine

    def _retire(self, mine):
        """Keep what an ended process used. One that an ancestor of ours waited for is already
        in that ancestor's figures; only the others (the browser itself, orphans) are added."""
        def alive(pid):
            k = self.known.get(pid)
            return pid in mine and (k is None or k['start'] == mine[pid]['start'])

        for pid, k in self.known.items():
            if alive(pid):
                continue
            parent, hops = k['ppid'], 0
            while parent in self.known and not alive(parent) and hops < 100:
                parent, hops = self.known[parent]['ppid'], hops + 1
            if parent in self.known and alive(parent):
                continue
            self.retired_cpu += k['cpu']
            self.retired_io += k.get('io') or 0

    def gpu_use(self, mine, gpu, since_us, now):
        """The GPU use of these processes in percent. Without a new sample it is 0 only when
        the whole GPU says it is idle; else the last one stands for a while, then null."""
        samples = gpu.utilization(since_us)
        if samples is None:
            return None
        if not samples and gpu.busy() != 0:
            return self.util[1] if self.util and now - self.util[0] <= CARRY else None
        busy = {}
        for u in samples:
            if u.pid in mine:
                busy[u.pid] = max(busy.get(u.pid, 0), u.sm)
        self.util = (now, min(100, sum(busy.values())))
        return self.util[1]

    def sample(self, gpu, since_us):
        mine = self.scan()
        pss = anon = 0
        io = 0
        memory_ok = io_ok = True
        for pid, s in mine.items():
            old = self.known.get(pid)
            s['io'] = old['io'] if old and old['start'] == s['start'] else None
            if s['state'] == 'Z':
                io += s['io'] or 0
                continue
            rollup = read(f'/proc/{pid}/smaps_rollup')
            values = dict(line.split(':', 1) for line in (rollup or '').splitlines() if ':' in line)
            if 'Pss' in values and 'Pss_Anon' in values:
                pss += int(values['Pss'].split()[0]) * 1024
                anon += int(values['Pss_Anon'].split()[0]) * 1024
            elif self._running(pid):
                memory_ok = False
            counters = dict(line.split(': ', 1) for line in (read(f'/proc/{pid}/io') or '').splitlines())
            if 'write_bytes' in counters:
                s['io'] = int(counters['write_bytes'])
            elif self._running(pid):
                io_ok = False
            io += s['io'] or 0
        self.known = mine
        if mine or self.cpu is not None:
            total = sum(s['cpu'] for s in mine.values()) + self.retired_cpu
            self.cpu = max(total, self.cpu or 0)
            self.io = max(io + self.retired_io, self.io or 0)
        vram = util = None
        if mine:
            memory = gpu.memory_by_pid()
            if memory is not None:
                held = [memory[p] for p in mine if p in memory]
                vram = None if None in held else sum(held)
            util = self.gpu_use(mine, gpu, since_us, time.time())
        return {
            'pssBytes': pss if mine and memory_ok else None,
            'anonBytes': anon if mine and memory_ok else None,
            'cpuS': None if self.cpu is None else round(self.cpu, 2),
            'vramBytes': vram,
            'gpuUtil': util,
            'ioWriteBytes': self.io if io_ok else None,
        }

    @staticmethod
    def _running(pid):
        """Still there and not a zombie: what could not be read of it is missing, not gone."""
        s = stat_of(pid)
        return bool(s) and s['state'] not in 'ZX'


class DiskUse(threading.Thread):
    """The bytes the profile holds on disk, walked in the background: a large one takes a while."""

    def __init__(self, folder):
        super().__init__(daemon=True)
        self.folder = folder
        self.bytes = None
        self.start()

    def run(self):
        while True:
            self.bytes = self.walk()
            time.sleep(INTERVAL)

    def walk(self):
        if not os.path.isdir(self.folder):
            return None
        failed = []

        def error(e):
            if not isinstance(e, FileNotFoundError):
                failed.append(e)

        total = 0
        for folder, _, files in os.walk(self.folder, onerror=error):
            for name in files:
                try:
                    total += os.lstat(os.path.join(folder, name)).st_blocks * 512
                except FileNotFoundError:
                    pass
                except OSError as e:
                    failed.append(e)
        return None if failed else total


BROWSER_FIELDS = ('pssBytes', 'anonBytes', 'cpuS', 'vramBytes', 'gpuUtil', 'ioWriteBytes')


def sample_forever(args):
    gpu = Gpu(args.gpu)
    drm = None if gpu.lib else DrmGpu()
    browser = disk = None
    if not args.sensors_only:
        profile = os.path.abspath(args.profile)
        browser, disk = Browser(profile), DiskUse(profile)
    out = open(args.out, 'w') if args.out else sys.stdout
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda *_: stop.set())
    parent = os.getppid()
    last = next_at = time.time()
    while True:
        # A last line after the signal: the counters as they stand when the run has ended.
        final = stop.is_set() or os.getppid() != parent
        now = time.time()
        line = {'t': round(now * 1000)}
        line.update(browser.sample(gpu, int(last * 1e6)) if browser else dict.fromkeys(BROWSER_FIELDS))
        if drm and browser:
            line.update(drm.sample(browser.known, now))
        last = now
        line.update(
            profileBytes=disk.bytes if disk else None,
            gpuTempC=gpu.temperature(),
            cpuTempC=cpu_temperature(),
            cpuMHz=cpu_mhz(),
            throttle=gpu.throttle(),
            gpuMHz=gpu.clock_mhz(),
            gpuBusy=gpu.busy(),
        )
        if drm:
            line.update(drm.sensors())
        out.write(json.dumps(line) + '\n')
        out.flush()
        if final:
            return
        next_at = max(next_at + INTERVAL, time.time())
        stop.wait(max(0, next_at - time.time()))


# The mean load over the window from which a process counts as using the GPU, in percent: a
# desktop that redraws a clock or a terminal stays below 1, and goes on during a run anyway.
GPU_USE = 5


def gpu_users(readings):
    """{pid: name} of the processes whose load, as a mean over `readings`, is GPU_USE or more.
    A reading is {pid: percent}, the largest of its units in one interval."""
    total = {}
    for reading in readings:
        for pid, percent in reading.items():
            total[pid] = total.get(pid, 0) + percent
    return {
        pid: (read(f'/proc/{pid}/comm') or '?').strip()
        for pid, t in total.items()
        if t / len(readings) >= GPU_USE
    }


def probe(args):
    gpu = Gpu(args.gpu)
    readings = []
    readable = True
    since = int((time.time() - INTERVAL) * 1e6)
    end = time.time() + args.window
    while True:
        samples = gpu.utilization(since)
        since = int((time.time() - INTERVAL) * 1e6)
        if samples is None:
            readable = False
            break
        reading = {}
        for u in samples:
            reading[u.pid] = max(reading.get(u.pid, 0), u.sm, u.mem, u.enc, u.dec)
        readings.append(reading)
        if time.time() >= end:
            break
        time.sleep(INTERVAL)
    load = (read('/proc/loadavg') or '').split()
    pressure = dict(x.split('=') for x in (read('/proc/pressure/cpu') or '').split('\n')[0].split()[1:])
    print(json.dumps({
        'load1': float(load[0]) if load else None,
        'psiCpuSome10': float(pressure['avg10']) if 'avg10' in pressure else None,
        'cpuTempC': cpu_temperature(),
        'gpuTempC': gpu.temperature() if gpu.lib else DrmGpu().sensors().get('gpuTempC'),
        'gpuBusy': [{'pid': p, 'name': n} for p, n in sorted(gpu_users(readings).items())] if readable else None,
    }))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--profile')
    ap.add_argument('--out')
    ap.add_argument('--sensors-only', action='store_true')
    ap.add_argument('--probe', action='store_true')
    ap.add_argument('--window', type=float, default=10)
    ap.add_argument('--gpu', type=int, default=0)
    args = ap.parse_args()
    if args.probe:
        return probe(args)
    if not args.profile and not args.sensors_only:
        ap.error('--profile is required')
    return sample_forever(args)


if __name__ == '__main__':
    main()
