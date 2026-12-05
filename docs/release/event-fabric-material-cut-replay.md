# Event-to-wake material cut replay

The scoped voice path met the 1/100 lock-wait target on five paired runs against canonical `b834ca3fbd5fdf374cd97626c3fae4d79fb17e1b`. Each version settled 480 waits and accepted 720 distinct signed receipts. The wait, winning event, Work transition, wake claim, and job agreed with the independent fixture expectations in every case. [Matched traces and comparison](../../test-results/event-fabric-scoped/event-fabric-lock-traces.zip)

## Lock wait at fixed resources

Both versions ran on the same host with eight concurrent drivers and disposable PostgreSQL 18.4 with 128 MB of shared buffers and synchronous commits. Each trial used 32 waits and 3,200 prior same-tenant, same-type events per workload. The replay used the signed Vapi route, durable registration transaction and registered deadline handler. The trial order alternated between versions.

| Workload | Canonical ms per item, median and range | Scoped ms per item, median and range | Scoped share of canonical |
| --- | ---: | ---: | ---: |
| 100× unrelated history | 417.504 (267.188–446.548) | 0.274 (0.096–0.922) | 0.066% |
| Independent keys | 236.959 (198.951–285.606) | 0.331 (0.248–1.684) | 0.140% |
| Shared conversation | 264.266 (249.486–335.237) | 0.000 (0.000–0.075) | 0.000% |
| Aggregate | 289.219 (259.619–328.714) | 0.196 (0.164–0.875) | 0.068% |

The denominator is 240 settled items per trial, counting each committed signed event and each terminal wait once. Duplicate receipt work and terminal timer calls stay in the numerator. A synthetic deadline event belongs to its wait. The PostgreSQL probe measures blocked advisory and explicit key-lock acquisitions directly. Server logs count implicit lock waits above the 1 ms logging threshold. Shorter implicit row or table waits fall outside this measure. The worst paired aggregate ratio was 0.337%. The worst paired ratio for an individual workload was 0.648%.

The canonical median trial took 336 exclusive material locks and 336 tenant event locks. Their summed client-observed hold intervals were 11,714 ms and 10,770 ms respectively. The scoped trial took 256 shared material locks and 256 ordered key-lock groups, covering a median of 400 slot acquisitions. Their summed hold intervals were 7,336 ms and 6,771 ms respectively. Hold intervals overlap across transactions. The scoped runs recorded zero blocked time on these explicit acquisitions. Their remaining recorded contention came from the tenant projection cursor at commit. Median wall time for the three scored workloads was 11.94 seconds canonical and 2.32 seconds scoped.

## Transaction and candidate reads

The scoped path handles signed voice completions and standalone voice registrations and timeouts with a nonempty conversation or correlation key. A matching publisher and wait share a key. PostgreSQL gives publishers compatible locks with each other and makes them conflict with registration and timer locks for that key. The first commit becomes visible to the other side before it checks for an eligible match. The shared material lock still coordinates with callers taking the existing exclusive lock. Uncovered events and waits keep the exclusive cut. [Event fabric](../../finnor-os/packages/db/event-fabric.ts)

The private wake writer updates the exact waiting generation and Work state in the receipt or timer transaction. It writes the single wake claim, Work transition and durable wake job with the wait result. A change to the closing projection or a Work revision used by a closing programme or P4 derivation takes the original material cut. A scoped attempt rolls back to its savepoint before taking that cut. The Work source revision advances in the same commit on either path. The application role cannot assume the private writer role. [Migration](../../finnor-os/packages/db/migrations/0208_voice_event_rendezvous.sql)

The event indexes still narrow registration and deadline reads before the exact matcher. Canonical candidate queries returned 362,240 event rows per trial across the three workloads. The scoped path returned 64. Separate `EXPLAIN (ANALYZE, BUFFERS)` runs show the actual in-transaction scans. The ten sparse indexes occupied 3,096,576 bytes and took 19,504 logical entries per trial, including fixture history. The new lock slots are 128 empty relations.

Each trial wrote the same 832 operational deltas, 96 deadline jobs, and 96 wake jobs. Five existing delta triggers and the existing queue-fairness registration run at commit for scoped transactions. The write count and durable notification contract stay the same. The scope adds one closing and evidence dependency check per claimed wake. It adds zero worker or recovery jobs.

## Commit order and exact winner

The signed replay pauses each leading transaction before commit and uses `pg_blocking_pids` to observe the follower waiting. Both event-first and registration-first arrival block on the matching slot in the scoped path. A separate shared-key replay offers two eligible signed events to the same waits and checks the first admitted event against the stored event ID in the wait, claim and job. The second event remains eligible by timestamp and arrives after the first transaction acquired its claim. The scoped replay observes that event waiting on the first transaction's Work claim.

## Settlement grace and restart

The deadline handler considers an eligible committed event before synthesizing a timeout. The boundary replay delivers one signed receipt after its deadline inside the two-second grace and another after the timeout committed. It also redelivers a receipt, settles a deadline-only wait and restarts a fresh `finnor_worker` process between wake commit and job consumption. The restarted worker consumes the original claim once and registers the expected follow-up wait through the production Objective Loop handler.

## Material dependencies

The separate boundary fixture pins a Work revision in a P4 derivation and in a closing cut on a different Work. The scoped trace records a savepoint rollback and an exclusive material acquisition for both cases. The P4 query becomes invalidated and its derivation revision advances. The actual closing-cut function reads the updated pinned Work revision. Each case produces the same winning event and one wake claim.

## Reproduction

Run from `finnor-os` with the pinned dependencies installed. Copy the replay driver into the canonical checkout so it imports that version’s handlers and migrations. Run the two versions sequentially with the same environment and alternate their order for repeated trials. The archive includes the driver captured for the scored runs, both versions’ actual plans, and the boundary readbacks. [Replay driver](../../finnor-os/scripts/centropy/replay-event-fabric.mts)

```sh
node --import tsx scripts/centropy/replay-event-fabric.mts <output-directory>
EVENT_FABRIC_EXPLAIN_IN_TX=1 node --import tsx scripts/centropy/replay-event-fabric.mts <diagnostic-directory>
EVENT_FABRIC_CASES=4 EVENT_FABRIC_CHECKS_ONLY=1 node --import tsx scripts/centropy/replay-event-fabric.mts <boundary-directory>
```

The backend type check and migration bundle check passed. The 26 focused regression cases cover persisted orchestration, exact wait matching and Vapi receipt handling. They include returning a retryable response when a material lock times out and accepting the redelivery once.
