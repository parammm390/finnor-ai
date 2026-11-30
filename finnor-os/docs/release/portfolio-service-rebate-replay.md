# Portfolio operating decision: vendor service rebate

This is the portfolio-operations slice of §§5, 17 and 19–21 of the operating design. It reuses the installed document wake, Work Objective, plan, approval, durable execution and observation owners from the delegated-decision path.

## Frozen replay before the portfolio changes

PR 208 revision `15fff0490e170ebf377e8f8163fdb616645010e9`, clean working tree, Node 22.22.3, disposable PostgreSQL 18.4, application migration head `postz_zzzzz_specialist_reader_policy_acl.sql`:

```text
 Test Files  1 passed (1)
      Tests  66 passed (66)
```

Run `44a66951-aaea-44be-819e-7118ce1932dd`, receipt SHA-256 `10b4148505f83319a483daabf5ba4e1e84e6363e4e43ae2539f4fe51a630d6d5`, empty patch SHA-256 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`. This is the checked-in signed integration replay, not an exact replay of the attachment's original-filing probe: the supplied design text refers to a separate evidence ZIP that was not supplied. This does not replace the historical frozen baseline in [the delegated-decision replay](delegated-decision-replay.md).

## Reproduce

From `finnor-os`, start the repository's disposable local database with `npx --no-install tsx scripts/dev-db.ts`. In a separate shell, run:

```sh
export DATABASE_URL=postgres://finnor:finnor@127.0.0.1:5432/finnor
export VITE_CONFIG_NATIVE_IGNORE_WARNING=true
FINNOR_TEST_MANAGED_EXTENSIONS=omit npm run db:migrate
export FINNOR_PE_OBJECTIVE_EVIDENCE_DIR="$HOME/finnor-portfolio-rebate-evidence"
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts -t 'delivers the (rebate-|sourcing-(mixed-loses-tab|replaced-by-rebate)|xlsx-adds-rebate-tab)'
sha256sum "$FINNOR_PE_OBJECTIVE_EVIDENCE_DIR"/world-scope-*.json
```

For the frozen replay, use the base revision, a different evidence directory and the same Vitest command without the test-name filter. The receipt records the source commit, any working-patch digest, runtime versions and the observed decisions, approvals, effects and reconciliations. IDs and receipt hashes vary by run.

On disposable PostgreSQL without `pg_cron`, export `FINNOR_TEST_MANAGED_EXTENSIONS=omit` before running the regression suite, not just before `npm run db:migrate`. The workforce-concurrency suite also runs migrations on its own database.

## Recorded portfolio replay

```sh
npx --no-install vitest run tests/integration/pe-objective-world-scope.test.ts \
  tests/integration/external-effect-observation.test.ts \
  tests/integration/scope1-orchestration-concurrency.test.ts
```

```text
 Test Files  3 passed (3)
      Tests  90 passed (90)
```

Run `6fb492e6-aec3-4d58-9535-6d56832744f5`, receipt SHA-256 `7437c2cc9cd6d7f7416cfa29902c38f2d24edd02807aa0f59baa81a91bda8b5d`, code patch on the frozen revision SHA-256 `0050c9ef2167375b7142dbc180fbf7fa984fa8463f7a8b8f69670587f04fa8c3`. The patch excludes this documentation.

The focused command above produced `Tests  12 passed | 82 skipped (94)` for the independent completion and filing-custody extension. Run `85aaefab-5061-48fb-9a63-7044f4fef01b` used base `401e34c1ef95a31c85e8a966669d243171c4de3f`; receipt SHA-256 `52edfc8b9877e1ab1f6db7d7cfe31aeedae2662b783b4887a657eafa5eab2257`, working patch SHA-256 `bc9fb528825916c6264c050a29485d9d80fe661233024f0d3850e09c133bedeb`. The receipt separately hashes the then-untracked filing corpus and replay fixture.

## Fixture and independent assertions

The signed employee delegates whether to exercise a revised vendor service rebate, then disconnects. The restricted installed worker consumes the actual source-custody event once for the same Objective; re-ingesting the same revision does not create another plan. The ordinary case uses a mapped provider document in the disposable environment, not a network call to SharePoint.

- For workbook decisions, specify `successCondition.documentDecisionKind` as `sourcing`, `eligibility`, or `portfolio_rebate` at delegation. The incumbent plan's compiled GoalSpec binds that kind. A plan without the binding does not dispatch to these workbook evaluators; recompile from an explicit Objective before relying on workbook wakes. The mixed-workbook replays verify that dropping a sourcing tab keeps a sourcing Objective on hold, while adding a rebate tab neither blocks ordinary eligibility nor changes the resulting effect into a rebate claim.
- The workbook declares one contract, entity, currency and closed service period (2025-01-01 through 2025-04-01 exclusive). The retained incumbent's 11 eligible units at 300 USD minor units, capped at 2,500 minus 900 costs, yield 1,600. The successor's 15 units at 300, capped at 3,200 minus 1,000 costs, yield 2,200: an improvement of 600. The approved claim amount is the gross credit of 3,200, not the net decision estimate or recognized profit.
- The decision binds both original byte digests, cell anchors, the same Work and Objective, the outgoing plan, the trusted source event and decision time. The latest safe claim time is the stated deadline less the revised processing lag (45 minutes). The method holds on incomparable entity or period, an open service period, or an elapsed deadline.
- The owner reviews and confirms the exact effect hash through signed HTTP. After another custody amendment, the durable executor invalidates that approval before any dispatch even without a successor plan. An HTTP acknowledgement is not verification. A separate provider GET must report the exact entity, service period, currency and posted credit after the service period; an acknowledged 3,100 credit cannot verify a 3,200 claim.
- The provider test kills the execution process after the provider may have accepted and before it acknowledges. Native recovery reads the existing provider operation once. An exact posted credit verifies it without another submission. Unavailable readback remains in reconciliation, with no repeat dispatch.
- For an Objective delegated to verify the exact vendor credit, the active plan completes only when the completion proof cites its independently verified Business Effect. The ordinary and recovered exact readbacks both complete the Objective and Work. A wrong credit or unavailable readback leaves the Objective open, without a completion proof, with `portfolio_rebate_readback_divergent` or `portfolio_rebate_readback_unknown`. Other accepted success criteria are still enforced; an explicit manual criterion is not waived.

## Public filing evidence

The signed replay separately records the four Spirit Airlines disclosures cited in §19: the [agreement 8-K](https://www.sec.gov/Archives/edgar/data/1498710/000149871024000142/save-20240326.htm), the [April guidance exhibit](https://www.sec.gov/Archives/edgar/data/1498710/000149871024000151/investorupdate240415.htm), the [Q1 10-Q](https://www.sec.gov/Archives/edgar/data/1498710/000149871024000162/save-20240331.htm), and the [FY 10-K](https://www.sec.gov/Archives/edgar/data/1498710/000149871025000008/save-20241231.htm). The original response bytes are archived as gzip in [the SEC corpus](../../tests/artifact-corpus/sec/spirit-2024). The [replay fixture](../../tests/integration/fixtures/portfolio-public-evidence.ts) records exact URLs, UTC retrieval times, and SHA-256 of the decompressed bytes. It verifies these hashes before citing the disclosures, and records typed holds for missing or mismatched originals. The receipt binds this public evidence alongside, not as an input to, the signed synthetic decision.

The 8-K and exhibit provide liquidity and operating-expense estimates, not realized profit. The 10-Q reports $30.6M agreed, $17.8M recognized, $1.6M in expense offset and $16.2M reducing asset basis. The 10-K reports $150.6M in credits, $122.2M reducing asset basis, $28.4M of direct expense offset and $11.4M of lower depreciation. The replay cites the issuer, period and USD tag anchors and collapses the identical duplicate Q1 $17.8M tag. This is a scoped replay of the newly retrieved public filings, not the unavailable historical evidence ZIP or a general-purpose filing parser.

The disclosures leave typed gaps for settlement timing, disruption net economics, controller-recognized net profit, the causal counterfactual, FINNOR attribution, owner-canonical authority and applicability to the synthetic claim. The workbook does not qualify arbitrary agreements, attest the incumbent as the firm's executable counterfactual, or establish live provider behavior. The unseen-work release gates, matched time and deadline comparisons, and $200M field gate remain open and unchanged.
