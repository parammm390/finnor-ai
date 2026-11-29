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
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-eligibility-decision"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts tests/unit/private-equity-eligibility-distribution.test.ts
```

```text
 Test Files  2 passed (2)
      Tests  63 passed (63)
```

Run `56562d51-ef80-42f4-9cfe-6d5534d66e2e`: `world-scope-56562d51-ef80-42f4-9cfe-6d5534d66e2e.json` SHA-256 `a95fe05a4f2e1709a9dede69294b7656b8b63f48a7cca65b48068436d907e7ef`. The `signed-installed-worker-eligibility-distribution` observation records the decision on PlanRevision 2 with digest `sha256:81613cddf2ce3020c4b2b5c51bffe9a5684296de0e435c45b7bc8aee92c11ff7`. Run IDs, source revisions and receipt digests are specific to each generated run.

After the signed employee session disconnects, restricted `finnor_worker` consumes the real custody wake once. The successor PlanRevision records the declared eligibility terms and exact arithmetic from two retained workbook cuts: net 1,600 vs. 2,200 USD minor units after caps and costs, with exact cell citations, changed terms, the last safe exercise time and a typed gap for independent award readback. The test fixes the expected result outside the employee message and confirms the duplicate source observation does not create another plan. The sibling PDF replay still wakes the Objective without claiming an eligibility decision. This is a synthetic, narrow workbook contract; it is not a qualified interpretation of arbitrary agreements, an owner approval, a settled award, a field result or a release-gate result.
