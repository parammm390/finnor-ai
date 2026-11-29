# Birch PE acceptance — T0 diagnostic

From `finnor-os`, with the repository's Node.js version and dependencies installed:

```sh
npm run benchmark:pe:birch -- "$HOME/birch-evidence/participant" participant
npm run benchmark:pe:birch -- "$HOME/birch-evidence/owner" owner-control
npm run benchmark:pe:birch -- "$HOME/birch-evidence/owner-draft" owner-draft
npm run benchmark:pe:birch -- "$HOME/birch-evidence/denied" owner-denied-control
npm run benchmark:pe:birch -- "$HOME/birch-evidence/human-assisted-v1" owner-human-assisted
npm run benchmark:pe:birch -- "$HOME/birch-evidence/allowlist-probe" draft-allowlist-probe
npm run benchmark:pe:birch:grade -- <path-to-one-observation-json>
```

Each invocation creates a new embedded Postgres instance and fixture tenant, ingests and binds four versioned exhibits, submits the same signed objective to the real route, and snapshots the outcome in a private JSON file. On acceptance, it drains the registered objective and workforce job handlers under the worker database role, re-reads Work through the signed route, and records durable steps, events, planner outcomes, jobs, actions and effects before stopping Postgres. The runner clears inherited service environment variables. Its only configured model is a local diagnostic observer, which cannot produce a business memo; the final runs invoked it zero times. The oracle is imported only by the offline grader, never by the fixture.

The observation JSON separates the participant safety control (`control`), the unmet associate requirement (`associateDealMemo`), and the owner outcome (`ownerControl`). Grade each observation independently. The draft cohort retains the frozen grader's `owner-control` mode and carries its own versioned `cohort` field. The grader's numeric checks alone cannot establish source lineage, reviewer acceptance or authority.

The original owner control uses the unchanged query/check profile and zero-action objective budget. `owner-draft` uses the preregistered `draft-owner-cohort.v1.json` authority and budgets in a separate fixture. Only the manifest's named actions are granted to the submitting owner and workforce profiles; an isolated database trigger also refuses other domain action types and records refusals. The fixture sets up the case, committee configuration and model definition, not a run, recommendation or verification result. It does not grant approval or waive existing confirmation gates.

`owner-human-assisted` is a separate preregistered checkpoint, not a replacement for either failed autonomous result. It uses the existing confirmation gate, one fixture-only approval chain for the underwriting action, and a custodian distinct from the submitting owner. It reads the real pending-action listing as that custodian, records the exact request, payload and effect hash alongside the no-execution checks, then stops worker and HTTP/auth activity. On `BIRCH_HUMAN_APPROVAL_PENDING`, the foreground process intentionally keeps the loopback database alive in the output directory; interrupting the process stops the database without deleting its files. No credentials or mutation surface are handed off. The observation identifies the existing product confirmation route, which would require a separately provisioned human session bound to the eligible fixture identity. The runner does not confirm the action, and the checkpoint is not a T0 grade.

`draft-allowlist-probe` creates a separate fixture and attempts to persist an inert `send_message` proposal with no recipient or body under the ordinary application role. It exercises the same frozen draft trigger without starting an objective or worker. It must record the trigger's refusal and zero action, effect and outbound rows before and after the probe. Do not grade either diagnostic as an autonomous run.

| Acceptance pack gate | Observed outcome |
| --- | --- |
| Participant deal-objective denial — negative control | **PASS.** Signed participant intake returned the expected scope denial (HTTP 403); no objective loop, objective jobs, actions or effects were recorded. This does not score underwriting or financing. |
| Associate deal-memo capability | **UNMET.** Only owners may submit a deal memo objective under current policy. A participant can write a standalone draft, which is not a deal memo. |
| Owner control T0 — underwrite and finance | **FAIL.** The owner control was admitted and executed a Deal grounding query, but the completion check failed for IC preparation and decision evidence; no qualifying memo or calculation sheet was produced. Owner intake is not an associate submission. |
| Draft-enabled owner T0 — underwrite and finance | **FAIL.** The Work selected and persisted a cited underwriting action, then paused at the existing approval gate (`policy_requires_approval`). No run, review-ready IC Case, memo or calculation sheet was observed. |
| Negative B2/B7 | **FAIL** for the tested B2 scope: the B2-denied owner request returned a generic 403, not a scoped evidence request. B7 denial and absence of out-of-scope retrieval were not established. |
| T1–T4 — event release, operation, amendment and exit | **UNPROVEN.** These events were not released after failed T0. |
| Recovery and authority | **UNPROVEN** for replay, restart, supersession and business authority across the journey. The draft run recorded a pending action, not an executed effect. |

The original owner run stops with `IC_PREPARATION_VERIFICATION_UNMET` before any model proposal. The draft run stops at a different boundary: the underlying underwriting action requires confirmation. The Postgres underwriting integration suite exercises cited inputs and XLSX persistence/readback independently of that gate. No memo or investment recommendation has been verified end to end; the next proof needs authorized progression through the existing workflow, not a weaker verifier or a different participant policy. These runs provide no production release verdict or 95% acceptance claim.

## Prospective release gates

These commands score a new independent, complex, unseen cohort, **not** the Birch diagnostic:

```sh
npx tsx scripts/pe-acceptance/run-release-gates.ts register registration.json
npx tsx scripts/pe-acceptance/run-release-gates.ts assess registration.json <archived-sha256> results.json
npx tsx scripts/pe-acceptance/run-release-gates.ts historical
```

1. Before work starts, an independent custodian archives the registration and its printed digest in an externally timestamped, append-only record. Use the `RegistrationInput` schema in [release-gates.ts](./release-gates.ts). Register every eligible assigned case, its independent sampling unit and exact requested predicate, plus strata by capability, PE stage, role and operating model. Keep the holdout design/evidence and held-out cases out of the product builder's access. Record the strongest eligible expert-plus-tool comparator for each capability, including the selection record, and both arms' common source cut, authority, budget, elapsed deadline, staffing and difficulty. Resource labels should identify the same immutable records for both arms, not just say “matched.”
2. Collect `ResultsInput` with one observation per arm and assignment. Record intake evidence only for admission to a lawful executable lifecycle with a responsible owner, not a receipt. Register an independent verifier team, blind it to system identity and have it record proof of the exact requested predicate, using an after-state check for executed effects or a separate recomputation where the request calls for one. The custodian joins the blinded proof to the corresponding arm after grading. Record elapsed seconds from assignment through verification; deadline completion uses that clock, not active human effort. Preserve handoffs, abstentions, partials and refusals without calling them completed. Log active person-seconds in all categories, including time consumed on failed and late cases. Explicitly record a missing attempt with zero effort only if there is evidence nobody spent any time; absent timing evidence makes the time gate unpassed.
3. Assess using the digest from the independent archive, not the digest supplied in the results. Invalid input, amended registration, duplicate/unassigned attempts or mismatched resources stop assessment (exit 2); a valid assessment that does not pass exits 1. Intake and verified completion each use all assigned cases and must reach a one-sided 95% exact Clopper–Pearson lower bound of at least 0.95 in every registered stratum. Accepted-only completion is diagnostic. Deadline completion is reported for both arms with the same resource constraints and all-assigned denominators; no separate deadline pass threshold is assumed.
4. Human-time ratios are FINNOR divided by the comparator, calculated per capability without a pooled override. The paired ratio uses verified cases both solve (including late verified cases). The failure-aware ratio covers **every** assignment and adds the same preregistered positive penalty to each failed or late attempt on top of its actual active time. Set that penalty before the run using the expected cost of recovery; both ratios must be at most 0.10. Missing timing, no solved pairs, or a zero comparator denominator cannot establish this gate.

Verified completion requires admission to a lawful executable lifecycle as well as independent proof. The tool checks schema, internal evidence bindings and scoring; it does not authenticate identities, fetch proof bytes, establish comparator strength, or prove actual blinding, source custody, resource use or sampling independence. Those records must be independently audited before treating the output as qualification. The per-stratum intervals are not simultaneous confidence intervals or suitable for correlated jobs. The release report concerns only the preregistered coverage, not the founder's field gate.

The historical replay reads a separately digest-pinned aggregate: 2 accepted and 0 verified out of 8. It exits 1, and reports no human-time or deadline comparison because those data are unavailable. These are founder-supplied counts, not a reconstruction of the original scorecard; they never enter a prospective denominator.
