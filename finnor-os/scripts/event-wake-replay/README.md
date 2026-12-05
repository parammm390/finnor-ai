# Event-to-wake replay

Run against a fresh disposable PostgreSQL for each invocation. Run both revisions on the same four logical CPUs with Node 22, PostgreSQL 18.4 and the repository's pinned dependencies. The launcher sets PostgreSQL's lock-wait logging threshold to one millisecond and owns the ephemeral database. Use a different available port if needed.

The canonical revision is recorded in `cases.json`. Copy this directory into the canonical worktree at the same path under `finnor-os`; it supplies the replay and leaves the canonical application code intact. From the observed revision's `finnor-os`:

```sh
export NODE_ENV=test
export JOURNEY_PG_BIN=/path/to/postgresql/bin
export JOURNEY_PG_PORT=55455
export WAKE_OUTPUT=/absolute/path/to/revision-evidence
export WAKE_PG_LOG="$WAKE_OUTPUT/postgres.log"
mkdir -p "$WAKE_OUTPUT"
for WAKE_SIZE in both extended controls; do
  export WAKE_SIZE
  taskset -c 0-3 bash scripts/event-wake-replay/with-postgres.sh \
    node --import tsx scripts/event-wake-replay/run.mts
done
```

`both` runs the 600/60,000 history pair with six concurrent offers per wave. `extended` runs the 2,000/200,000 pair with three concurrent offers per wave. The cases, payload, records, arrival waves and resource settings match across revisions. Historical rows and the initial Work, loops and steps are fixture data. The signed replay invokes the registration owner and the registered reconciliation and deadline handlers. Resource-only fanout enters at the canonical ingestion owner, which accepts the shared resource envelope. The controls restart the registered Objective worker. The worker's follow-on proposal is delivered by a loopback fixture and checked by the existing compiler and Work owners.

For each operation the JSON retains SQL durations, PostgreSQL backend IDs, returned candidates, material and event lock intervals, handler result, and any refusal or timeout. Exact winner, transition and claim assertions are graded against independently read persisted rows. The plan samples run the captured SQL as the app role against the post-wave snapshot. The comparison therefore reports actual timed result rows and identifies the snapshot used for the physical plan separately.

```sh
python3 scripts/event-wake-replay/compare.py \
  /absolute/path/to/past-evidence /absolute/path/to/candidate-evidence \
  /absolute/path/to/matched-evidence --require 100
```

The gate divides aggregate PostgreSQL lock wait by the 63 durable settled waits for each cohort. All offered operations contribute to the numerator, including duplicate deliveries. The comparison uses logged waits and caps unlogged explicit advisory waits on the candidate by their entire observed round trip.
