# Foreground reserve replay

This disposable Linux replay uses the real JobQueue and governor with a separate test resource. The pilot runs the existing exact allocation verifier and the pinned S5 native optimizer. The finite inputs are accepted with their original due times. An empty early queue probe can warm SQL, and the real claim and each engine independently enforce the actual due time.

The ordinary and reserve seats each have one pinned CPU and share a controller. Each seat hosts one verifier and one native executable within a combined 3 GiB address-space limit. They process independent pieces of a finite, locally idempotent obligation. One tenant can hold one admitted job. Foreground takes the reserve first. Only the qualified HEAVY input can borrow it. A pending foreground request closes admission to new loans immediately. A loan gets 20 ms to finish the already issued work after recall, with a 900 ms quiet-period watchdog. Those are signal thresholds. The seat stays charged until the old processes actually exit and their durable custody fence closes.

A clean stop keeps the same delivery attempt and commits the consecutive exact prefix before resuming at its next cursor. A controller crash follows ordinary expired delivery recovery. PID birth, kernel exit, the custody file and the matching lease token gate the physical handback. The explicit death probes use a disposable loopback database and a real Linux SIGSTOP at the native MILP boundary. The governor policy for other workloads keeps its existing non-preemptive admission and lease paths.

## Reproduce

Use the frozen origin/main revision in the evidence configuration. From that checkout, apply the prototype patch and install the locked dependencies. Run from finnor-os with Node v22.22.3 and a Python 3.12.16 executable with NumPy 2.3.3 and SciPy 1.16.2. The measured environment provided CPUs 0, 1 and 2, PostgreSQL 18.4 through the locked embedded-postgres package, and Python matplotlib for chart generation. Extract the original foreground-reserve evidence archive into a directory called prior-receipts. Give the replay an unused output directory.

```sh
taskset -c 0 node --import=tsx scripts/compute-lending/resident-replay.mts \
  /path/to/prior-receipts /path/to/replay /path/to/python \
  bursts-1,bursts-2,slow-1,crash-1,guard:slow-1,physical-slow,physical-crash,unloaned:bursts-1,unloaned:bursts-2,unloaned:slow-1,unloaned:crash-1
python3 scripts/compute-lending/compare-resident.py \
  /path/to/prior-receipts /path/to/replay/*/candidate.json \
  --curves /path/to/curves.csv --job-ledger /path/to/completions.csv > /path/to/scores.json
python3 scripts/compute-lending/summarize-handback.py \
  /path/to/replay/physical-slow/proof.json /path/to/replay/physical-crash/proof.json > /path/to/handback.json
python3 scripts/compute-lending/plot-resident.py \
  /path/to/scores.json /path/to/curves.csv /path/to/completions.csv /path/to/handback.json /path/to/curves.pdf
```

The held-slot measure begins with the first actual command start and ends at the last command return or physical exit in the batch. Pending commands retain the seat between stages. The comparison also reports a command-only sensitivity, which treats all gaps between engine commands as unused. CPU usage and startup, controller IPC, durable checkpoints, lease traffic and dropped work have separate measurements. The warm control uses the same pinned engines with the foreground loan disabled.
