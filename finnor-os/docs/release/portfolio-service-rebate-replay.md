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

## Fixture and independent assertions

The signed employee delegates whether to exercise a revised vendor service rebate, then disconnects. The restricted installed worker consumes the actual source-custody event once for the same Objective; re-ingesting the same revision does not create another plan. The ordinary case uses a mapped provider document in the disposable environment, not a network call to SharePoint.

- For workbook decisions, specify `successCondition.documentDecisionKind` as `sourcing`, `eligibility`, or `portfolio_rebate` at delegation. The incumbent plan's compiled GoalSpec binds that kind. A plan without the binding does not dispatch to these workbook evaluators; recompile from an explicit Objective before relying on workbook wakes. The mixed-workbook replays verify that dropping a sourcing tab keeps a sourcing Objective on hold, while adding a rebate tab neither blocks ordinary eligibility nor changes the resulting effect into a rebate claim.
- The workbook declares one contract, entity, currency and closed service period (2025-01-01 through 2025-04-01 exclusive). The retained incumbent's 11 eligible units at 300 USD minor units, capped at 2,500 minus 900 costs, yield 1,600. The successor's 15 units at 300, capped at 3,200 minus 1,000 costs, yield 2,200: an improvement of 600. The approved claim amount is the gross credit of 3,200, not the net decision estimate or recognized profit.
- The decision binds both original byte digests, cell anchors, the same Work and Objective, the outgoing plan, the trusted source event and decision time. The latest safe claim time is the stated deadline less the revised processing lag (45 minutes). The method holds on incomparable entity or period, an open service period, or an elapsed deadline.
- The owner reviews and confirms the exact effect hash through signed HTTP. After another custody amendment, the durable executor invalidates that approval before any dispatch even without a successor plan. An HTTP acknowledgement is not verification. A separate provider GET must report the exact entity, service period, currency and posted credit after the service period; an acknowledged 3,100 credit cannot verify a 3,200 claim.
- The provider test kills the execution process after the provider may have accepted and before it acknowledges. Native recovery reads the existing provider operation once. An exact posted credit verifies it without another submission. Unavailable readback remains in reconciliation, with no repeat dispatch.

The workbook is a deliberately narrow synthetic source contract. It does not qualify arbitrary agreements, certify that a preceding workbook is a controller-attested executable alternative, establish live provider behavior, or implement controller close, tax, cash or causal profit attribution. Readback verifies the disposable Business Effect; the test does not claim terminal Objective completion or waive its manual business-result criterion. The unseen-work release gates, matched time and deadline comparisons, and $200M field gate remain open and unchanged.
