#!/usr/bin/env python3
"""What one bench browser uses on Windows (standard library and nvidia-smi).

  sampler.py --profile <dir> --out <file.jsonl> --stop-file <file> [--gpu nvidia|amd]
             [--sensors-only] [--keep-awake]
      one JSON line every 0.5 s until the stop file appears, or until the process that
      started it ends. The browser is the chrome.exe processes with `<dir>` as their
      --user-data-dir, and their descendants: no other browser is counted.
      --sensors-only leaves the browser and its profile unread (all their fields null).
      --keep-awake asks Windows, for as long as this process lives, not to sleep.

The fields are those of ../../campaign/sampler.py. A value that Windows cannot give is
null, never 0:
  pssBytes      null: Windows has no proportional set size
  anonBytes     the private working set, which is what of the anonymous memory is resident
  ioWriteBytes  all bytes the processes wrote, to pipes and devices too: not the Linux count
  cpuTempC      null: it needs a vendor's driver
  gpuTempC, gpuMHz, throttle   of the NVIDIA GPU, by nvidia-smi, only with --gpu nvidia
                (asking it wakes that GPU)
Beside them: workingSetBytes (shared pages counted once in each process), vramSharedBytes
(GPU memory taken from the RAM) and gpus, the same per adapter.
"""
import argparse
import ctypes as C
import json
import os
import re
import subprocess
import threading
import time

INTERVAL = 0.5
FIRST_ANSWER = 15  # seconds nvidia-smi may take for its first line
BROWSER_FIELDS = ('pssBytes', 'anonBytes', 'cpuS', 'vramBytes', 'gpuUtil', 'ioWriteBytes',
                  'workingSetBytes', 'vramSharedBytes', 'gpus')
VENDORS = {0x10DE: 'nvidia', 0x1002: 'amd', 0x8086: 'intel'}
INSTANCE = re.compile(r'^pid_(\d+)_luid_0x([0-9A-Fa-f]+)_0x([0-9A-Fa-f]+)_phys_\d+(?:_eng_(\d+))?')


# ── pure ──

def parse_instance(name):
    """A GPU counter's instance → (pid, (luid high, luid low), engine or None), or None."""
    m = INSTANCE.match(name)
    if not m:
        return None
    pid, high, low, engine = m.groups()
    return int(pid), (int(high, 16), int(low, 16)), None if engine is None else int(engine)


def engine_use(items, pids=None):
    """luid -> percent of its busiest engine, from the engine counters' (name, value); only
    of `pids` when they are given."""
    engines = {}
    for name, value in items:
        parsed = parse_instance(name)
        if parsed and parsed[2] is not None and (pids is None or parsed[0] in pids):
            key = parsed[1], parsed[2]
            engines[key] = engines.get(key, 0) + value
    out = {}
    for (luid, _), value in engines.items():
        out[luid] = min(100, max(out.get(luid, 0), value))
    return out


def memory_use(items, pids):
    """luid -> bytes the processes `pids` hold, from a memory counter's (name, value)."""
    out = {}
    for name, value in items:
        parsed = parse_instance(name)
        if parsed and parsed[0] in pids:
            out[parsed[1]] = out.get(parsed[1], 0) + value
    return out


def over_adapters(use, names, total):
    """`total` of a counter's values on the named adapters. 0 is a reading: no value read, no
    adapter known, or values on unknown ones only are None."""
    values = [v for luid, v in use.items() if luid in names]
    return total(values) if values else None


def profile_of(command_line):
    """The value of a browser's --user-data-dir, or None."""
    words = [w.replace('"', '') for w in re.findall(r'(?:[^\s"]|"[^"]*"?)+', command_line)]
    values = [w.split('=', 1)[1] for w in words if w.startswith('--user-data-dir=')]
    return values[-1] if values else None


def descendants(processes, roots):
    """The roots and their descendants. processes: pid -> (parent pid, creation time). Windows
    reuses ids, so a child older than its parent is not that process's child."""
    children = {}
    for pid, (parent, start) in processes.items():
        if parent in processes and start >= processes[parent][1]:
            children.setdefault(parent, []).append(pid)
    mine, queue = set(), [p for p in roots if p in processes]
    while queue:
        pid = queue.pop()
        if pid not in mine:
            mine.add(pid)
            queue += children.get(pid, [])
    return mine


def started_by(name, processes):
    """How many of `processes` (pid -> (parent pid, exe name)) a program called `name` started;
    None when it does not run."""
    parents = {pid for pid, (_, exe) in processes.items() if exe == name}
    return None if not parents else sum(parent in parents for parent, _ in processes.values())


class Totals:
    """Counters over all processes of the browser, those that have ended included."""

    def __init__(self):
        self.known = {}  # (pid, start) -> (cpu seconds, bytes written)
        self.ended = [0.0, 0]
        self.seen = False

    def add(self, now):
        """now: (pid, start) -> (cpu seconds or None, bytes written or None) → the totals."""
        for key, (cpu, io) in self.known.items():
            if key not in now:
                self.ended[0] += cpu or 0
                self.ended[1] += io or 0
        self.known = now
        self.seen = self.seen or bool(now)
        if not self.seen:
            return None, None
        cpu = [v[0] for v in now.values()]
        io = [v[1] for v in now.values()]
        return (None if None in cpu else self.ended[0] + sum(cpu),
                None if None in io else self.ended[1] + sum(io))


# ── Windows ──

class ProcessEntry(C.Structure):
    _fields_ = [('size', C.c_uint32), ('usage', C.c_uint32), ('pid', C.c_uint32), ('heap', C.c_size_t),
                ('module', C.c_uint32), ('threads', C.c_uint32), ('parent', C.c_uint32),
                ('priority', C.c_long), ('flags', C.c_uint32), ('exe', C.c_wchar * 260)]


class MemoryCounters(C.Structure):
    """PROCESS_MEMORY_COUNTERS_EX2 (Windows 11)."""
    _fields_ = [('cb', C.c_uint32), ('faults', C.c_uint32)] + [
        (n, C.c_size_t) for n in ('peakWs', 'ws', 'qppp', 'qpp', 'qpnpp', 'qnpp', 'pagefile',
                                  'peakPagefile', 'private', 'privateWs')] + [('sharedCommit', C.c_uint64)]


class IoCounters(C.Structure):
    _fields_ = [(n, C.c_uint64) for n in ('reads', 'writes', 'others', 'readBytes', 'writeBytes', 'otherBytes')]


class UnicodeString(C.Structure):
    _fields_ = [('length', C.c_uint16), ('maximum', C.c_uint16), ('buffer', C.c_void_p)]


class MemoryStatus(C.Structure):
    _fields_ = [('length', C.c_uint32), ('load', C.c_uint32)] + [
        (n, C.c_uint64) for n in ('total', 'free', 'pageTotal', 'pageFree', 'virtualTotal', 'virtualFree', 'extended')]


class Windows:
    QUERY_LIMITED = 0x1000

    def __init__(self):
        k = self.kernel = C.WinDLL('kernel32', use_last_error=True)
        k.OpenProcess.restype = k.CreateToolhelp32Snapshot.restype = C.c_void_p
        k.CloseHandle.argtypes = [C.c_void_p]
        k.Process32FirstW.argtypes = k.Process32NextW.argtypes = [C.c_void_p, C.c_void_p]
        k.GetProcessTimes.argtypes = [C.c_void_p] * 5
        k.GetProcessIoCounters.argtypes = [C.c_void_p, C.c_void_p]
        k.K32GetProcessMemoryInfo.argtypes = [C.c_void_p, C.c_void_p, C.c_uint32]
        k.GetExitCodeProcess.argtypes = [C.c_void_p, C.c_void_p]
        self.ntdll = C.WinDLL('ntdll')
        self.ntdll.NtQueryInformationProcess.argtypes = [C.c_void_p, C.c_int, C.c_void_p, C.c_uint32, C.c_void_p]

    def keep_awake(self):
        """Holds while this thread lives; no sleep setting is changed."""
        ES_CONTINUOUS, ES_SYSTEM_REQUIRED = 0x80000000, 0x00000001
        return bool(self.kernel.SetThreadExecutionState(C.c_uint32(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)))

    def free_ram(self):
        status = MemoryStatus(length=C.sizeof(MemoryStatus))
        return status.free if self.kernel.GlobalMemoryStatusEx(C.byref(status)) else None

    def running(self, pid):
        handle = self.kernel.OpenProcess(self.QUERY_LIMITED, False, pid)
        if not handle:
            return False
        code = C.c_uint32()
        ok = self.kernel.GetExitCodeProcess(handle, C.byref(code))
        self.kernel.CloseHandle(handle)
        return bool(ok) and code.value == 259

    def processes(self):
        """pid -> (parent pid, exe name)."""
        snapshot = self.kernel.CreateToolhelp32Snapshot(2, 0)
        entry = ProcessEntry(size=C.sizeof(ProcessEntry))
        out = {}
        more = self.kernel.Process32FirstW(snapshot, C.byref(entry))
        while more:
            out[entry.pid] = (entry.parent, entry.exe.lower())
            more = self.kernel.Process32NextW(snapshot, C.byref(entry))
        self.kernel.CloseHandle(snapshot)
        return out

    def open(self, pid):
        return self.kernel.OpenProcess(self.QUERY_LIMITED, False, pid)

    def close(self, handle):
        self.kernel.CloseHandle(handle)

    def times(self, handle):
        """(creation time, CPU seconds) or None."""
        created, ended, kernel, user = (C.c_uint64() for _ in range(4))
        if not self.kernel.GetProcessTimes(handle, C.byref(created), C.byref(ended), C.byref(kernel), C.byref(user)):
            return None
        return created.value, (kernel.value + user.value) / 1e7

    def command_line(self, handle):
        size = C.c_uint32()
        self.ntdll.NtQueryInformationProcess(handle, 60, None, 0, C.byref(size))
        if not size.value:
            return ''
        buffer = C.create_string_buffer(size.value)
        if self.ntdll.NtQueryInformationProcess(handle, 60, buffer, size.value, C.byref(size)) != 0:
            return ''
        text = UnicodeString.from_buffer(buffer)
        return C.wstring_at(text.buffer, text.length // 2) if text.buffer else ''

    def memory(self, handle):
        """(working set, private working set) or None."""
        counters = MemoryCounters(cb=C.sizeof(MemoryCounters))
        if not self.kernel.K32GetProcessMemoryInfo(handle, C.byref(counters), counters.cb):
            return None
        return counters.ws, counters.privateWs

    def written(self, handle):
        counters = IoCounters()
        return counters.writeBytes if self.kernel.GetProcessIoCounters(handle, C.byref(counters)) else None


class CounterValue(C.Structure):
    class Value(C.Union):
        _fields_ = [('large', C.c_longlong), ('double', C.c_double)]

    _fields_ = [('status', C.c_uint32), ('value', Value)]


class CounterItem(C.Structure):
    _fields_ = [('name', C.c_wchar_p), ('data', CounterValue)]


class Counters:
    """Performance counters by their English paths: the names of Windows are localized."""
    PATHS = {
        'dedicated': r'\GPU Process Memory(*)\Dedicated Usage',
        'shared': r'\GPU Process Memory(*)\Shared Usage',
        'engines': r'\GPU Engine(*)\Utilization Percentage',
        'performance': r'\Processor Information(_Total)\% Processor Performance',
        'frequency': r'\Processor Information(_Total)\Processor Frequency',
    }
    DOUBLE, NO_CAP, MORE_DATA = 0x200, 0x8000, 0x800007D2

    def __init__(self):
        self.pdh = C.WinDLL('pdh')
        self.pdh.PdhCollectQueryData.argtypes = [C.c_void_p]
        self.pdh.PdhAddEnglishCounterW.argtypes = [C.c_void_p, C.c_wchar_p, C.c_void_p, C.c_void_p]
        self.pdh.PdhGetFormattedCounterArrayW.argtypes = [C.c_void_p, C.c_uint32, C.c_void_p, C.c_void_p, C.c_void_p]
        self.query = C.c_void_p()
        self.handles = {}
        if self.pdh.PdhOpenQueryW(None, None, C.byref(self.query)) == 0:
            for key, path in self.PATHS.items():
                handle = C.c_void_p()
                if self.pdh.PdhAddEnglishCounterW(self.query, path, None, C.byref(handle)) == 0:
                    self.handles[key] = handle
        self.collect()

    def collect(self):
        self.pdh.PdhCollectQueryData(self.query)

    def read(self, key):
        """[(instance, value)] of a counter, or None when it cannot be read."""
        handle = self.handles.get(key)
        if handle is None:
            return None
        flags = self.DOUBLE | self.NO_CAP
        for _ in range(5):
            # The size is asked anew each time: instances come and go between the two calls.
            size, count = C.c_uint32(), C.c_uint32()
            code = self.pdh.PdhGetFormattedCounterArrayW(handle, flags, C.byref(size), C.byref(count), None)
            if code == 0:
                return []  # no instance at all
            if code & 0xFFFFFFFF != self.MORE_DATA:
                return None
            buffer = C.create_string_buffer(size.value)
            code = self.pdh.PdhGetFormattedCounterArrayW(handle, flags, C.byref(size), C.byref(count), buffer)
            if code == 0:
                items = C.cast(buffer, C.POINTER(CounterItem))
                # 0 and 1: valid data, new data. A rate of a new instance has no value yet.
                return [(items[i].name, items[i].data.value.double) for i in range(count.value)
                        if items[i].data.status in (0, 1)]
        return None


class AdapterDesc(C.Structure):
    _fields_ = [('description', C.c_wchar * 128), ('vendor', C.c_uint32), ('device', C.c_uint32),
                ('subsystem', C.c_uint32), ('revision', C.c_uint32), ('dedicatedVideo', C.c_size_t),
                ('dedicatedSystem', C.c_size_t), ('sharedSystem', C.c_size_t),
                ('luidLow', C.c_uint32), ('luidHigh', C.c_int32), ('flags', C.c_uint32)]


def adapters():
    """luid -> (vendor, description) of the hardware adapters, by DXGI."""
    dxgi = C.WinDLL('dxgi')
    iid = (C.c_byte * 16).from_buffer_copy(
        bytes.fromhex('78ae0a776ff2ba4da829253c83d1b387'))  # IID_IDXGIFactory1
    factory = C.c_void_p()
    if dxgi.CreateDXGIFactory1(C.byref(iid), C.byref(factory)) != 0:
        return {}

    def method(obj, index, *argtypes):
        table = C.cast(obj, C.POINTER(C.POINTER(C.c_void_p)))[0]
        return C.WINFUNCTYPE(C.c_long, C.c_void_p, *argtypes)(table[index])

    out = {}
    for i in range(16):
        adapter = C.c_void_p()
        if method(factory, 12, C.c_uint32, C.c_void_p)(factory, i, C.byref(adapter)) != 0:  # EnumAdapters1
            break
        desc = AdapterDesc()
        if method(adapter, 10, C.c_void_p)(adapter, C.byref(desc)) == 0 and not desc.flags & 2:  # GetDesc1, software
            out[(desc.luidHigh & 0xFFFFFFFF, desc.luidLow)] = (
                VENDORS.get(desc.vendor, hex(desc.vendor)), desc.description)
        method(adapter, 2)(adapter)  # Release
    method(factory, 2)(factory)
    return out


class NvidiaSmi(threading.Thread):
    """Temperature, clock, clock event reasons and use of the NVIDIA GPU, read in a loop."""
    QUERY = 'temperature.gpu,clocks.current.graphics,clocks_event_reasons.active,utilization.gpu'

    def __init__(self):
        super().__init__(daemon=True)
        self.values = self.unknown = dict.fromkeys(('gpuTempC', 'gpuMHz', 'throttle', 'gpuBusy'))
        self.answered = threading.Event()  # or it has ended
        try:
            self.process = subprocess.Popen(
                ['nvidia-smi', f'--query-gpu={self.QUERY}', '--format=csv,noheader,nounits', '-i', '0',
                 '-lms', str(int(INTERVAL * 1000))],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, creationflags=0x08000000)
        except OSError:
            self.process = None
            self.answered.set()
        else:
            self.start()

    def run(self):
        for line in self.process.stdout:
            self.values = parse_nvidia(line)
            self.answered.set()
        self.values = self.unknown  # it ended: its last line says nothing about the time after
        self.answered.set()

    def stop(self):
        if self.process:
            self.process.kill()


def parse_nvidia(line):
    """One line of nvidia-smi's CSV → the fields; null for what it does not give."""
    def number(text, read=float):
        try:
            return round(read(text))
        except (ValueError, OverflowError):
            return None

    cells = [c.strip() for c in line.split(',')]
    cells += [''] * (4 - len(cells))
    return {'gpuTempC': number(cells[0]), 'gpuMHz': number(cells[1]),
            'throttle': number(cells[2], lambda t: int(t, 16)), 'gpuBusy': number(cells[3])}


class Browser:
    """The processes of one browser profile."""

    def __init__(self, windows, profile):
        self.windows = windows
        self.profile = profile.replace('/', '\\').lower()
        self.known = {}  # pid -> creation time, of those found before
        self.totals = Totals()

    def is_mine(self, command_line):
        return (profile_of(command_line) or '').replace('/', '\\').lower() == self.profile

    def mine(self):
        """pid -> (creation time, handle) of the browser's processes; the caller closes."""
        listed = self.windows.processes()
        opened, tree, roots = {}, {}, []
        for pid, (parent, exe) in listed.items():
            handle = self.windows.open(pid)
            if not handle:
                continue
            times = self.windows.times(handle)
            if not times:
                self.windows.close(handle)
                continue
            start, cpu = times
            opened[pid] = (start, cpu, handle)
            tree[pid] = (parent, start)
            if self.known.get(pid) == start:
                roots.append(pid)
            elif exe == 'chrome.exe' and self.is_mine(self.windows.command_line(handle)):
                roots.append(pid)
        mine = descendants(tree, roots)
        out = {}
        for pid, (start, cpu, handle) in opened.items():
            if pid in mine:
                out[pid] = (start, cpu, handle)
            else:
                self.windows.close(handle)
        self.known = {pid: start for pid, (start, _, _) in out.items()}
        return out

    def sample(self, read, names):
        """read: the counters of this collection, by key."""
        mine = self.mine()
        working = private = 0
        memory_ok = True
        now = {}
        for pid, (start, cpu, handle) in mine.items():
            memory = self.windows.memory(handle)
            if memory:
                working += memory[0]
                private += memory[1]
            else:
                memory_ok = False
            now[(pid, start)] = (cpu, self.windows.written(handle))
            self.windows.close(handle)
        cpu, io = self.totals.add(now)
        out = dict.fromkeys(BROWSER_FIELDS)
        out.update(cpuS=None if cpu is None else round(cpu, 2), ioWriteBytes=io)
        if not mine:
            return out
        if memory_ok:
            out.update(anonBytes=private, workingSetBytes=working)
        pids = set(mine)
        gpus = {}
        for key, counter in (('vramBytes', 'dedicated'), ('vramSharedBytes', 'shared'), ('gpuUtil', 'engines')):
            items = read[counter]
            if items is None:
                continue
            engines = counter == 'engines'
            use = engine_use(items, pids) if engines else memory_use(items, pids)
            for luid, value in use.items():
                if luid in names:
                    gpus.setdefault(names[luid][0], {})[key] = round(value, 1) if engines else round(value)
            value = over_adapters(use, names, max if engines else sum)
            out[key] = value if value is None else round(value, 1) if engines else round(value)
        out['gpus'] = gpus or None
        return out


class DiskUse(threading.Thread):
    """The bytes of the files of the profile, walked in the background."""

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
        total = 0
        for folder, _, files in os.walk(self.folder):
            for name in files:
                try:
                    total += os.stat(os.path.join(folder, name)).st_size
                except OSError:
                    pass  # deleted meanwhile
        return total


def sample_forever(args):
    windows = Windows()
    if args.keep_awake and not windows.keep_awake():
        print('== laptop: Windows did not take the request to stay awake', flush=True)
    counters = Counters()
    names = adapters()
    nvidia = NvidiaSmi() if args.gpu == 'nvidia' else None
    chosen = next((luid for luid, (vendor, _) in names.items() if vendor == args.gpu), None)
    browser = disk = None
    if not args.sensors_only:
        profile = os.path.abspath(args.profile)
        browser, disk = Browser(windows, profile), DiskUse(profile)
    parent = os.getppid()
    # A first line without the GPU's state would leave the whole run without a word on heat.
    if nvidia and not nvidia.answered.wait(FIRST_ANSWER):
        print('== laptop: nvidia-smi does not answer', flush=True)
    next_at = time.time()
    with open(args.out, 'w', encoding='utf8') as out:
        while True:
            # A last line after the stop: the counters as they stand when the run has ended.
            final = os.path.exists(args.stop_file) or not windows.running(parent)
            counters.collect()
            read = {key: counters.read(key) for key in counters.PATHS}
            line = {'t': round(time.time() * 1000)}
            line.update(browser.sample(read, names) if browser else dict.fromkeys(BROWSER_FIELDS))
            frequency, performance, engines = (read[k] for k in ('frequency', 'performance', 'engines'))
            clock = {
                'cpuMHz': round(frequency[0][1] * performance[0][1] / 100) if frequency and performance else None,
                'gpuTempC': None, 'gpuMHz': None, 'throttle': None,
                'gpuBusy': over_adapters(engine_use(engines or []), {chosen}, lambda v: round(v[0], 1)),
            }
            if nvidia:
                clock.update(nvidia.values)
            line.update(profileBytes=disk.bytes if disk else None, cpuTempC=None,
                        freeRamBytes=windows.free_ram(), **clock)
            if args.owner:
                line['ownerPrograms'] = started_by(args.owner.lower(), windows.processes())
            out.write(json.dumps(line) + '\n')
            out.flush()
            if final:
                break
            next_at = max(next_at + INTERVAL, time.time())
            time.sleep(max(0, next_at - time.time()))
    if nvidia:
        nvidia.stop()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--profile', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--stop-file', required=True)
    ap.add_argument('--gpu', choices=('nvidia', 'amd', 'intel'), default='nvidia')
    ap.add_argument('--owner', help="a program of the owner's: how many programs it has at work")
    ap.add_argument('--sensors-only', action='store_true')
    ap.add_argument('--keep-awake', action='store_true')
    sample_forever(ap.parse_args())


if __name__ == '__main__':
    main()
