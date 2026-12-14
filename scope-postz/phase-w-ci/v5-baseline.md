# V5 comparison freeze

Use a clean detached checkout and both original `package-lock.json` files. Do not
call a diagnostic working tree, PR merge ref, different runner, or newly served
version the main or production baseline.

| Lane | Registered comparison |
|---|---|
| Served | `df83594d4b7378d3d81be51482084386b398ad65` on the frontend, API and realtime public surfaces |
| Integrated | `6d73961b32493ed0584f8d98058e7421b0d6c151` on remote main |
| Integration candidate | PR #313 head `4d40c473af168abbc70733125e7215691225d071`, not a deployment |

## Recheck

From the repository root, use Node 22.22.3, the frozen OS and resource bounds for
any scored comparison, and a fresh output directory outside the repository.

```sh
npm ci --no-audit --no-fund
npm ci --prefix finnor-os --no-audit --no-fund
node --test scripts/release/observe-v5-comparison.test.mjs
node scripts/release/observe-v5-comparison.mjs "$OUT/cuts.json"
```

The read-only recorder uses three cache-busted HTTPS requests and the two Git
refs. Its SHA is not inferred from the branch or an HTTP 200. A changed or absent
cut is a mismatch, not a new baseline. This output does not certify worker fleet,
protected supplier, release staging, or activation. Use the existing protected
delivery verifier for those claims.

## Scheduler qualification

On an empty local PostgreSQL 18.4 database, set both `DATABASE_URL` and
`ADMIN_DATABASE_URL` to that disposable database's owner, and set
`FINNOR_TEST_MANAGED_EXTENSIONS=omit` (local nonproduction only). Run in
`finnor-os`:

```sh
node node_modules/vitest/vitest.mjs run tests/integration/scheduler.test.ts \
  --reporter=json --outputFile="$OUT/legacy.json"
node -e 'const r=require(process.argv[1]); if(!r.success||r.numTotalTests!==3||r.numPassedTests!==3||r.numPendingTests!==0)process.exit(1)' "$OUT/legacy.json"
for i in 1 2 3; do node --import=tsx scripts/due-scheduler/check-boundaries.mts "$OUT/due-$i.json" || exit 1; done
node --import=tsx scripts/due-scheduler/check-database-scans.mts "$OUT/db-scans.json"
```

The latter two drivers create their own isolated PG18.4 clusters. The legacy
control compares an explicitly eligible test tenant with an explicitly
unassigned one without changing rights on application or worker roles.
The missed-wake case suppresses the producer hint, leaves the original indexed
deadline and scheduler running, observes actual committed admission, then drives
the ordinary queue handler to the original action's authoritative status and
checks the delivery row. It neither dispatches an empty queue before the deadline
nor hides the original two-second local observation budget. Keep a normal idle
worker replay separate: the instrumented handoff removes the worker's empty-queue
backoff from this particular diagnostic, not from the shipped product. Do not
report a before/after speedup from these two different observation schedules.

## Native W1 + public delivery

Use the existing ordinary Linux workflow setup, **including** its fixed-root
isolated executor and verified isolation gate, exact Python 3.12.13 with hashed
scientific dependencies, original worker and database roles, and original
finite test limits. Run one mode at a time on a clean, fully provisioned
host, from the repository root:

```sh
python3 finnor-os/scripts/postz-w1/test-pressure-triage.py
for mode in native internal-pressure abc; do
  python3 finnor-os/scripts/postz-w1/run-linux-owning-episode.py \
    --mode "$mode" --output "$OUT/$mode" || exit 1
done
```

Each receipt is for its own exact source commit. Pressure still requires the
original four Works, single physical permit, conserved grant, queue aging,
cancellation, actual missed deadline and unaffected accepted result. The
`pressure-triage.json` projection distinguishes a source refusal from a missing
or unexpected capacity-deferral record. It retains owner-cut digests and only
classified changes. It is **not an oracle**; absent or failed evidence cannot
be promoted by this diagnostic.

The archived [served Phase W](https://github.com/parammm390/finnor-ai/actions/runs/48136928363)
was green. On the registered integrated source, the original
[native W1](https://github.com/parammm390/finnor-ai/actions/runs/48348086330/job/148460677337)
passed. [Pressure](https://github.com/parammm390/finnor-ai/actions/runs/48348086330/job/148464206097)
failed its lower-priority job capacity-deferral assertion. The separate
[abc](https://github.com/parammm390/finnor-ai/actions/runs/48348086330/job/148464206107)
timed out at 1,200s after the A and B cases passed, before a complete C receipt.
[Release staging](https://github.com/parammm390/finnor-ai/actions/runs/48348086373/job/148476483911)
recorded HTTP 402 on both supplier canary release services;
[delivery verification](https://github.com/parammm390/finnor-ai/actions/runs/48348086373/job/148490969040)
failed. These are distinct outcomes. None establishes current customer capacity,
competitor superiority, production admission or profit.
