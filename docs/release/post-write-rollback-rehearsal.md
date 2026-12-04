# FINNOR post-write rollback

## Observed recovery

The original activation owner rejected the late readiness failure and left the candidate routed after it had committed valid work. There is no verified baseline recovery time for this failure. The paired replay then used the new controller on the same data, signed sessions, open stream, running processes, and resource limits.

| Event | Time from detection |
| --- | ---: |
| Candidate returned HTTP 503 after losing its HEAVY worker | 0 ms |
| In-flight workbook draft committed | 11.0 ms |
| Original controller returned with the failed candidate still routed | 68.4 ms |
| Candidate workers drained | 3,030.3 ms |
| Previous release first passed the production readiness gate | 90,436.2 ms |
| Previous frontend, API and gateway independently verified through Caddy | 90,508.6 ms |
| Full Work, Objective, approval, artifact, SSE, worker and provider checks passed | **93,361.5 ms** |
| Continued signed Work reads and public revision verification passed | **97,042.2 ms** |

The previous release's readiness wait dominated the transition. The failed candidate's API had registered a heartbeat on the readiness probe. The unchanged read gate checks the previous 90 seconds of runtime heartbeats for one exact release. After readiness passed, the controller and its public route checks took 72.2 ms.

All 18 signed reads sampled after routing succeeded. Their p95 was 178.1 ms against the existing 2,500 ms read-only bound. Both accepted Objectives kept their Work IDs and deadlines, and each had one input, one waiting event and one fixture-provider receipt. The existing approval was still pending. The workbook had one content version and one draft head, its persisted bytes matched the stored SHA-256, and the signed SSE stream resumed from sequence 51 and returned 26 later events. All four previous-release worker classes completed their supported jobs. The stored Work had zero business effects, and the fixture-provider outcome committed by the candidate matched the independent receipt after recovery.

The historical upgrade and idempotent rerun passed. During overlap the candidate migrator reported that all 276 migrations were already applied, and both slots read the populated database. The existing artifact publication replay separately verified exact provider readback and a single fixture replacement. [Transition trace and readback](evidence/post-write-rollback-2026-12-04.json) · [Existing latency bounds](load-test-results.md)

## Pinned revisions

| Role | Git revision | Hosted evidence |
| --- | --- | --- |
| Previous | `4f250aea7a886cb780cafbee7f6d37cfd80f662b` | [Release run 47285189521](https://github.com/parammm390/finnor-ai/actions/runs/47285189521) |
| Candidate | `da69265f0c2bf42c431e5b8d53fbee33b9fcbb5a` | [Release run 47322357333](https://github.com/parammm390/finnor-ai/actions/runs/47322357333) |
| Original activation owner | `78cc5ae40b49eade837a016c96c391aec197d927` | [Virginia activation draft #238](https://github.com/parammm390/finnor-ai/pull/238) |

The adjacent first-parent release runs both passed post-merge certification, their standalone frontend build, and their Linux API/four-worker image build and smoke. Both failed image publication. Virginia stage and delivery are unqualified for these SHAs. The runtime image jobs ran on `ubuntu-latest`. The rehearsal uses the exact application sources and compiled Next entry points on disposable x86-64 Linux, with a loopback Caddy, GoTrue, PostgreSQL, and the four production worker classes as processes. The local metadata and model HTTP endpoints are fixtures.

The two releases differ in four workflow and release-policy files. The frontend, API, worker, package locks and migration SQL are byte-identical. Both pin `postz_zzzzzz_work_input_order.sql`.

## Compatibility matrix

A is the previous release and B is the candidate. Both use the same populated database on the shared migration head.

| Frontend and API | Gateway and workers | Compatibility and release gate |
| --- | --- | --- |
| A with API A | REALTIME A and all four classes A | Eligible for A readiness after every fresh runtime has converged on A. |
| B with API B | REALTIME B and all four classes B | Eligible for B readiness after every fresh runtime has converged on B. |
| A and B slots alive together | A and B listeners and fleets alive together | Shared application code, payload contracts, migration SQL and class claim fences. Exact production readiness refuses mixed fresh runtime SHAs. An ingress activation may point the frontend and realtime routes to one qualified slot. |
| A mounted before cutover | New requests reaching API B or REALTIME B | Application sources are identical across the pair. The ingress receipt verifies serving frontend, proxied API and gateway identity independently. Incoming SSE reconnects carry the shared durable `Last-Event-ID`. |
| A frontend or API with the other slot's gateway as a rollout target | Split ingress revision | Refused by same-SHA public identity checks. Both routes are installed in one conditional Caddy change. |
| A or B API | A or B workers with mismatched database head | Refused by the route plan, API readiness and worker-fleet admission. Keep the shared migration head throughout this pair's rollback window. |
| Either release's `release_probe` | Both REALTIME worker revisions able to claim | The handler checks its own SHA against the payload. Run this operational probe with one eligible revision. Its wire schema is shared, its requested release identity is specific. |

The partition in PostgreSQL readiness is by exact worker SHA for the class counts. The final production readiness check also requires a single SHA across all fresh listed services. Workers remove their release heartbeat on graceful drain. The exact API route records its heartbeat on readiness reads. An API heartbeat remains eligible for 90 seconds, so the previous fleet can be ready to accept its shared-schema jobs before the final release gate becomes green.

## Transition owner

The original controller accepts a recorded active activation on repeat only if B still verifies. A later failure leaves B routed and the receipt active. The new owner consumes the same receipt and retained plan for explicit rollback. It checks the live A frontend, proxied API, gateway and exact four-class readiness, durably records rollback intent, conditionally points both Caddy handlers at A, and reads public identity and readiness back before recording completion. If verification is interrupted after the route switch, retry checks the installed routes and finishes verification.

Forward activation retains the authenticated release controller and plan under the existing host lock. The recovery command can run with a failed candidate image or a different staged archive. It uses the retained controller and plan scoped to the candidate SHA. Both releases serve the same writable database and its durable queue.

On the authorized ARM64 host, use the same staging lock for the retained operator entry point. Retain the previous slot and its access to the shared database for the full rollback window. Drain the failed fleet through its normal lease handling, stop polling its readiness, and wait for the previous fleet to pass the same release gate.

```bash
release_state=/var/lib/finnor-release
sudo flock -n "$release_state/stage.lock" node \
  "$release_state/activation/$candidate_sha.controller/scripts/release/activate-prepared-ec2-release.mjs" \
  --rollback "$candidate_sha"
```

## Replay

Prepare three Git worktrees at the exact SHAs above. Install the locked dependencies in the previous and candidate worktrees. Build both APIs with Node 22.22.3 and their exact build IDs. The driver builds both standalone frontends from their pinned sources with the existing disposable auth profile for loopback GoTrue.

```bash
for slot in "$previous" "$candidate"; do
  sha="$(git -C "$slot" rev-parse HEAD)"
  (
    cd "$slot/finnor-os/apps/api"
    for stamp in x3 x5 x4 y2; do
      node --import tsx "../../scripts/$stamp/stamp-source.mts" || exit
    done
    FINNOR_BUILD_ID="finnor-${sha:0:12}" node ../../node_modules/next/dist/bin/next build
  )
done

(cd finnor-os && FINNOR_TEST_MANAGED_EXTENSIONS=omit node --import tsx \
  scripts/release/rehearse-historical-upgrade.ts --local-history)

export FINNOR_REHEARSAL_CHROMIUM="$chromium"
node scripts/release/rehearse-post-write-rollback.mjs \
  paired "$previous" "$candidate" "$activation_baseline" "$output/paired" "$gotrue" "$caddy"
```

Use the pinned GoTrue archive and installer in `scripts/project-z`, with its extracted binary at `$gotrue`. The output parent and inputs are absolute paths. Use a fresh trial directory and run one trial at a time. Caddy 2.10.2 is the tested version. Set `FINNOR_REHEARSAL_CADDY_TCP=1` if the disposable runner denies Unix sockets.

The clock starts when candidate readiness returns HTTP 503 after accepted and committed Work and workbook creation. A first Objective reaches its durable wait through a candidate worker. A second Objective stays queued while a workbook draft is blocked on its database write. Signed Work reads and the candidate's stream continue during the fault.

The paired mode invokes the unmodified activation owner against the failed active candidate before running the new rollback against the same database, job queue, stream and processes. The outcome of that first invocation is included in the recovery clock. The fixture provider exposes its own receipt separately from the API and job tables. Check `report.json` for the transition trace and qualification state. The `baseline` and `rollback` modes can also be run in fresh directories.
