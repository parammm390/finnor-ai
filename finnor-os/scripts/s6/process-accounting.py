"""Capture process-family CPU and I/O. Darwin uses mach resource counters."""
import ctypes
import json
import os
import sys


if sys.platform == "darwin":
    LIB = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    LIB.proc_listchildpids.argtypes = (ctypes.c_int, ctypes.c_void_p, ctypes.c_int)
    LIB.proc_pid_rusage.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_void_p)

    class MachTimebase(ctypes.Structure):
        _fields_ = (("numerator", ctypes.c_uint32), ("denominator", ctypes.c_uint32))

    SYSTEM = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
    SYSTEM.mach_timebase_info.argtypes = (ctypes.POINTER(MachTimebase),)
    timebase = MachTimebase()
    if SYSTEM.mach_timebase_info(ctypes.byref(timebase)) != 0 or not timebase.denominator:
        raise RuntimeError("Cannot determine Mach CPU time units")

    def usage(pid):
        data = (ctypes.c_uint64 * 39)()
        if LIB.proc_pid_rusage(pid, 4, ctypes.byref(data)) != 0:
            return None
        cpu_ticks = data[2] + data[3] + data[12] + data[13]
        return {
            "rssBytes": data[8], "footprintBytes": data[9],
            "cpuUs": cpu_ticks * timebase.numerator // (1000 * timebase.denominator),
            "readBytes": data[18], "writeBytes": data[19], "logicalWrites": data[29],
        }

    def children(pid):
        pids = (ctypes.c_int * 4096)()
        count = LIB.proc_listchildpids(pid, pids, ctypes.sizeof(pids))
        if count < 0 or count >= len(pids):
            raise RuntimeError(f"Cannot enumerate children of {pid}")
        return list(pids[:count])

else:
    CLOCK = os.sysconf("SC_CLK_TCK")
    PAGE = os.sysconf("SC_PAGE_SIZE")

    def usage(pid):
        try:
            with open(f"/proc/{pid}/stat") as file:
                fields = file.read().rsplit(")", 1)[1].split()
            with open(f"/proc/{pid}/io") as file:
                info = {key: int(value) for key, value in (line.split(":", 1) for line in file)}
        except FileNotFoundError:
            return None
        return {
            "rssBytes": int(fields[21]) * PAGE,
            "footprintBytes": 0,
            "cpuUs": sum(int(fields[i]) for i in (11, 12, 13, 14)) * 1000000 // CLOCK,
            "readBytes": info["read_bytes"], "writeBytes": info["write_bytes"],
            "logicalWrites": info["wchar"],
        }

    def children(pid):
        found = set()
        try:
            for thread in os.listdir(f"/proc/{pid}/task"):
                try:
                    with open(f"/proc/{pid}/task/{thread}/children") as file:
                        found.update(map(int, file.read().split()))
                except FileNotFoundError:
                    continue
        except FileNotFoundError:
            pass
        return list(found)


def snapshot(pid):
    pending, seen, result = [pid], set(), {}
    while pending:
        current = pending.pop()
        if current in seen:
            continue
        seen.add(current)
        measured = usage(current)
        if measured is not None:
            result[current] = measured
            pending.extend(children(current))
    return result


def totals(processes):
    keys = ("rssBytes", "footprintBytes", "cpuUs", "readBytes", "writeBytes", "logicalWrites")
    return {key: sum(row[key] for row in processes.values()) for key in keys}


if __name__ == "__main__":
    print(json.dumps([totals(snapshot(int(pid))) for pid in sys.argv[1:]]))
