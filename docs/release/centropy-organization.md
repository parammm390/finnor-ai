# Reviewing the mandate scheduler

Start a signed economic instruction in `/centropy`. Reopen its investigation and ask which decision matters most or where a specific amount came from. The active thread determines the Work. A fresh read can withdraw earlier details if the source, user, assignment, scope or time window changed. Unrecognized instructions retain the existing route.

## Caller and proof

| Path | Decision and downstream check |
| --- | --- |
| Actions and Objectives → WorkInput → ObjectiveLoop | `inspectMissionTx` uses current owner records. `advanceMission` rechecks eligibility, commitments and the clock. Keep `verifiedTx` and the finance owner's proof requirements intact. |
| `challengeStrategies` → `allocateInvestigations` → `chooseInvestigation` | Compare feasible portfolios and the best remaining portfolio after losing each candidate. Resource aliases can remove feasible pairs. A ratio of substitution loss to remaining time orders investigations. It can miss an earlier deadline. |
| `recordMissionChildTx` → `organizeInvestigations` → PlanGraph | Use one scoped read. Keep related evidence together. Only competing or expiring independent groups can request more workers. The kernel reserves check attempts, the existing workforce assigns revisions and the last finisher validates the receipts under the current decision. These are reproducible sensitivity calculations. They cannot verify an economic outcome. |
| `configureAgentProfile` → mandate watch → `recoverRunnableObjectives` | A qualified replacement can reactivate a held read. A worker losing eligibility leaves its original reservation for an eligible successor. Changed evidence retires obsolete checks. A queued action or unresolved destination remains under its existing controls. |
| `submitMandateTurn` → `readThreadMandate` → `readMandateProgressTx` | Questions, the reopened thread and the Work panel share the authorized record. The timeline uses up to 256 recent revisions. Decisions explain the estimate, replacement and open question. An unavailable observation cannot supply profit or cash. |

## Replay

Use the pinned Node release, the CI workspace installer and disposable PostgreSQL and Redis on loopback. Enable commit timestamps, migrate and seed, install the vertical fixture seam, and set up LangGraph as in CI. The integration fixture changes disposable roles. Run one instance per cluster. Keep its private output outside Git.

```sh
bash scripts/release/ci-install-workspaces.sh
cd finnor-os
npm run db:migrate
npm run db:seed
node_modules/.bin/tsx scripts/install-vertical-fixture-seam.ts
npm run setup:langgraph
node_modules/.bin/vitest run tests/unit/{phase7-workforce,phase7-workforce-read-surface,compute-backpressure,phase6-plan-progress,mandate,mandate-answer,mission-allocation,mission-compute}.test.ts tests/integration/{phase7-workforce-concurrency,standing-work-currentness}.test.ts --maxWorkers=2
cd ..
node scripts/release/centropy-batch.mjs --replay
npm run test:unit -- src/components/centropy/thread/MandateProgress.test.tsx src/components/centropy/runtime/instruction-delivery.property.test.ts src/components/centropy/thread/use-investigation.test.ts --maxWorkers=2
node scripts/release/generate-release-inputs.mjs --check
```

For the signed browser case set `FINNOR_MOUNTED_MANDATE=1`, `FINNOR_TEST_CHROMIUM` to a local Chromium executable and `FINNOR_PE_OBJECTIVE_EVIDENCE_DIR` to a fresh private directory. From `finnor-os` run `node_modules/.bin/vitest run tests/integration/pe-objective-world-scope.test.ts -t 'reopens a signed mandate' --maxWorkers=1`.

## Review evidence by check

All results below concern disposable development roles and data. Inspect the named handlers, assertions and durable records. Tests that skip, a forecast, a calculated threshold or a successful browser interaction cannot establish field results.

| Check | Counterexample and observation | Open proof |
| --- | --- | --- |
| 00.01 | A timer refreshes a quote before its last start and changes the selection on expiry. | On-time external performance during prolonged outages |
| 00.03 | Two real worker processes can compare distinct exposures against one capital limit. | Concurrent delivery across all business functions |
| 03.09 | A corrected machine alias collapses a pair into a single investigation. | Actual marginal gain after coordination costs |
| 06.01 | A redirect or freeze fences queued work while retaining the accepted instruction. | Liability continuity across changes in real authority |
| 06.02 | Order schedules compete with other uses of scarce funds. An inferior local option can win jointly. | Comparable evidence and execution across all investment choices |
| 06.03 | Reserved step amounts reconcile to loop totals through departure and reassignment. | Physical capacity, labor and bank settlement |
| 06.04 | New facts replace the recommendation and a corrected ledger can withdraw previous credit. | Independent field challenge and durable learning |
| 06.05 | Shared sources, competing options, time windows and available profiles affect group count. | General organization design and independent judgment |
| 06.06 | A lost reader leaves a visible obligation. A newly eligible reader can resume it. | Acquire or train an external specialist and verify quality |
| 07.12 | A restricted activity is excluded while a permitted investigation continues. | Enforcement across affiliates and real destinations |
| 08.01 | Worker death, redelivery, source correction and departure exercise separate fault boundaries. | Combined scheduler partition and uncertain external acceptance |
| 08.07 | A disabled profile relinquishes its attempt. An obsolete owner loses read access. | External credential retirement and successor qualification |
| 08.09 | An interrupted local worker can be replaced without duplicating the reserved step. | Restore from stale backups, migrate and reconcile with destinations |
| 08.10 | Two workers, one common budget and an aliased resource test reservation and repricing. | Real simultaneous commitments at two destinations |
| 08.14 | One elapsed window plus historical fiscal evidence exercise time boundaries. | Multi-year custody and renewals |
| 11.01 | Signed owner and restricted calls, conflicting roots, replay and thread reload test identity. | Unseen phrasing and unrelated mandates in field use |
| 11.04 | An order book without a proposed experiment yields a timing hypothesis and funded fallback. | Establish missing terms and deliver a realized consequence |
| 11.05 | Scoped recall and the paid read expose a lead. Organizational novelty stays unknown. | Independently establish prior knowledge |
| 11.06 | The blocker answer reads the current constraint, evidence duty, owner and deadline. | Validate the impact ranking against realized outcomes |
| 11.07 | A draft or experiment is distinguished from replicated results. | Independent replication and adoption |
| 11.08 | The decision answer prices substitution, exposure, downside and start cutoff. | Calibrated delay and reversal costs |
| 11.09 | Missing competitive evidence yields an explicit uncertainty and a possible test. | Forecast calibration and follow-up |
| 11.10 | Local calendar boundaries include daylight-saving changes. Revision counts distinguish observations from cash. | Complete dated attribution across all calendars |
| 11.11 | Corrections and failed investigations leave evidence. An unsupported disproof is withheld. | Independent refutation and reversal of that refutation |
| 11.12 | A scale question surfaces the limiting evidence and the need for a matched comparison. | Sustained productivity and economic advantage |
| 11.14 | An amount challenge is re-evaluated after correction. Revoked sources cannot hydrate prior replies. | Complete source-to-destination audit across every route |
| 11.15 | A signed browser user can leave, return, ask and reload without copying artifacts. | Independent principals, comprehension and all coordination time |

## Integration procedure

Run `node scripts/release/centropy-batch.mjs` at the repository root after each publication. Inspect the returned heads, commit handoffs and actual diffs against the fixed base. Read any incoming commands before using them. Only distinct ready descendants qualify. A missing contribution leaves combined review open. The batch ID is the first 16 hexadecimal digits of SHA-256 over the seven ordered full commit IDs, one per line with a final LF.

Use `node scripts/release/centropy-batch.mjs --prepare "$batch" "$new_directory"` only after reviewing the pins. An existing review branch takes priority. Otherwise the detached worktree starts at the common base. At any conflict resolve the current merge and continue with the remaining pinned commits in order 05, 06, 02, 01, 04, 03, 07. Reuse the original Work and its actual downstream readers.

* Preserve 06's settlement, statement, policy and proof duties. Keep the authorization and withdrawal checks in the transactional reader shared by Work and thread.
* Use named options for 01's operating registers and 04's reserved source IDs. Exclude the latter before reading bodies. Preserve 02's source, connection, time and company gates and 03's single-root and counterparty checks. A truncated source population cannot support a complete register.
* Compare the entire production schedule as an exclusive alternative against the funded portfolio. Recompute its incumbent on a count correction. Keep 04's committed predictions across challenge. Include every material input in the evidence digest and schedule the earliest applicable boundary. Pass the same evidence into the substitute calculation.
* Check the learning reader against corrected results, active grants and the unchanged cost ceiling. Rerun fresh decisions after withdrawal. Regenerate tracked inventories on the merged tree with `node scripts/release/generate-release-inputs.mjs`, then repeat with `--check`. Inspect main drift and retain every safety check.
* In the clean candidate run `node scripts/release/centropy-batch.mjs --verify "$batch"` with disposable services. The signed regressions are a minimum. Exercise one new end-to-end case, restricted and unrelated controls, and repeat with each consequential contribution removed. Preserve misses, costs, open effects and deadlines outside the checkout.
* Recheck the pins. Publish only by creating the reported review ref at the exact candidate SHA if still absent. On a race inspect the winner. Never update an existing review ref. Require a fresh independent evaluator to design and replay new cases on the exact combined SHA. Recheck all heads and main before reporting. Any changed input requires a new review.
