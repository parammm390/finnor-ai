# Local FINNOR validation plan

These are **new**, repository-derived investigations. The numbering belongs only to this plan. The 24 scenarios contain 64 checks arranged by the five scopes in the handoff. They cannot establish completion of the missing original programme. A starting check may cover only one step of the job. Record any remaining steps as unverified.

Start with the affected role. Preserve the original request and observe the final state independently. Retain denied, interrupted, timed-out and incomplete attempts. Record each outcome as observed, failed or unknown with a revision and environment. Keep the scope of a component, database fixture, signed browser run or actual user observation explicit. Never combine these into an overall success score.

## 1. Conversation, context and delivery

| Scenario | Observable checks | Existing starting point |
| --- | --- | --- |
| A1. Open a cold workspace | 01. Sign in from a clean browser with both build caches absent. 02. Reach a usable first action. 03. Record all errors and the elapsed time to a useful decision. | B closing-review |
| A2. Ask a question without selecting a deal | 04. Keep the instruction intact. 05. Ask the user to choose a deal. 06. Persist the guidance without running a deal query or linking the assistant message to Work. The system retains a completed read-only record. | I capability-discovery-http |
| A3. Find an older acquisition | 07. Find the deal behind a page of newer companies. 08. Treat search punctuation literally. 09. Exclude a matching deal in a different tenant. | I company-brain-tenant-isolation, B closing-review |
| A4. Return to a previous thread | 10. Reopen the same execution. 11. Preserve the displayed adverse evidence. 12. Require deliberate confirmation before another check. | B closing-review |
| A5. Ask for files as a follow-up | 13. Relate the request to the right saved answer. 14. Deliver both editable formats from that answer. | B deal-delivery, B closing-review |

## 2. Research, finance, reasoning and documents

| Scenario | Observable checks | Existing starting point |
| --- | --- | --- |
| B1. Review a cited public answer | 15. Verify the cited source. 16. Withhold unsupported claims when the read fails. 17. Reject unsafe source links. | U production-research |
| B2. Reconcile a conflicting observation | 18. Retain the initial source revision. 19. Quarantine ambiguous candidates and same-position divergence. 20. Prevent an older update from moving the projection backward. | I source-truth-loop |
| B3. Recompute an underwriting model | 21. Match independently specified results. 22. Reject a missing dependency. 23. Refuse an ambiguous return when distinct IRRs fit the cash flows. | U underwriting-golden, underwriting-failures, underwriting-return-domain |
| B4. Change linked model inputs | 24. Compare incremental and full recomputation. 25. Identify interactions between changes. 26. Check that presentation order leaves the result unchanged. | U underwriting-branch-comparison, underwriting-property |
| B5. Read a crowded closing package | 27. Render every memo page and slide. 28. Locate every required condition and the low-ranked blocking risk. 29. Locate the expired consent, invalid waiver, deadline and required response in visible text. | U closing-review with Office rendering |
| B6. Repeat a blocked check | 30. Detect changed or elapsed dependency deadlines. 31. Detect replaced closing evidence without disclosing private identifiers or inferring resolution from absence. | U closing-review, B closing-review |

## 3. Execution, recovery and transparency

| Scenario | Observable checks | Existing starting point |
| --- | --- | --- |
| C1. Lose a download response | 32. Retry only the original file. 33. Withhold a mismatched receipt. 34. Verify the instruction was not executed twice. | B closing-review, F lib/api |
| C2. Withdraw the owner's access | 35. Deny lookup and export. 36. Withhold private evidence from the reopened conversation and the first workspace snapshot. 37. Return the original Work only after fresh authorization. | B deal-delivery with isolated revocation |
| C3. Recover after a lost dispatch acknowledgement | 38. Admit a single concurrent claim. 39. Keep uncertain dispatches visible until provider readback. 40. Refuse another dispatch while the old process could resume. | I recovery-authority |
| C4. Restart with an old queue | 41. Quarantine completed work restored as queued. 42. Preserve large identifiers exactly. 43. Release an undispatched claim safely on shutdown. | I recovery-queue |
| C5. Inspect a decision receipt | 44. Keep a proposal unfinalized. 45. Distinguish a result from a typed failure. 46. Deny another tenant the receipt. | I decision-receipts |
| C6. A research service refuses a request | 47. Keep the employee's identity out of the request. 48. Avoid a second charge or silent vendor switch after an uncertain response. | I scoped-research-tools |

## 4. Origination, negotiation, allocation and investment

| Scenario | Observable checks | Existing starting point |
| --- | --- | --- |
| D1. Investigate public exclusivity terms | 49. Match the original filing bytes. 50. Verify verbatim deal terms and issuer scope. 51. Keep issuer disclosures separate from authority to transact. | I sourcing-public-inputs |
| D2. Pressure-test a seller's ask | 52. Independently compute equity and cash. 53. Identify the tighter of funding and downside. 54. Reprice across the constraint boundary without creating an offer. | F canvas/price-sensitivity, B closing-review |
| D3. Evaluate revised financing | 55. Check every dated cash requirement. 56. Price a lost confirmation window against the correct mandate. | U commercial-choices |
| D4. Allocate scarce cash | 57. Reject immediate spending funded only by later receipts. 58. Preserve the protected cash floor at the exact boundary. | U operating-profit-allocation |

## 5. Learning and realized value

| Scenario | Observable checks | Existing starting point |
| --- | --- | --- |
| E1. Review a price recovery cohort | 59. Retain refusals, late responses and incurred costs. 60. Separate estimates, recognized net amounts and the attribution interval. | U price-leakage-attribution |
| E2. Reopen a finance claim | 61. Reject duplicate claims across interventions. 62. Reassess recognition after a late cost, restatement or reversal. | I field-test-attribution-ledger.e2e, economic-attribution-owner.e2e |
| E3. Test incremental profit | 63. Use the same entity, period and fixed baseline revenue. 64. Include financing and tax effects and exclude existing profit. Require independent financial sign-off before attributing any live benefit. | U revenue-profit-target |

## Reproduction key

Use the repository's pinned Node version and dependency locks. Follow the repository setup for the isolated PostgreSQL and signed P9 fixtures. Never substitute customer credentials. Run each path with the existing test runner. Preserve defaults for assertions, timeouts and admission checks.

* **B** means `e2e/centropy-<name>.spec.ts` in Playwright. Use the signed disposable stack, a fresh browser and `--retries=0`. Record the first attempt separately from any deliberate fault or warmed run. Only use the revocation option against the disposable fixture.
* **F** means `src/components/centropy/<name>.test.ts` in the root Vitest installation.
* **I** and **U** mean `tests/integration/<name>.test.ts` and `tests/unit/<name>.test.ts` in `finnor-os`. Use that workspace’s Vitest installation. Check skips and inspect individual assertions. Set `FINNOR_RENDER_OFFICE=1` with LibreOffice and Poppler to inspect printed documents. Use `FINNOR_S7_CI_EVIDENCE_DIR` for native ledger results.

Use the original programme if it is recovered. Compare the original acceptance criteria and evidence requirements one by one before relating any of these observations to them.

## Run the local plan

Start with a clean, committed checkout with both locked workspaces installed. Use a dedicated PostgreSQL and Redis fixture on loopback. Prepare the same migrations, seed, vertical fixture and LangGraph tables as the integration CI job. Set `DATABASE_URL` and `REDIS_URL` for those disposable services only. Install LibreOffice, Poppler, Python 3 and the pinned Node version.

```sh
node .agents/skills/finnor-product-engineering/run-local.mjs local-01
```

The runner uses the CI identity for database tests only. It runs the two native ledger suites separately and sets `FINNOR_RENDER_OFFICE=1`. Inspect each Vitest report, the filed terms, the S7 observations and `validation.json` under `.centropy-certification/local-01/`. A complete run means every expected file ran with passing assertions. It does not certify the product or measure a multiplier.

For signed browser trials, install Chromium using the locked Playwright runner. Use `python3 scripts/project-z/install-isolated-auth.py --target "$AUTH_DIR"` once with a new absolute directory outside the checkout. Run each command separately from a fresh checkout at the same commit, with no Next.js caches or local environment files. Use different fixture names and leave the original deadlines in place.

```sh
node scripts/centropy/start-certification-stack.mjs --cold-review=desktop-chromium --auth-binary="$AUTH_DIR/auth" --name=desktop-01
node scripts/centropy/start-certification-stack.mjs --cold-review=mobile-375 --auth-binary="$AUTH_DIR/auth" --name=mobile-01
node scripts/centropy/start-certification-stack.mjs --cold-review=desktop-chromium --auth-binary="$AUTH_DIR/auth" --name=revoke-01 --revoke-first
```

Each run creates its own loopback Supabase Auth, PostgreSQL, owner, app and worker. Only the first test in the first spec starts on cold servers. The final command puts revocation first. Inspect `review.json`, test attachments, server errors and the actual downloaded files. Exclude dirty or changed revisions from comparisons. Retain failed runs. Keep the private fixture directory local. It contains credentials and database state.
