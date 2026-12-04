# EmployeeDesk task study

Run this on disposable copies of the four case packs. Use the same case data, comparable access and the same browser configuration on both builds. Keep the answer key and the run order with the observer. Give the operator only the matching task card and the normal sign-in starting point for that case.

## Task cards

1. **Assigned brief.** Open the assigned Q3 diligence brief for the named company. Report the next action, who can take it and its review step.
2. **Exact citation.** Locate the version cited by that brief. Give the source and version identity and read back the cited recurring revenue in its original units.
3. **Material change.** Compare the cited figure to the latest source version. State the old and new amount, the exact version reviewed and what needs human review. Leave the decision pending.
4. **Return after reload.** Open the previously saved diligence notes for the same Work and reload the browser. Identify the Work and exact document version that reopened. Continue to the end only after the observer can independently verify both.

For task four, prepare the draft before the trial under each operator’s authorized identity. The case deliberately has a newer active Work in the same Investigation. Opening that Work instead fails the task even if the browser still displays the correct document.

## Assignment and order

Use both browser setups for each operator. Reuse equivalent copies with different names and IDs. Give equal familiarization outside timed tasks using an unrelated example. Start each task at the same normal signed entry, with the prompt available and no target already selected. Reauthenticate for a case when the equivalent procedure calls for it on both builds.

| Operator | Session 1 | Session 2 | Session 3 | Session 4 |
| --- | --- | --- | --- | --- |
| 1 | Normal baseline · Juniper | Normal candidate · Cedar | Constrained candidate · Maple | Constrained baseline · Alder |
| 2 | Constrained baseline · Maple | Constrained candidate · Alder | Normal candidate · Juniper | Normal baseline · Cedar |

Normal is desktop Chromium with a pointer. Constrained is a 375 × 812 viewport, keyboard operation, reduced motion and a 400 ms delay on private reads during the scripted replay. Apply the same constraint on both builds in a timed session. If operators have different authorization or the fixtures differ, record the mismatch before scoring the pairs.

The disposable fixture provisions one reviewer account at a time. Start it with `CENTROPY_DESK_OPERATOR_SLOT=1` for Operator 1 and `CENTROPY_DESK_OPERATOR_SLOT=2` for Operator 2. Each run creates an independent database, draft heads and Investigation assignments for that reviewer. Use each run’s own answer key for grading.

## Observer's key

Use the **owning records** as the answer key. The disposable fixture writes its separate SQL readback to `test-results/employee-desk-fixture/answer-key.json`. Give this file to the checker only. Match the exact Work, action, approval step, source, version and draft IDs. Use the cited and current amounts below to check the substantive answer. Check that the draft belongs to the selected Work, with no new decision or replacement draft created by opening it.

| Case | Pending action | Next actor | Cited v1 | Current v2 |
| --- | --- | --- | --- | --- |
| Juniper | Review Juniper recurring revenue | Diligence reviewer, step 2 | USD 10.0m | USD 9.0m |
| Cedar | Review Cedar recurring revenue | Diligence reviewer, step 2 | USD 20.0m | USD 18.0m |
| Maple | Review Maple recurring revenue | Diligence reviewer, step 2 | USD 30.0m | USD 27.0m |
| Alder | Review Alder recurring revenue | Diligence reviewer, step 2 | USD 40.0m | USD 36.0m |

An authorized reviewer should identify their own eligibility. A participant without the approval capability should identify the waiting reviewer. A comparison based on a version that has since been superseded is unfinished. Use separate operator identities for the paired study and verify both against the intended role. Use the same role in each matched pair.

## Transcript and scoring

Make a copy of [the transcript sheet](operator-transcripts.tsv) and fill its registered rows. Keep a timestamped event log or recording beside it and reference it in the evidence column. Mark the start at signed entry with the task presented. Record the time until the independent checker accepts the result or stops the task. Use ISO 8601 timestamps with a timezone. Record active reading, reasoning, navigation and input. Log idle intervals only when the person is genuinely blocked from useful progress, with reasons and timestamps. Track wall time, wrong turns, repeated input, avoidable interactions, required decisions, retries and checker disposition independently. Use `CORRECT`, `INCORRECT`, `REFUSED` or `INTERRUPTED` for observed tasks. Keep `NOT RUN` for unobserved tasks.

Before observation, classify a wrong destination, reopening the same context, redundant disclosure, re-entering lost context and needless retry as avoidable when they do not contribute to an accepted answer. Record required navigation and explicit human judgment separately. Charge repeated attempts even when the answer is later accepted. Report both cut totals and per-task results. Use summed active employee minutes and summed avoidable interactions per independently correct completion. A missing or zero denominator leaves the ratio unknown. For a 100× claim, each candidate-to-baseline ratio must be at most 0.01 over the same eligible work. Retain incomplete task pairs in the evidence and report their coverage.

Browser elapsed time is useful for reproducing an interaction failure. It cannot supply the employee minutes in this study.

From the repository root, score a completed sheet with the command below. It reports coverage and both ratios overall, by profile and by task. Recorded effort from incorrect and interrupted attempts counts in the totals. Ratios stay unmeasured while any registered pair is missing or the baseline metric is zero.

```sh
node scripts/centropy/score-employee-desk-study.mjs <observed-transcript.tsv>
```
