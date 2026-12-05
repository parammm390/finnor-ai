"""Observe actual process exit through pidfd for a local isolated replay."""
import json
import os
from pathlib import Path
import select
import signal
import sys
import time


def identity(pid):
    try:
        line = Path(f"/proc/{pid}/stat").read_text()
        return line[line.rfind(")") + 2:].split()
    except FileNotFoundError:
        return None


for process in json.loads(sys.argv[1]):
    pid = process["pid"]
    try:
        fd = os.pidfd_open(pid)
    except ProcessLookupError:
        continue
    try:
        state = identity(pid)
        if not state or state[0] == "Z" or state[19] != process["birth"]:
            continue
        sent = time.monotonic_ns()
        signal.pidfd_send_signal(fd, signal.SIGKILL)
        watcher = select.poll()
        watcher.register(fd, select.POLLIN)
        if not watcher.poll(4000):
            raise RuntimeError("Physical process exit could not be established")
        print(json.dumps({"kind": "kernel_exit", "pid": pid, "signalAtNs": str(sent),
                          "exitObservedNs": str(time.monotonic_ns()),
                          "oldState": state[0], "oldCpuTicks": int(state[11]) + int(state[12]),
                          "cpuTicksPerSecond": os.sysconf("SC_CLK_TCK")}), flush=True)
    finally:
        os.close(fd)

print(json.dumps({"kind": "reaper_cpu", "cumulativeCpuNs": str(time.process_time_ns())}), flush=True)
