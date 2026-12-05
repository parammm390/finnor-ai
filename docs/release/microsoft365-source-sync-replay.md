# Microsoft 365 Source Truth replay

This replay checks D01–D15 on the Outlook delta path through the production sync handler, normalizer, PE evidence mapping, Source Truth persistence, event fabric, and signed coverage route. A separate fixture interrupts the checkpoint write and expires the stable cursor. A Drive worker regression verifies that evidence and its artifact jobs commit together.

## Run the comparison

Use Node 22.22.3 and install the backend dependencies with `npm ci` inside `finnor-os` in both worktrees. The baseline for this work is `dca4921324fe138b5f44bdf81a7ac208d624aef4`. Copy only these replay files into the baseline worktree.

- `finnor-os/scripts/run-microsoft365-sync-replay.mjs`
- `finnor-os/tests/integration/microsoft365-sync-replay-fixture.ts`
- `finnor-os/tests/integration/microsoft365-sync-replay.test.ts`

Run this in each worktree's `finnor-os` directory. Use separate absolute output directories. Keep the CPU affinity and runtime identical. The runner starts a disposable PostgreSQL instance on loopback port 55439.

```sh
D01_REPLAY_REVISION="$(git rev-parse HEAD)" \
D01_REPLAY_OUTPUT=/absolute/path/to/evidence \
  taskset -c 0 node scripts/run-microsoft365-sync-replay.mjs
```

Use the candidate worktree to cross-check both runs.

```sh
node scripts/verify-microsoft365-sync-replay.mjs /absolute/path/to/baseline /absolute/path/to/candidate
```

## Read the evidence

The fixture publishes full 50-record Graph pages on an open-loop schedule. Each load point offers pages for 40 seconds with a 10-second drain budget and allows the last in-flight page to settle. Both revisions use one worker, the same provider quota of 25 requests per second, a 2 ms fixture provider response delay, and a database ceiling of 20 connections. Each load point uses a new tenant and delta scope.

The ledger gives each delivery one outcome. A correct update earns throughput credit when the owner-scoped readback confirms the exact observation, evidence version, relationship, deletion state and downstream event. An exact duplicate can pass verification once without earning additional throughput credit. A superseded version with valid historical evidence is unfinished for the current-version measure. Expected ambiguity is recorded separately from a correct update.

Throughput counts eligible correct readbacks that finished inside the offer window. Latency starts when the replay source publishes the page and ends after the signed readback has been verified. The curve reports the latency sample count and unfinished offers. A stable point settles every page without correctness failures, earns the expected credits for all but at most one page inside the window, and ends with at most one page outstanding. The median backlog in the last quarter can be at most one page above the median in the second quarter.

The run captures Graph request count and response bytes, app-role SQL calls and execution time, top-level PostgreSQL write rows, WAL bytes, explicit lock statements and sampled lock activity. The source-to-result ledger records the expected source record beside the exact stored readback and its proof hash.

The fixture signs owner bearer requests with a local ES256 key and uses the application's JWT verification. The export carries a second Ed25519 signature over the observed data. The public key in each run verifies its proof files. Two visibility controls exercise an invalid signature and a valid signed principal from a different tenant. The recovery proof contains the five checkpoint stages and the observation IDs read at each stage.

These report controlled Graph replay results with synthetic provider data and local signing keys. Production provider timing, throughput and activation require their own evidence.
