# Delegated decision: signed replay baseline

Frozen revision: `f06630c92fd870fecaa36c1d35aeac01f308388d` (untouched `origin/main`). Node 22.22.3, disposable PostgreSQL 18.4, signed loopback employee HTTP, and the non-superuser, non-`BYPASSRLS` `finnor_app` role.

From `finnor-os`, start the repository's local PostgreSQL with `npx tsx scripts/dev-db.ts`. In a separate shell:

```sh
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-delegated-baseline-evidence"
FINNOR_TEST_MANAGED_EXTENSIONS=omit npm run db:migrate
npx vitest run tests/integration/pe-objective-world-scope.test.ts
```

The non-production migration switch omits the four managed Supabase extension declarations unavailable in the embedded server. Application migration head: `postz_zzzzz_specialist_reader_policy_acl.sql`.

```text
 Test Files  1 passed (1)
      Tests  57 passed (57)
```

Recorded run `8e5cddad-098b-4e08-960b-b560c039f262`: the signed receipt JSON SHA-256 was `8b05f85eab90d4a9f5ce4b72eee4d6ea073382f43fa7aec8c2540886f2b3a5d5`; the empty working patch SHA-256 was `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`. A supported scoped read completed, but the fund profit Objective blocked after a scoped read instead of claiming verified completion.

The ticket attachment supplied the design text, not `FINNOR-Source-to-Decision-Evidence.zip` with the added public-filing probe and its inputs. This run is the checked-in signed integration suite, not an exact replay of the design's distribution-wave probe. Its results do not establish installed worker delivery, qualified contract interpretation, provider execution, recognized business outcomes, or any release gate. The historic intake and verification denominators remain unchanged.

## New evidence: installed worker and §17 exact-cap decision

On the same disposable database and migration head, use a separate directory:

```sh
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-eligibility-current"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts tests/unit/private-equity-eligibility-distribution.test.ts
```

```text
 Test Files  2 passed (2)
      Tests  64 passed (64)
```

Run `6f0c1c57-e7e4-4962-aec2-158478f813cd`: `world-scope-6f0c1c57-e7e4-4962-aec2-158478f813cd.json` SHA-256 `e1fbf885854dae45eca531f87bbe05ab65198ef66b035d5bd7fc3a14a48736ff`. The `signed-installed-worker-eligibility-distribution` observations record the decisions on PlanRevision 2 for a manual workbook (`sha256:a32ff11a6d66b57a4dc4939d679a0a0cb75d86ef85a7743109c16764dd587074`) and a mapped SharePoint workbook (`sha256:e59467d6c2f6029121c601df786fc458b533ddd13243c32223031eb1deff6598`). Each digest binds the exact PostgreSQL decision instant used for the deadline check. The SharePoint fixture uses provider custody with the mapped MIME type and worker creator; it does not contact Microsoft Graph. Run IDs, source revisions and receipt digests are specific to each generated run.

After the signed employee session disconnects, restricted `finnor_worker` consumes the real custody wake once. The successor PlanRevision records the declared eligibility terms and exact arithmetic from two retained workbook cuts: net 1,600 vs. 2,200 USD minor units after caps and costs, with exact cell citations, changed terms, the last safe exercise time and a typed gap for independent award readback. The test fixes the expected result outside the employee message and confirms the duplicate source observation does not create another plan. The sibling PDF replay still wakes the Objective without claiming an eligibility decision. This is a synthetic, narrow workbook contract; it is not a qualified interpretation of arbitrary agreements, an owner approval, a settled award, a field result or a release-gate result.

## New evidence: exact approval invalidated before replanning

From `finnor-os` on the same disposable database:

```sh
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-eligibility-approval"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts tests/unit/private-equity-eligibility-distribution.test.ts
```

```text
 Test Files  2 passed (2)
      Tests  64 passed (64)
```

Run `823a3e89-34ff-45b8-82de-1c14914754c4`: `world-scope-823a3e89-34ff-45b8-82de-1c14914754c4.json` SHA-256 `194a29573b734e52b56d9c37684200d06cef2c62713418d9e9970f4938530c25`. The reviewed effect bound decision digest `sha256:9f0a314a3a39a815ca5e72b92d91cd99cfedd904a6df1fb13b4ac89fd8e9a8ef` into effect hash `4d7d75da0a67f00936c7a6839f7571a595f92a089cccf3e0e9f1b3668e795dac`. The ordinary orchestration confirmation rejects a mismatched effect hash and a different tenant owner, then records approval from the current Work owner. After another custody amendment, but before a new PlanRevision exists, the durable step cancels the approved effect with reason `Eligibility source head changed after decision` and zero dispatches. This replay does not certify provider execution or crash recovery.

## New evidence: disposable award execution and independent readback

From `finnor-os` on the same disposable database:

```sh
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-eligibility-provider"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts tests/integration/employee-work-visibility.test.ts tests/unit/private-equity-eligibility-distribution.test.ts
```

```text
 Test Files  3 passed (3)
      Tests  76 passed (76)
```

Run `0d477d00-45ca-44a3-8280-3cd766e47e47`: `world-scope-0d477d00-45ca-44a3-8280-3cd766e47e47.json` SHA-256 `6901716967cca08a5a6b0247579a2bd01b9ba81898bac0d6c153508eba518972`. The `eligibility-provider-independent-readback` observation records one provider submission, one separate GET of the persisted award, and a verified Business Effect. The transport acknowledgement alone does not verify the effect. The replay dispatches the exact approved effect with the governed step under the restricted worker role and invokes the installed observation handler with the durably enqueued job payload. The fixture explicitly opts into a loopback-only emulator; no production distribution, crash recovery, capacity settlement, recognized profit or release gate is established by this run.

## New evidence: crash after the provider may have accepted

From `finnor-os` on the same disposable database:

```sh
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-eligibility-crash"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts -t 'delivers the xlsx-crash'
```

```text
 Test Files  1 passed (1)
      Tests  2 passed | 62 skipped (64)
```

Run `aa90518d-ecfa-4bf3-8769-56aab68e0770`: `world-scope-aa90518d-ecfa-4bf3-8769-56aab68e0770.json` SHA-256 `5babf69b116828c20223fb9f462aafc5260712beb326a5f876af0d3bd5feaff4`. In both cases the emulator persists the award and kills the restricted execution process before acknowledging it. The invocation remains `request_may_have_left`. After the test expires the lease, native workflow recovery parks the step and enqueues read-only observation. Valid readback verifies the effect, completes the step, resolves the cases and is not repeated on observation replay. Unavailable readback keeps the effect `reconciliation_required` with open cases. Neither case can reclaim the step, and each submits exactly once. This replay does not bind a separate S5 shared-capacity reservation or establish its retention.

## Eligibility replay: disposable S5 capacity hold

From `finnor-os` with Node 22.22.3 and disposable PostgreSQL 18.4 on loopback:

```sh
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:55437/finnor
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-pr216-main-ebfe-signed-evidence"
FINNOR_TEST_MANAGED_EXTENSIONS=omit npm run db:migrate
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts \
  tests/integration/scope2-operator-controls.test.ts tests/integration/scope2-crash-matrix.test.ts
```

```text
 Test Files  3 passed (3)
      Tests  108 passed (108)
```

Final code commit `d94d3300485baccc8e63dbaeb7e2861b4c956086`, tree `2932b36a44f5a9e1886cedea05efc93a16ebc356`. This documentation update changes no code. Run `67bc0266-afc8-434d-ad4a-77490ca1161d`: `world-scope-67bc0266-afc8-434d-ad4a-77490ca1161d.json` SHA-256 `5039907c19503b9703f42fcae2011723bda8e439198e2cbb983636ee4172bc5e`; empty working patch SHA-256 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`. This is separate from the frozen 57-test baseline.

The signed `xlsx-crash-present` and `xlsx-crash-unknown` fixtures bind the exact approved Business Effect to one non-monetary `test-award-slot` reserved by the existing S5 owner. This is a **test capacity contract, not a firm capacity rule**. It is separate from the Objective action slot; the zero-action control still dispatches nothing. In both crash cases the award is persisted before the worker dies, and S5 rejects a competing request both after the crash and after lease recovery and unavailable readback. There is one POST per case. While readback is unavailable, reconciliation remains open and the original capacity stays held. In both cases, invoking the recovered observation job payload again when readback is available verifies the effect, completes the exact workflow step, and settles the same consumption once as `SETTLED_RETAINED`. Replaying that payload after verification neither polls nor settles again.

- `xlsx-crash-before-marker`: a worker crash rolled back the dispatch marker and the capacity binding. Recovery recorded a known pre-dispatch failure, failed the waiting award step as `failed_before_effect`, and resolved the existing case as `definitely_did_not_happen`. No capacity was consumed; there were no provider submissions or readbacks.
- `xlsx-expired-capacity-at-marker`: expiry rejected the transactional bind and was recorded as a typed `definite_pre_dispatch_failure`. The step failed as `failed_before_effect`, capacity state was unchanged, and there were no reconciliation cases, provider submissions, or readbacks.

In both pre-dispatch cases the exact award action became `failed`. The worker ran the original Objective again and its persisted inspection observed the terminal action failure instead of requesting another approval. Neither case consumed another Objective action slot.

**B — still unproven (owner input):** The real eligibility capacity mandate, including what resource counts, its units and scope, and who may use it, has not been supplied. The fixture does not establish that mandate, live authority, real provider behavior, qualified interpretation, recognized profit, installed-image qualification, or release readiness.

## New evidence: lost acknowledgement and early observation

From `finnor-os` on the same disposable database:

```sh
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-eligibility-review-fixed"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts tests/integration/employee-work-visibility.test.ts tests/unit/private-equity-eligibility-distribution.test.ts tests/integration/scope2-crash-matrix.test.ts
```

```text
 Test Files  4 passed (4)
      Tests  89 passed (89)
```

Run `0e42ed9f-2a22-482d-a34d-e38ff22d14a2`: `world-scope-0e42ed9f-2a22-482d-a34d-e38ff22d14a2.json` SHA-256 `15767829c4e2377e799ffbc57f1660740d77341112f24d3ae5b204562821037f`. `xlsx-timeout` persists the provider award but withholds the POST acknowledgement; execution parks and schedules readback without lease expiry. `xlsx-early-observation` holds the workflow step row locked across acknowledgement and runs the real acknowledgement observation payload while the step is leased. It performs no readback until the step is parked; replaying the acknowledgement job after parking still leaves the parked runtime job as readback owner. Both cases finish the exact step with one submission and one independent readback.

## New evidence: signed acquisition amendment and filing decision

From `finnor-os` on the same disposable database:

```sh
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-acquisition-source"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts tests/unit/private-equity-acquisition-funding.test.ts tests/unit/private-equity-eligibility-distribution.test.ts
```

```text
 Test Files  3 passed (3)
      Tests  75 passed (75)
```

Run `4e23d579-39a7-4604-8c51-4f1b3e88fcdc`: `world-scope-4e23d579-39a7-4604-8c51-4f1b3e88fcdc.json` SHA-256 `777f4b0c7316ac6040621a4830454351a7ee973719190b4d0440ee36369c5823`. The restricted installed worker consumes one real custody wake after signed HTTP delegation and session disconnect. On that same Objective it records the incumbent and amended costs, affected conditions, and last affordable closing day. Tampering with the separately signed filing produces a hold with an explicit filing evidence gap. These are development-profile evidence qualifications, not owner approval, provider execution, settlement, or a retained capacity reservation.

## New evidence: native V3 acquisition continuation and source currentness

```sh
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-acquisition-native"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts tests/unit/private-equity-acquisition-funding.test.ts tests/unit/private-equity-eligibility-distribution.test.ts
```

```text
 Test Files  3 passed (3)
      Tests  75 passed (75)
```

Run `a50bb079-dcb1-4e3d-912c-b1f9a3207fcf`: `world-scope-a50bb079-dcb1-4e3d-912c-b1f9a3207fcf.json` SHA-256 `18b6bc9cc21f6185baadc2dd19cf862b9679cabbb6556ca0f79727ffa382ceac`. After the acquisition wake, native V3 intake refuses a different decision digest despite signed legal acceptance of that specification. It accepts the exact current digest and source head on the same Work, then refuses currentness after a new signed amendment advances that head without waiting for another plan. This fixture has no authorized S5 envelope or provider operation. The replay proves native continuation currentness, not rejection of an approved acquisition effect, external execution, or crash recovery.

For the acquisition cutoff regression, rerun the command above with `FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-acquisition-cutoff-verified"`. It reports `Test Files  3 passed (3)` and `Tests  76 passed (76)`. Evidence `world-scope-4303a6d8-4329-45da-bce9-7fabab67bfb7.json` SHA-256: `59a46de1ca93091922b6b580d82448353e198f0fb6b30637a912da91df74f00c`. Intake refuses an otherwise admissible decision whose UTC cutoff has passed even though the Work grant remains valid; the same plan stays active and no closing programme is inserted.

The **separate, allocation-backed V3 closing fixture** uses the existing `lost-draw` case. From `finnor-os`, use Node 22 and point both Python variables at a Python 3.12 environment with the repository's `scripts/postz/w3/requirements-s3.lock` and `packages/epistemic-runtime/src/requirements-s5.txt` installed. Use a fresh evidence directory; the runner creates its own disposable PostgreSQL instance.

```sh
FINNOR_S3_PYTHON="$HOME/finnor-v3-numerics/bin/python" \
FINNOR_S5_PYTHON="$HOME/finnor-v3-numerics/bin/python" \
FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-native-lost-draw-retry" \
node --import=tsx scripts/v3/run-closing-e2e.mts --case lost-draw
```

Result: `"passed":true`, evidence `$HOME/finnor-v3-native-lost-draw-retry/results.json` SHA-256 `39a42fb3c4e41b600b7908208689af9124d0d60e5bc0f80fafe37c1bac1ddbf2`. The worker is killed after the test provider accepts the draw. With readback blocked, the programme stays unclosed and retains the original S5 consumption as `UNKNOWN_OUTCOME`. After independent readback becomes available, the programme closes with an exact settlement check and one provider draw request. The allocation belongs to the standalone fixture and does not authorize the acquisition Objective. This test does not prove an acquisition effect or indefinitely unavailable acquisition readback.

## New evidence: test-only S5-backed acquisition draw

From `finnor-os`, use Node 22 and Python 3.12 with `scripts/postz/w3/requirements-s3.lock` and `packages/epistemic-runtime/src/requirements-s5.txt` installed. Each V3 run creates a disposable PostgreSQL instance; use a fresh evidence directory and run cases serially because the Next.js development server uses the same build directory.

```sh
export FINNOR_S3_PYTHON="$HOME/finnor-v3-numerics/bin/python"
export FINNOR_S5_PYTHON="$FINNOR_S3_PYTHON"
FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-acquisition-stale-checked" \
node --import=tsx scripts/v3/run-closing-e2e.mts --case acquisition-stale

FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-acquisition-draw-recovery" \
node --import=tsx scripts/v3/run-closing-e2e.mts --case acquisition-lost-draw
```

`acquisition-stale` reported `"passed":true`. The SHA-256 of its `results.json` is `3f252d5d65eedca6e2a3d33452fa13f8a2035d3ed7d606986afc4489d1769056`. The owner confirms the exact acquisition draw; confirming the wrong effect hash returns 409. A later signed amendment advances the source head while the native closing plan is still active. The dispatch records `CLOSING_ACQUISITION_SOURCE_HEAD_CHANGED`, and the provider sees zero draw POSTs and no additional POSTs after that approval. The original prerequisite signature had already been executed.

`acquisition-lost-draw` reported `"passed":true`. The SHA-256 of its `results.json` is `f9a07b5678e9c9d3919c70d08e7eb6d2b553e76d8a2b1af8f7122b47f99c94d2`. The installed worker is killed after the test provider accepts the draw but withholds the response. After the original dispatch leases expire, the blocked-readback snapshot shows one physical draw, an open reconciliation case, a Business Effect in `reconciliation_required`, and the original S5 consumption and reservation in `UNKNOWN_OUTCOME`. Restoring readback lets the independent checker verify the original draw. The operation is `verified` by `read_after_write`, the original workflow step completes, the case resolves, and the S5 consumption is `RECONCILED`. The provider still records exactly one draw POST. This replay stops at draw settlement; it does not certify the rest of closing or completion of the whole Objective.

The fixture clears the test-only cash and borrowing envelope through the same existing S5 path as the standalone replay. The accepted native specification binds that allocation and its selected policy to the acquisition Work; the broker still requires its exact original consumption and checks the draw against the named legal entity, facility, and resource. The synthetic funding cap is not an allocation. The replay does not authorize capital in any live or protected environment, advance a release gate, or establish realized profit.

## Acquisition: full legal closing and original Objective completion

Both cases ran from a clean checkout of PR #208's pushed code commit `f3b94d87262ac9a6b80f5b210060da1408197d25`, tree `62e64cfaf6f7acdc81ffba4fcb7386eb85032304`. The follow-up commit recording these results changes only this Markdown file, not the replayed code. From `finnor-os`, use Node 22.22.3, the pinned Python 3.12 V3 numerical runtime described above, and fresh evidence directories:

```sh
export FINNOR_S3_PYTHON="$HOME/finnor-v3-numerics-312/bin/python"
export FINNOR_S5_PYTHON="$FINNOR_S3_PYTHON"
FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-acquisition-full-closing-f3b94d87" \
node --import=tsx scripts/v3/run-closing-e2e.mts --case acquisition-full-closing

FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-acquisition-stale-f3b94d87" \
node --import=tsx scripts/v3/run-closing-e2e.mts --case acquisition-stale
```

`acquisition-full-closing` reported `"passed":true` on disposable PostgreSQL. After signed delegation, the custody amendment satisfies the wait on the original Objective. The restricted worker records the successor decision, and native closing binds that exact decision and source version. The owner confirmation API rejects the wrong draw effect hash with HTTP 409 and accepts the exact hash. The worker and broker recheck currentness before provider dispatch.

The provider accepts one seller payment and withholds the response. The replay kills the worker after the durable egress marker and restarts it. While readback is blocked, the payment has an open unknown-delivery case, its S5 consumption and reservation remain `UNKNOWN_OUTCOME`, and neither rights transfer nor legal filing starts. The Work and Objective are not complete. Restoring independent readback reconciles the original payment once, without a second provider request. The replay then records one verified operation each for the signature, draw, payment, transfer of rights, and legal-effectiveness filing. Native publication produces a currently valid closing certificate. The original Work and Objective complete with the same input, Objective revision, and goal digest: both the matched source wait and the canonical verified-close criterion pass. The original finite allowance is granted at delegation and is not increased during recovery.

| Evidence | SHA-256 |
| --- | --- |
| `freeze.json` | `83218b74cbaf306f9644379c2f4798acf4da40985418abd1005179a89af0121b` |
| `results.json` | `92099ae690d3dd1f2056c46c58d2407194a8eea6203bb20efc1685ade98b503d` |
| `test-only-acquisition-full-closing/acquisition-source-decision.json` | `f6c7e77f352f95b472e793cf82ac594fb4aaaeff5c65c9d13c02f4ac2833d533` |
| `acquisition-full-closing/exact-approval.json` | `2f9f3299940b07d2af200ccae5d9deb65634030a748d004357ec0b4442eedb0d` |
| `acquisition-full-closing/blocked-readback.json` | `88bc232cf6d5dbb0b114a108aaf430adb23f5df4b4e64f5807feaf7b8e5b0ebc` |
| `acquisition-full-closing/verified-receiving-state.json` | `e41246d564554a929e7dd67101afd2d2ae1ee892123a00b060cda585690f5553` |
| `acquisition-full-closing/complete-canonical-close.json` | `3399d596101d1de77299471e380ee391c4e2fd72d1a60cfacf0ca98ddcce1aa9` |
| `provider-journal.jsonl` | `31deea72dfba22758be97bec253a475305236881bdbf1d0ac765ff29a544981f` |

The companion `acquisition-stale` run at the same source revision reported `"passed":true`. It inserted a later signed amendment after exact approval but before worker dispatch. The worker recorded `CLOSING_ACQUISITION_SOURCE_HEAD_CHANGED`; there were zero draw POSTs and no additional provider requests after approval. Its `results.json` SHA-256 is `7c54753648fe93e221dc7f7e694cb05d394a528835f52bd627167530d432acb6`, `freeze.json` SHA-256 is `5fb20de79caa486f77f2e97d6f9425300eaa9efbc1e750bcbdb80e41432867de`, and `acquisition-stale/refusal.json` SHA-256 is `2839a22120bc6c9e4e48379f62cfa61b91f3a3bb5fd2cf30310f76890906190c`.

This is authenticated development replay evidence, not proof of a mounted closing browser or installed image, qualified legal judgment, live capital authority, or a release gate. The readback becomes available again in this replay; indefinitely unavailable readback is not resolved.

## Final replay on merged main

The following runs used a clean checkout of main commit `2484a09a57787ea07e0af75cc5c1a8861ea50686` (the merge of PR #208), tree `a46743c3b763cd6af2fe623bd236636520c682d8`. The commit recording them changes only this document.

From `finnor-os`, with Node 22.22.3, the pinned V3 Python 3.12 runtime, and fresh evidence directories:

```sh
export FINNOR_S3_PYTHON="$HOME/finnor-v3-numerics-312/bin/python"
export FINNOR_S5_PYTHON="$FINNOR_S3_PYTHON"
FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-2484a09a-acquisition-full-closing" \
node --import=tsx scripts/v3/run-closing-e2e.mts --case acquisition-full-closing

FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-2484a09a-acquisition-stale" \
node --import=tsx scripts/v3/run-closing-e2e.mts --case acquisition-stale
```

Both closing invocations exited 0 with `"passed":true,"failure":null`. To rerun the signed operating-decision suite, use a separate disposable PostgreSQL 18.4 instance (loopback port 55432 in this run):

```sh
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:55432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-2484a09a-signed-evidence"
FINNOR_TEST_MANAGED_EXTENSIONS=omit npm run db:migrate
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts
```

| Replay | Pass count | Evidence | SHA-256 |
| --- | --- | --- | --- |
| Full closing | 1/1 case | `results.json` | `ef6a9d9ddbfe86079ebfc20f59b978fe39a663817a1e6e12fc8f128fbad6a8d3` |
| Full closing | | `freeze.json` | `630f3b4f4b4916445953d8d8846db2e2ee5350258ab95b6920a4b545b2e3e27f` |
| Stale approval | 1/1 case | `results.json` | `b3fe0e5f72bcdd2775e4197101f51c8b50ecb86341e464341cbbf0f792835082` |
| Stale approval | | `freeze.json` | `e06ecd482cce63ebd24fcfec08ab29d145f63b892962be08c33724801358692c` |
| Signed operating-decision suite | 1/1 file, 74/74 tests | `world-scope-3d943132-a369-40b5-993f-c31f6f3c5708.json` | `39c203f86b2520ce73c2db2eddffb643f9325a71e9de0ec908953573cd46a37b` |

The merged revision runs the expanded version of the signed suite. The historical 57/57 result at `f06630c92fd870fecaa36c1d35aeac01f308388d` is the separate frozen baseline above, not the merged-main denominator. These replays remain disposable and test-only; they do not establish installed-image qualification, qualified legal judgment, live authority, or release readiness.

## Diligence checkpoint: reported earnings and a typed evidence gap

From `finnor-os`, use Node 22.22.3 and the same migrated disposable PostgreSQL database as the Objective replay:

```sh
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-diligence-wake-checked"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts
```

The suite reported `71 passed (71)`. Artifact `world-scope-2ebd3c2b-81b8-4617-893b-6ad6c5275b4e.json`, SHA-256 `58761fdd517eeed29e5f3a1bfea2928fda472b1307bdb391e854775100319cf5`, records both diligence cases. A signed employee delegates against the original Deal and disconnects. After the exact custody revision, the restricted installed worker records one successor on the same Objective. The matched basis produces an exact reported change of `-1000001/2` USD with `primary_earnings_source_required`. The changed period and earnings definition produce no arithmetic and a `comparable_earnings_source_required` hold. The evidence includes both submitted assertions and the custody and decision pins.

This checkpoint does not verify the reported earnings, dispatch a primary request, prove an exact-version confirmation, or establish independent provider readback. V2 remains the owner of primary-source routing and verification.

## Diligence replay: governed primary earnings request and readback

From `finnor-os`, with Node 22.22.3 and the workspace dependencies installed, run:

```sh
FINNOR_V2_CASE_FILTER=delegated-earnings,primary-liability \
node --import=tsx scripts/v2/run-local.mts
```

The harness creates disposable PostgreSQL, a separate loopback source, and test-only owner-issued authority, consent, semantics, mandate, grant, and S5 allocation. Both selected cases reported `"status":"PASS"`; unselected cases are `NOT_RUN`.

- `run-2026-11-29T18-38-43-708Z/results.json`: SHA-256 `11a9e67dac7cbee6ddfea798b215e673d4d1b35ae429531ed1145d4a7c00c84e`
- `run-2026-11-29T18-38-43-708Z/actual-queue-source-meter-trace.json`: SHA-256 `fe015ffd8da66b5a3d29da87baf7ad2f8a1ec39517a6a663db4c2b5f3db9d377`

After signed employee delegation and disconnect, a custody revision wakes the restricted installed worker. The successor on the original Objective records a reported change of `-1000001/2` USD and the exact missing earnings assertion. The existing V2 `primary-submit` owner interface accepts the exact decision and assertion, not a missing or changed decision pin or the incumbent assertion. The V2 worker rechecks the active decision, source head, and Objective deadline before acquiring the source. The native request digest binds the decision pin and V2 governance references. The provider trace shows one acquisition followed by signed status and separate result readback; the independent V2 checker establishes the scoped USD 37 million ledger value.

The owner submission is the V2 authorization boundary, not a generic Business Effect confirmation. This replay does not inject a later amendment or a crash on the diligence lineage, establish live source-contact authority, or certify an audit opinion or the entire Objective.

### Diligence review regressions

Run these separately against fresh disposable PostgreSQL fixtures:

```sh
FINNOR_V2_CASE_FILTER=delegated-earnings,primary-liability,primary-nonfinal-provider-cost,cumulative-storage-accounting \
node --import=tsx scripts/v2/run-local.mts

FINNOR_V2_CASE_FILTER=delegated-earnings-contradiction \
node --import=tsx scripts/v2/run-local.mts
```

The first command exercises the three local cases; the nonfinal-provider-cost case is gated out in this harness mode.

- `run-2026-11-29T18-54-49-018Z/results.json`, SHA-256 `b8f571d418cf04bea02f3dba675b4ff9135a33504592f451988848837ad81fb6`: the exact Deal decision is rejected with HTTP 422 when submitted against another investment in the same company, and no programme is inserted. At the correct root, the original 50,000 microUSD acquisition hold fills the test grant. The signed 300 microUSD cost is reconciled before two paid 1,000 microUSD reads; the separate result readback still supplies the evidence.
- `run-2026-11-29T18-55-34-710Z/results.json`, SHA-256 `b541e150568482042faca856ae8db55ad4013abdee2a5d48124dfbb8d48cd53d`: the ledger disagrees with the reported USD 37 million; the existing mandate permits revalidation. The second acquisition points to the first, and the independent finding publishes `CONTRADICTED` with an exact USD 36 million ledger value.

With the disposable database environment above, the named-Deal regression runs without selecting a Deal in the request:

```sh
FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-named-deal-checked" \
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts tests/unit/private-equity-diligence-earnings.test.ts
```

The suite reported `75 passed (75)`. In `world-scope-957d9346-d99d-420a-8f9f-a90a3720634b.json` (SHA-256 `9c04e36760973efd3a8ce10320498583747d93b9a56867a0c6211fe3247ab876`), the installed worker wakes the original Objective and records the evidence gap against the same Deal as canonical inspection.

## Financing checkpoint: signed reserve and covenant timetable

From `finnor-os`, with the production API built (`npm run build --workspace @finnor/api`), the pinned V4 Python runtime at `FINNOR_S3_PYTHON`, and a fresh evidence directory:

```sh
FINNOR_V4_BOUNDARY_CASE=D_FINANCING_TIMING \
FINNOR_V4_EVIDENCE_DIR="$HOME/finnor-financing-timing-first" \
node --import=tsx scripts/v4/run-local.mts
```

- `results.json`: SHA-256 `d4934c164e996db997f0adbd8860ae32e0056bebdacf4323c02e1d05ef3196a4`.
- `boundaries/financing-timing.json`: SHA-256 `8750f2d242f358459b489167c0488bf7b565f07138b7660e581f049199bc7627`.

The installed restricted worker independently checks an amended signed timetable against the preceding signed execution on the same commitment. The publication pins the exact source events and terms digests. A covenant observation one microsecond after the required test instant makes zero capacity eligible for that commitment; a report for the exact instant satisfies the test, but the zone remains `EXACT_REAPPROVAL_REQUIRED`. A reserve funding date beyond the approved reserve tranche's deadline is `OUTSIDE_TIMING_BOUNDS`. This is a timetable checkpoint: it does not prove reserve funding, amendment invalidation after actual effect approval, provider dispatch, or crash recovery.

The V4 draw-binding preflight uses the same command with a fresh `FINNOR_V4_EVIDENCE_DIR="$HOME/finnor-financing-binding-first"`. In `results.json` (SHA-256 `2f1cbbbe9d84c89b0c57e711f09a4e0cd43a569b21c036fa1e04a3a8feb89f6f`), it refuses a different Work, an amount outside the exact currency scale, an independently checked commitment without eligible capacity, and the old publication immediately after a new signed execution arrives with the worker stopped. This is a preflight regression, not an approved draw or a V3-to-S6 handoff.

Run the same command with `FINNOR_V4_EVIDENCE_DIR="$HOME/finnor-financing-timing-review-after"` for the checker regressions. A later signed report measured at the wrong instant does not replace the valid scheduled report. A separately keyed provider issuer lacking `EXECUTE_COMMITMENT` passes source authentication but cannot replace the authorized timetable incumbent. The first case exercises signed source intake; the second uses the same intake verifier and independent checker on a counterfactual snapshot. This fixture does not have eligible capacity to dispatch.

- `results.json`: SHA-256 `8e7118c3e4cd95326e1a70bb5c82812557a4b70085afa8da3aeea053dc236ebf`.
- `boundaries/financing-timing-scheduled-observation.json`: SHA-256 `486e849d65e0ab7c5b5529245083d72407d152d399f04593058166ac8bfd6160`.
- `boundaries/financing-timing-incumbent.json`: SHA-256 `eff5bcbdc1245569cb9c8f845a982ebc415a9210f8140cfc2d5c64fb89e9ae0b`.

Run the same command with `FINNOR_V4_EVIDENCE_DIR="$HOME/finnor-v4-late-covenant-fixed"` for the late-failure replay. The enrolled issuer submits a signed pass by the reporting deadline, then reports a failure for the same test instant after the deadline. Before the fix, the independently checked result left the condition satisfied. After the fix, the same test is unsatisfied and has zero eligible capacity, even after a later signed pass outside the reporting window. The wrong-instant and unauthorized-incumbent controls still pass.

The test-only facility-backing preflight uses the same V4 boundary case:

```sh
FINNOR_S3_PYTHON="$HOME/finnor-v4-numerics/bin/python" \
FINNOR_V4_BOUNDARY_CASE=D_FINANCING_TIMING \
FINNOR_V4_EVIDENCE_DIR="$HOME/finnor-v4-test-facility-native-hold" \
node --import=tsx scripts/v4/run-local.mts
```

The disposable S5 owner publishes borrowing-headroom resources against the signed principal and reserve facility digests on the original financing Work. The current V4 publication and its exact timetable allow the checked binding of a USD 1.00 draw. While an actual S5 reservation holds USD 1.00 on the same backing resource, the checker reports `SHARED_CAPACITY_EXCEEDED:debt-capacity` and refuses an unreserved binding. Releasing that hold restores the exact binding without changing the publication. A later signed execution invalidates the old publication reference before the worker republishes. The test-only resources do not convey live authority. This preflight does not exercise V3 effect approval, egress, settlement, or crash recovery.

- `results.json`: SHA-256 `a2349f952867fccff8f038f2d73c8938535b11994914057406b4442a34fc6d84`.
- `boundaries/financing-test-facility-backing.json`: SHA-256 `ce8ac509502629bc2b4a5939f11d59a73a7602547a6fd74e36964d885b4e9e65`.
- `boundaries/financing-test-facility-held-capacity.json`: SHA-256 `288c75035e7191abca0f4e5786cbcc1333bfcbd92c2c2cfdf7b19789e709cb38`.

- Before the fix, `finnor-v4-late-covenant-reproduced/boundaries/financing-timing-late-failure.json`: SHA-256 `cbf952cf9c4d906800c39faf081bf79b3f037cc494aaf213022919eb026471b4`.
- Fixed replay `results.json`: SHA-256 `57d72abd935a0c1a6c61fdf957aacff814dceeeca3bc36d813e0f3adeca11ee3`.
- Fixed replay `boundaries/financing-timing-late-failure.json`: SHA-256 `a8be94b67fbeb50768eccfd205b50af077131ca84bc57d68778486edaa570b17`.

## Financing: native V3 draw on the original Objective

From `finnor-os`, with Node 22 and the pinned V3 numerical runtime, run these cases serially with fresh evidence directories:

```sh
export FINNOR_S3_PYTHON="$HOME/finnor-v3-numerics/bin/python"
export FINNOR_S5_PYTHON="$HOME/finnor-v3-numerics/bin/python"
FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-financing-stale-4" \
  node --import=tsx scripts/v3/run-closing-e2e.mts --case financing-stale
FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-financing-lost-draw-2" \
  node --import=tsx scripts/v3/run-closing-e2e.mts --case financing-lost-draw
```

Each case uses the original custody-woken Objective, its existing Work and input, and the actual V4 owner publication with an `EXACT_REAPPROVAL_REQUIRED` timetable. The closing worker compiles a genuine S6 `financing_draw` and records the original S5 consumption in the effect transaction. The independent binding check credits only the quantity held for that draw against the exact signed facility backing. Unrelated and unknown-outcome holds are not credited. The resources and provider are disposable and cannot authorize a live draw.

The stale case rejects an incorrect effect hash with HTTP 409, accepts exact owner approval, then adds a later signed facility execution. The worker rejects dispatch with `FINANCING_DRAW_PUBLICATION_NOT_CURRENT`; the provider sees zero draw POSTs.

- Stale `results.json`: SHA-256 `9df6de49794a25977f8fac0a27d78b0768ab6bd88502202190a6b0007341fc22`.
- `financing/exact-checked-publication.json`: SHA-256 `3200e9a36f40cdbeec82950a84df86acd651ee6282f597ed7506041804be1ab6`.
- `financing/native-origin-and-approval.json`: SHA-256 `397bbfaf281a1a22d17ebb0718052da180371cd3ffeda1e7ae4a0e2ad86a12f7`.
- `financing-stale/exact-approval-and-amendment.json`: SHA-256 `07fd842ff1900019cfcc8514b961288d2de33bbcb0b8f307d8cfddc53b821ea6`.
- `financing-stale/refusal.json`: SHA-256 `1f88a0d36e3b431fa1f389be930c86e1bdc38ecec881a5f6c2540ad77ab6bc21`.

The lost-draw case kills the installed worker after the provider accepts the native draw and before the provider responds. With readback blocked, the original effect is `reconciliation_required`, its unknown-delivery case is open, and its S5 consumption and reservation are `UNKNOWN_OUTCOME`. Restoring readback verifies the independently signed draw observation on the original effect, completes one workflow step and reconciles one S5 consumption. There is exactly one physical draw POST across both recovery states. This is not proof of full legal closing or Objective completion.

- Lost-draw `results.json`: SHA-256 `736850edd6b628e40b3c11a2bb37e9bedae0a74380be56d983baa518d447f513`.
- `financing/exact-checked-publication.json`: SHA-256 `5882ac03ec10cf619d888edc0794e284c1b0877fc4293eb5c10e8153e3a6b9cd`.
- `financing/native-origin-and-approval.json`: SHA-256 `4e8092bb8c5a7232154ab85bd1efefe397366537332ba03ea0fe7a795b68cca4`.
- `lost-draw/killed-original-worker.json`: SHA-256 `5630c07dc13477324aeb0f64d4e05c1f7fb93a0fceb8c3688fe42e36014a4a06`.
- `financing-lost-draw/blocked-readback.json`: SHA-256 `ed016e5f353d4d8280bfcb552951749679c1d96a7ac2ba0a4269125382e044c6`.
- `financing-lost-draw/verified-once.json`: SHA-256 `54468c4666241020a20a9567b9294c2c9c28f1813b51cbe58439ca669296c72d`.

To exercise an amendment **before** closing submission, keep the same numerical runtime and run:

```sh
FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-stale-intake-after" \
  node --import=tsx scripts/v3/run-closing-e2e.mts --case financing-stale-intake
```

Before the intake fence, the stale request returned HTTP 202, inserted a programme, and replaced the original plan. With the fence it returns HTTP 409 `FINANCING_DRAW_PUBLICATION_NOT_CURRENT`: zero programme inserts, S5 consumptions, or provider POSTs, and no change to the prior plan.

- Stale intake `results.json`: SHA-256 `b2e6f49fedb2b57dd1d3f520ce3d765abe70c65961c326d4dde95d991a52318a`.
- `financing-stale-intake/refusal.json`: SHA-256 `9a7fa448db23f38c83486e4445a18ff1867de5a0c21048080509b5320766ea1f`.

With the migrated disposable PostgreSQL environment used by the Objective replay above:

```sh
FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-native-financing-planner-after" \
  npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts
```

The generic chat planner neither advertises nor selects `financing_draw`, even if the model returns one; the action remains registered for native closing. The suite passed 73 tests. The `native-financing-chat-fence` observation is in `world-scope-5552e2dc-353a-427a-9623-1fa9df3daf17.json`, SHA-256 `1470aeeccbc953d426cffd7173a861617203109b33ac1699557a4a46a5fa8367`.

To verify accounting across a later amendment, use the same V3 numerical runtime:

```sh
FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-financing-accounting-after" \
  node --import=tsx scripts/v3/run-closing-e2e.mts --case financing-accounting
```

The original Objective's draw is independently verified, and V4 accepts a separately signed funding observation on the exact original terms and draw effect. Before the fix, a later signed amendment changed the reported received amount from `8000000000` to `0` minor units. After the fix the amount remains `8000000000` with zero unknown funding and exactly one provider draw. The checker matches qualified executed terms from the same commitment history; it does not treat the historical publication as current dispatch authority.

- Accounting `results.json`: SHA-256 `c1eedf488c375923b127865c77e646f8fe9650beb5d3ffa13b8dd21bfb02a86f`.
- `financing-accounting/amended-accounting.json`: SHA-256 `dbecad65144ce514b3cec62c50678899e161dc3e537e81fabf683b3ce0b6c75e`.

## Exit: exact closing condition and independent receiving settlement

From `finnor-os`, with the pinned V3 numerical runtime and a fresh evidence directory:

```sh
FINNOR_S3_PYTHON="$HOME/finnor-v3-numerics/bin/python" \
FINNOR_S5_PYTHON="$HOME/finnor-v3-numerics/bin/python" \
FINNOR_V3_EVIDENCE_DIR="$HOME/finnor-v3-exit-disbursement-first" \
node --import=tsx scripts/v3/run-closing-e2e.mts --case exit-lost-disbursement
```

A signed announcement alone neither satisfies the receiving-settlement predicate nor releases payment while the exact professional closing condition is missing. After the qualified counsel attests the condition, the test provider accepts one governed disbursement and withholds its response. The worker is killed after the physical egress marker is durable. With independent readback blocked, recovery leaves an open unknown-delivery case, the effect in `reconciliation_required`, and the original S5 consumption and reservation in `UNKNOWN_OUTCOME`. When readback is restored, the independently signed `SETTLED_RECEIVED` evidence matches the exact money and receiving account, completes the original step once, and reconciles the consumption without another payment. This is disposable receiving-state evidence, not authority for live disbursement or proof of full closing.

- `results.json`: SHA-256 `70f5fc52b28518f5599cbe20da6be2e7daeb84514d66ad8381f6e1d2fa665a58`.
- `exit-lost-disbursement/blocked-readback.json`: SHA-256 `3062124a61a3c2d8580cb97946084d2fade5cff3bcedb37f8f4db295f688628f`.
- `exit-lost-disbursement/verified-receiving-state.json`: SHA-256 `d49915ad46a56440cee06be88924b4b4aafc4b36bbb4dd02bdae33751a440186`.

## Sourcing: test-only indication with exclusivity held as evidence

This replay is separate from the frozen 57/57 baseline and does not change it. On the same disposable database and migration head, with a fresh evidence directory:

```sh
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-delegated-sourcing-evidence"
npx vitest run tests/integration/pe-objective-world-scope.test.ts -t sourcing
```

```text
 Test Files  1 passed (1)
      Tests  12 passed | 83 skipped (95)
```

The 12 are the 9 cases below plus `sourcing-replaced-by-rebate`, `sourcing-mixed-loses-tab` and `rebate-removes-sourcing-tab`, which the name filter also selects; those three are described in `docs/release/portfolio-service-rebate-replay.md`.

Inputs are the synthetic workbook `tests/artifact-corpus/sourcing-indication.ts`, sheet `Sourcing Indication TEST v1`, whose first cell must read `TEST_ONLY_SYNTHETIC_SOURCING_FIXTURE`. Its screen ceiling is a test value, not the canonical V1 `functional-allocation.json` or `verification-plan.json`, which were not supplied. Any other workbook is not read as sourcing.

The signed employee Objective waits on the workbook's source-revision event. The installed worker wakes once and writes successor PlanRevision 2 against the incumbent. Its `sourcingDecision` binds the exact source version, byte SHA-256 and cell anchors, and its digest is in `canonicalVersions` as `objective.sourcing_indication`. The revision adds a signed LOI and a counterparty exclusivity assertion. The decision still records `exclusivity: { status: "evidence_hold", kind: "exclusivity_terms_required", governingTermsSupplied: false, issuerScopeSupplied: false, reason: "signed_loi_is_not_exclusivity_proof" }`. Its only effect is `submit_sourcing_indication`: one non-binding test indication to the loopback `sourcing_indication_test` provider, carrying `exclusivity: "evidence_hold"`.

- `sourcing`: a wrong effect hash, an approval without typed confirmation and an approval by a non-owner are all refused. The owner approves the exact hash. The workbook is then amended, and execution cancels the effect with `Sourcing source head changed after decision` and 0 dispatches.
- `sourcing-execute`: one POST, then the effect is verified only after an independent GET readback matches the approved digest, value and `evidence_hold`.
- `sourcing-zero-actions`: with an Objective action budget of 0, the same decision is recorded but no action, effect or reserved step is staged, and the provider sees 0 submissions. With a budget of 1, the approved indication holds the Objective's only action reservation (key `sourcing:<planRevisionId>`), and dispatch requires that reservation to still be current.
- `sourcing-crash-present`: the executor is killed after the provider accepts the request. Recovery reconciles through readback, verifies the effect once and opens no case. A second observation changes nothing, and the provider sees 1 submission.
- `sourcing-crash-unknown`: the executor is killed after the provider accepts the request, and the provider's GET then answers 503. Recovery records `reconciliation_required` with an open case, the step cannot be claimed again, and the provider sees 1 submission and 1 readback. The provider then becomes readable and the same observation job runs again. Its GET matches the approved receipt, so the operation, effect and receipt become `verified`, the action `completed`, and every case for the effect is `resolved` as `happened_as_intended` by `system:external-observer`. The workflow step becomes `completed` with execution state `verified` and the run `completed` (see the late-reconciliation section below). A further run changes nothing and does not read back again. The provider sees 1 submission and 2 readbacks, and the Objective still holds exactly 1 action reservation.
- `sourcing-crash-absent`: as `sourcing-crash-unknown`, but the test provider drops the request it accepted. Once readable, its GET answers 404. The disposable provider gives no definite-absence signal, so a 404 is not proof the indication never happened: the effect stays `reconciliation_required`, the action `needs_human_review`, every case stays open, the step stays `failed` as `reconciling` and the run `failed`, and nothing is re-sent. Each further observation reads back once more and changes nothing.
- `sourcing-timeout`: the provider keeps the request but never acknowledges it. The integration operation is `unknown`, the step parks in `waiting_observation` with no readback, and the effect is verified only by the later independent GET. The provider sees 1 submission.
- `sourcing-early-observation`: the acknowledgement lands while the step row is still leased. The observation job that runs then does no readback; after the step parks, the durable observation job reads back once and verifies the effect. The provider sees 1 submission and 1 readback.
- `sourcing-sharepoint`: the workbook is a mapped `microsoft_graph` `microsoft_drive_item` recorded locally (no Microsoft Graph call), created by the worker's system user rather than the employee. Sourcing accepts it only when both source versions carry the mapped drive item's id and provider, the same rule eligibility uses (`wakeDocumentReadable` in `document-wake.ts`). Approval refusals and amendment cancellation then behave as in `sourcing`.

Recorded run `a519911f-b44d-47e6-a437-6ba23cc8caa6`: evidence JSON SHA-256 `13ad8e316a225a0a91dfd05bcfab35b34359039c691da1bc072b2048f09870d6`.

Not proven by this replay:

- The owner's canonical V1 `verification-plan.json` and `functional-allocation.json`. The owner has none to supply; the cited public-source versions below are not those artifacts, and the synthetic screen is a labelled test threshold only.
- Exclusivity for the synthetic opportunity. No governing terms or issuer scope exist for it, so a signed LOI or a counterparty assertion leaves it on hold. Cited terms exist only for the public SoundThinking/Transom transaction below, which is not wired into the delegated effect.
- Any real counterparty, banker or issuer receipt, any binding offer, or the commercial or legal effect of an indication.
- A real SharePoint tenant, webhook or Microsoft Graph read for sourcing. The provider-observed case uses a locally recorded mapped drive item.
- Closing a case as `definitely_did_not_happen`. The disposable provider cannot say an indication is definitely absent, and no operator resolution is replayed, so an absent indication leaves the case open.
- Production authority, client data, spending, external authority, the release gate, the field-test ledger and the sealed pilot cohort.

### Sourcing inputs from cited public filings

The owner has no canonical sourcing inputs or exclusivity terms. These inputs are built only from SEC EDGAR filings for one public transaction, SoundThinking, Inc. (CIK 0001351636) and Transom Capital Group, LLC. Every file says `inputClass: "public_source_cited"` and `ownerCanonical: false`. They are not the owner's canonical V1 artifacts.

| Source | Form / exhibit | Accession | SHA-256 |
|---|---|---|---|
| `sc-14d9.htm` | SC 14D9 | 0001140361-26-040184 | `bc91dbffd7c31d1c7b1daff58a919c5bc868deb7f68eb0f8192180ebafb8ca02` |
| `sc-to-t-ex-99-d-7.htm` | SC TO-T, EX-99.(D)(7): exclusivity agreement of 2026-06-11 with its 2026-07-10 extension | 0001140361-26-040176 | `f651022d93326bf73e24e7ff13e71eb3cae84fa7011195b95eef8dffeed4a6c6` |
| `sc-to-t-ex-99-d-8.htm` | SC TO-T, EX-99.(D)(8): exclusivity agreement of 2026-08-27 | 0001140361-26-040176 | `b2664e6e7f7dd63691691521d5da2b6a4010424f7b01f1270482d768b5354551` |

The files are under `tests/artifact-corpus/sec/soundthinking-transom-2026/`. `sources.json` pins the URL and bytes of each source. `issuer-scope.json`, `exclusivity-terms.json`, `verification-plan.json` and `functional-allocation.json` give each fact with a verbatim quote from a pinned source. `evaluatePublicExclusivity` (`packages/private-equity/src/economic-orchestration/sourcing-public-exclusivity.ts`) uses the terms only when every source hash and every quote checks out. Otherwise it returns `{ status: "evidence_hold", kind: "public_citation_unverified" }`.

`npx vitest run tests/integration/sourcing-public-inputs.test.ts` reported `4 passed (4)`:

- `P-CUSTODY`: all sources match their pins and all quotes appear verbatim.
- `P-TAMPER`: one appended byte, a quote changed from $11.00 to $12.00, an input claiming to be owner-canonical, or an agreement with no cited outside date each give a typed hold.
- `P-WINDOWS`: exclusivity is in force on 2026-07-15 under the 2026-06-11 agreement as amended (ends no later than 2026-07-18T06:59Z, earlier on a definitive agreement or an adverse price proposal). It is in force on 2026-08-30 under the 2026-08-27 agreement (ends no later than 2026-09-04T06:59Z). It is not in force on 2026-06-10, on 2026-08-01, or on 2026-11-30. Delaware law governs.
- `P-SCOPE`: the issuer, common stock CUSIP 82536T107, the counterparty and the carve-out for a sale of only the CrimeTracer business all come from cited text.

Evidence: `sourcing-public-evidence.json` (SHA-256 `5309b364b008199330fb4d2f7f417068ff540f0d8c5d814454396c0ccecbd7d1`), written to `FINNOR_SOURCING_PUBLIC_EVIDENCE_DIR` or the OS temp directory.

Not proven with these inputs:

- Whether the owner would accept public-filing inputs as canonical V1.
- Exclusivity start times. The agreements give dates only, so each window is taken to start at 00:00 Pacific on its effective date.
- Whether an adverse price proposal or a written termination notice ended the first agreement early. The filings state the condition, not whether it happened.
- Running the delegated sourcing effect against this transaction. The governed path still runs only on the synthetic opportunity, and nothing is sent to any real party.

## Late reconciliation settles the workflow step and run

When observation cannot read the provider, it fails the step with execution state `reconciling`, the run becomes `failed`, and a reconciliation case stays open. Observation settlement used to move only steps in `waiting_observation`. So when a later readback verified the effect and resolved the case, the step and run stayed `failed` while the effect, action and receipt were verified.

Now, once every operation member of the effect is verified, the shared external observer (`settleExternalEffectObservation`) also completes a step that is `failed` as `reconciling` in the same dispatch generation. The step becomes `completed` / `verified`, its terminal reason is cleared and its receipt is finalized with the observation. The run reopens only when no other step in it has failed, and `advanceWorkflow` then settles the run and its command. A step that failed for any other reason, or in an earlier dispatch generation, is not touched. This applies to every stage whose effects settle through that observer, not only sourcing.

From `finnor-os` on a freshly migrated disposable database:

```sh
npx vitest run tests/integration/external-effect-observation.test.ts
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-late-settle-evidence"
npx vitest run tests/integration/pe-objective-world-scope.test.ts -t crash
```

```text
 Test Files  1 passed (1)
      Tests  4 passed (4)

 Test Files  1 passed (1)
      Tests  7 passed | 88 skipped (95)
```

- `external-effect-observation`: an effect read back as `unknown`, then `present`, ends with step `completed`, run and command `completed`, action `completed` and its case `resolved` as `happened_as_intended`. Running the same observation again changes nothing. If the worker dies after the step completes but before the run advances (emulated by setting the run back to `running` and the command to `failed`), the retried `observe_external_effect` job sees the operation already verified and advances the run, with no further readback. When another step in the same run has already failed, the verified step completes but the run stays `failed`.
- `xlsx-crash-unknown` (eligibility award): after the open case, the provider becomes readable and the same observation job runs again. The effect becomes `verified`, the action, step, run and command `completed`, and no case stays open. The provider sees 1 submission and 2 readbacks, and a further observation reads back no more.
- `sourcing-crash-unknown`: the same, with the sourcing indication, as described above.
- `sourcing-crash-absent`: a 404 readback verifies nothing, so the step stays `failed` as `reconciling` and the run `failed`.
- The `-t crash` filter also selects `xlsx-crash-present`, `sourcing-crash-present`, `rebate-crash-present` and `rebate-crash-unknown`, which are unchanged.

Recorded run `be54f963-e648-464a-ac53-d16a1212e4e3`: evidence JSON SHA-256 `c39e2792142a1451e16d12a5ee7f54ebc31c4335fa0c7495e043ce39eadb3996`.

Not proven by this replay:

- Closing a case through an operator resolution or a `definitely_did_not_happen` observation. Neither path completes or reopens the step here.
- Resuming later pending steps in a multi-step run after a late verified reconciliation. The replays here use single-step runs; `advanceWorkflow` would enqueue the next pending step, but no replay shows it.
- A real provider, tenant or Microsoft Graph read.
