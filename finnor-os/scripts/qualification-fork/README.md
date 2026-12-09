# Disposable delegated Work qualification

From `finnor-os` on Linux, install the repository dependencies and use Node 22,
Python 3, a C compiler, and GNU coreutils. The launcher owns a temporary
PostgreSQL cluster from the pinned embedded distribution and binds its HTTP
fixtures to loopback. Run as a non-root user.

```sh
python3 scripts/qualification-fork/qualify.py --out ../qualification-results
python3 scripts/qualification-fork/qualify.py --verify-only \
  --cases scripts/qualification-fork/held-out.json --out ../qualification-held-out
node --import=tsx --test scripts/qualification-fork/controls.test.mts
```

The scored command requires matching verified results and at most 1/100 of the
unforked batch CPU. A successful phase exit also requires its evidence files.
The launcher writes the available evidence on failure. `--verify-only`
requires matching verified results and reports CPU without applying the ratio
gate. `--reverse` swaps the measurement order. Both modes use one compiled
runtime image per invocation. `--runtime source` loads the same original
handlers through tsx in each process.

## What runs

A signed employee saves a delegated Objective against the sourcing workbook
fixture. The original worker consumes the source revision, compiles one
non-binding indication, and reserves one action. The signed approval route
rejects a different effect hash, missing typed confirmation, and the private
action request from the peer. It approves the exact effect. PostgreSQL retains
both source versions, the exact cell citation, the original authority decision,
and the Objective's original 60-second deadline. The fixture keeps the
exclusivity evidence hold.

Both modes start with the same registered, approved fixture so they share exact
production-assigned Work, source, effect, command, and approval identities. The
unforked mode repeats the signed Work-save retry and physical provider dispatch
for each case, then continues into the suffix with its existing API and worker.
The fork mode runs that prefix once. At the cut, the provider has committed and
acknowledged once and both native observation deliveries are queued. The step
is waiting for observation and PostgreSQL has no active worker or in-flight
application connections. The fixture provider fsyncs each commit and its
request journal before acknowledging.

The launcher fences the application and worker, drains their PostgreSQL
connections, and stops the provider at the cut. It waits for PostgreSQL to
retire the disconnected backends and checks that the durable facts match the
verified prefix. It verifies the PostgreSQL
flush position and clean shutdown, then seals the whole physical cluster
beside the provider image. It records the clock, migration and runtime
identity, source hashes, exact input tape, and a digest of the persisted jobs,
claims, source, authority, and execution rows. Each fork opens a byte-checked
image in a fresh PostgreSQL instance and loads its own provider image.
Copy-on-write is used where supported. The last suffix takes exclusive
ownership of the sealed files after the same byte checks.

In a multi-case fork, the original application and worker remain suspended
without database connections until the first suffix's restored cut is checked.
They reconnect under their original SQL roles and run only that suffix. Other
suffixes start fresh application and worker processes. If the suspended
runtimes still hold PostgreSQL connections, the launcher shuts them down and
checks the cut again before starting fresh processes for every suffix. A
single-case replay also starts fresh processes.

Each case verifies the original provider record through independent GET
readback, the persisted operation, the finalized receipt, its original
authority, and the signed causal replay. A delayed fixture readback callback
keeps the receipt unverified until the recorded callback arrives. The
interruption sends SIGKILL to the actual worker while it holds the observer
lease. A replacement sees the existing claim, waits for its native expiry and
backoff on the fixture clock, and finishes the same job under a new fence. This
readback can settle the previously committed effect after the Objective's
deadline. The deadline and the outstanding business proof remain intact.

## Evidence and CPU

`qualification.json` contains the CPU gate and the first differing durable
transition by case. The per-case files contain the ordered Work events,
authority and execution facts, claim fences, provider journal, and signed
causal views. The compare uses persisted identities, ordered state transitions,
and provider request hashes. Each run independently validates its generated
claim tokens and delivery relationships.

The fixed clock moves PostgreSQL and the Node fixture processes through the
same recorded offsets. Native timeouts and CPU measurement use monotonic time.
The launcher meters complete Linux process trees by stage, including killed
workers, compiler processes, PostgreSQL, and the provider. Both modes pay the
clock build, runtime compilation and verification, fixture registration and
migration, comparison, and shared cleanup. Each mode also pays its own startup,
snapshots, restores, proofs, and cleanup. Per-prefix and per-suffix CPU readings
use Linux process-tree ticks. The environment record breaks out database
bootstrap, migration, runtime startup, fixture registration, and sealing. The
runner reports observed allocated space at the capture points and the size of
each restored image.
