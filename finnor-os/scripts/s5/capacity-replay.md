# Signed S5 allocation capacity replay

The replay opens a reservation through the ordinary finite S5 owner, then offers competing policies against the remaining capacity. It uses the signed bearer route, the restricted application database role, the existing S1/S3/S4 fixture, and an independent reference. The setup uses real S3/S4 owner issuance for the template and the opening and late policies. Additional offers run the S4 synthesizer against the same retained kernel and install its original preimages in the disposable policy store.

Use Node 22, the installed Finnor workspace dependencies, the repository's pinned `packages/epistemic-runtime/src/intervention-requirements.txt`, and a dedicated local PostgreSQL 18 cluster with commit timestamps enabled and trusted loopback connections for its disposable application role. Start with a new cluster and evidence directory. Use the same absolute checkout path for each revision because the S4 compute receipts bind the loaded files.

From `finnor-os`, with the Python and database URLs set to the replay environment:

```bash
export NODE_ENV=test CI=1 LOG_LEVEL=silent FINNOR_TEST_MANAGED_EXTENSIONS=omit
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
node --import=tsx scripts/s5/run-capacity-replay.mts seed "$S5_REPLAY_OUTPUT"
node --import=tsx scripts/s5/run-capacity-replay.mts run "$S5_REPLAY_OUTPUT" baseline 4,8,14,15,24,31,32,33,3200 3
node --import=tsx scripts/s5/run-capacity-replay.mts run "$S5_REPLAY_OUTPUT" candidate 4,32,33,3200 5
```

Run the first two commands at the pinned baseline and the last command at the candidate. Place a copy of this replay driver under the baseline's `scripts/s5/` directory. The environment variables are `S5_REPLAY_ADMIN_URL`, `FINNOR_S3_PYTHON`, `FINNOR_S5_PYTHON`, and `S5_REPLAY_OUTPUT`. Use the same CPU affinity and database configuration in each run. An optional `extend` command at `S5_REPLAY_POPULATION=4097` appends offers against the same original cut for the 4096/4097 boundary. Each run creates a fresh database from the seed.

The `candidate` replay submits gzip when the original JSON exceeds 2 MiB. Send `Content-Encoding: gzip` with the same clear request schema. The route keeps the 2 MiB wire bound and enforces a 12 MiB expanded input bound. Readbacks of portfolios above 32 policies carry an `evidenceArchive` with `gzip-json-v1` encoding. Inflate and parse its base64 field to restore the original policies, joint model, demand bindings and funding. Verify their content against the returned canonical problem reference. The ordinary inline response remains available for historical and small clearings.

The ledger records each offered policy and its disposition. The lifecycle replay verifies the original canonical reservation, duplicate intents, release of untouched capacity, refusal when capacity is occupied, invalidation after a cash source revision, and retention of an incumbent with an unproved gap. A consumption row represents the S5 intent pending S6 settlement. The replay covers the signed ordinary owner with disposable resources and credentials.
