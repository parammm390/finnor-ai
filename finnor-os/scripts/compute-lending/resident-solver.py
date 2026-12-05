"""Bounded replay adapter for the pinned S5 executable.

Each command runs the original solver source fresh in its own globals. Only the
pinned interpreter and library imports stay resident across commands.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import resource
import sys
import socket
import signal
import time

import numpy
import scipy
import scipy.optimize
import scipy.sparse

fixture, source, expected_sha, *relay_args = sys.argv[1:]
source_bytes = Path(source).read_bytes()
if hashlib.sha256(source_bytes).hexdigest() != expected_sha:
    raise ValueError("S5 executable changed after admission")
script = compile(source_bytes, source, "exec")
units = json.loads(Path(fixture).read_text())["units"]
solver_inputs = [unit["input"].encode() if unit["workload"] == "solve" else None for unit in units]
wire_input = sys.stdin
wire_output = sys.stdout
relay = socket.socket(socket.AF_INET, socket.SOCK_STREAM) if relay_args else None
if relay:
    relay.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    relay.connect(("127.0.0.1", int(relay_args[0])))


def reply(**record):
    print(json.dumps(record, separators=(",", ":"), allow_nan=False), file=wire_output, flush=True)


reply(kind="ready", pid=os.getpid(), at=str(time.monotonic_ns()), cumulativeCpuNs=str(time.process_time_ns()),
      rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024)
for line in wire_input:
    if len(line) > 8192:
        raise ValueError("S5 dispatch exceeds its bound")
    command = json.loads(line)
    data = solver_inputs[command["index"]]
    if data is None:
        raise ValueError("S5 dispatch requested an unrelated workload")
    ticket = command["ticket"]
    if "notBeforeNs" in command:
        release_ns = int(command["notBeforeNs"])
        remaining_ns = release_ns - time.monotonic_ns()
        while remaining_ns > 0:
            time.sleep(remaining_ns / 1e9)
            remaining_ns = release_ns - time.monotonic_ns()
    if time.time_ns() // 1_000_000 >= command["deadline"]:
        reply(kind="expired", ticket=ticket)
        continue
    output = io.StringIO()
    cpu_start = time.process_time_ns()
    reply(kind="start", ticket=ticket, at=str(time.monotonic_ns()))
    try:
        sys.stdin = io.TextIOWrapper(io.BytesIO(data))
        sys.stdout = output
        original_milp = scipy.optimize.milp
        if command.get("pauseAtMilp"):
            def paused(*args, **kwargs):
                reply(kind="fault_boundary", ticket=ticket, at=str(time.monotonic_ns()),
                      cpuNs=str(time.process_time_ns() - cpu_start))
                os.kill(os.getpid(), signal.SIGSTOP)
                return original_milp(*args, **kwargs)
            scipy.optimize.milp = paused
        try:
            exec(script, {"__name__": "__main__", "__file__": source})
        finally:
            scipy.optimize.milp = original_milp
        result = json.loads(output.getvalue())
        if result["status"] != "OPTIMAL_NUMERICAL":
            raise RuntimeError(result["termination"])
        relay_bytes = 0
        if relay and command.get("checkerTicket"):
            message = (relay_args[1] + " " + json.dumps({"ticket": command["checkerTicket"], "index": command["index"],
                                      "deadline": command["deadline"], "vector": result["vector"]},
                                     separators=(",", ":"), allow_nan=False) + "\n").encode()
            relay.sendall(message)
            relay_bytes = len(message)
        reply(kind="result", ticket=ticket, at=str(time.monotonic_ns()), relayBytes=relay_bytes,
              cpuNs=str(time.process_time_ns() - cpu_start), rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024)
    except (ValueError, RuntimeError) as error:
        reply(kind="error", ticket=ticket, at=str(time.monotonic_ns()), error=str(error))
    finally:
        sys.stdin = wire_input
        sys.stdout = wire_output

if relay:
    relay.close()
reply(kind="totals", pid=os.getpid(), at=str(time.monotonic_ns()), cumulativeCpuNs=str(time.process_time_ns()),
      rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024)
