# FINNOR post-write rollback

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
| A or B API | A or B workers with mismatched database head | Refused by the route plan, API readiness and worker-fleet admission. This rehearsal adds no schema head and admits no contract migration while A can serve. |
| Either release's `release_probe` | Both REALTIME worker revisions able to claim | The handler checks its own SHA against the payload. Run this operational probe with one eligible revision. Its wire schema is shared, its requested release identity is specific. |

The partition in PostgreSQL readiness is by exact worker SHA for the class counts. The final production readiness check also requires a single SHA across all fresh listed services. Workers remove their release heartbeat on graceful drain. The exact API route records its heartbeat on readiness reads. An API heartbeat remains eligible for 90 seconds, so the previous fleet can be ready to accept its shared-schema jobs before the final release gate becomes green.

## Transition owner

The original controller accepts a recorded active activation on repeat only if B still verifies. A later failure leaves B routed and the receipt active. The new owner consumes the same receipt and retained plan for explicit rollback. It checks the live A frontend, proxied API, gateway and exact four-class readiness, durably records rollback intent, conditionally points both Caddy handlers at A, and reads public identity and readiness back before recording completion. If verification is interrupted after the route switch, retry checks the installed routes and finishes verification.

Forward activation retains the authenticated release controller and plan under the existing host lock. The recovery command can run with a failed candidate image or a different staged archive. It uses the retained release controller and plans scoped to the candidate SHA. It neither reads nor restores a database backup during this transition.

On the authorized ARM64 host, use the same staging lock for the retained operator entry point. Supply the exact candidate SHA and ensure that the previous fleet passes the release gate.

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
  (cd "$slot/finnor-os" && \
    FINNOR_BUILD_ID="finnor-${sha:0:12}" npm run build --workspace=@finnor/api)
done

(cd finnor-os && FINNOR_TEST_MANAGED_EXTENSIONS=omit node --import tsx \
  scripts/release/rehearse-historical-upgrade.ts --local-history)

export FINNOR_REHEARSAL_CHROMIUM="$chromium"
node scripts/release/rehearse-post-write-rollback.mjs \
  baseline "$previous" "$candidate" "$activation_baseline" "$output/baseline" "$gotrue" "$caddy"
node scripts/release/rehearse-post-write-rollback.mjs \
  rollback "$previous" "$candidate" "$activation_baseline" "$output/rollback" "$gotrue" "$caddy"
```

Use the pinned GoTrue archive and installer in `scripts/project-z`, with its extracted binary at `$gotrue`. The output parent and inputs are absolute paths. The two trial directories must be fresh. Caddy 2.10.2 is the tested version. Set `FINNOR_REHEARSAL_CADDY_TCP=1` if the disposable runner denies Unix sockets. The timing clock starts when the candidate returns failure for readiness after an accepted and committed Objective and workbook creation. Each trial keeps signed Work reads going and leaves an Objective job queued while the candidate workbook draft is blocked on its database write. The fixture provider exposes its own receipt separately from the API and job tables. Check `report.json` for the dated transition trace and qualification state.
