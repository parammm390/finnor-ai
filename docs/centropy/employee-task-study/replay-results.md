# Paired browser results

The signed candidate completed all four tasks in both profiles. The baseline reached the correct brief and pending step in both profiles. It exposed citation metadata. Its comparison omitted the source contents and its draft reopened beside the newer active Work.

The baseline frontend came from `dca4921324fe138b5f44bdf81a7ac208d624aef4`. Both frontends used the same disposable API, identities and PostgreSQL data. Chrome reported `158.0.8127.108`. The desktop viewport was 1280 × 720 with pointer navigation. The constrained viewport was 375 × 812 with keyboard navigation, reduced motion and a 400 ms added delay on private requests.

| Task | Baseline, both profiles | Candidate, both profiles |
| --- | --- | --- |
| Assigned brief | Correct Work and pending review step | Correct Work and pending review step with a direct action link |
| Exact cited source | Version ID available under Provenance | Exact source and cited contents matched the SQL key |
| Current change | Version numbers and metadata visible | Both exact contents visible and latest version checked at the source owner |
| Resume after reload | Same document version reopened alongside the newer active Work | Same selected Work and exact draft version reopened |

Candidate checks also covered keyboard focus, reachable reject and escalation controls, unavailable confirmation without a compiled effect, assigned participant scope, same-team foreign Work denial, an unrelated draft and a mismatched version. An independent SQL readback kept each fixture review pending with zero finalized decisions.

## Replay files

| Cut | Profile | Independently correct tasks | Script inputs recorded | Replay | Transcript |
| --- | --- | ---: | ---: | --- | --- |
| Baseline | Desktop | 1/4 | 10 | [Trace](../../../test-results/employee-desk-baseline/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-desktop-chromium/trace.zip) | [JSON](../../../test-results/employee-desk-baseline/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-desktop-chromium/transcript.json) |
| Baseline | Constrained | 1/4 | 30 | [Trace](../../../test-results/employee-desk-baseline/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-mobile-375/trace.zip) | [JSON](../../../test-results/employee-desk-baseline/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-mobile-375/transcript.json) |
| Candidate | Desktop | 4/4 | 14 | [Trace](../../../test-results/employee-desk-candidate-final/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-desktop-chromium/trace.zip) | [JSON](../../../test-results/employee-desk-candidate-final/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-desktop-chromium/transcript.json) |
| Candidate | Constrained | 4/4 | 43 | [Trace](../../../test-results/employee-desk-candidate-final/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-mobile-375/trace.zip) | [JSON](../../../test-results/employee-desk-candidate-final/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-mobile-375/transcript.json) |

Script input totals include navigation and keyboard actions. The replay scripts reached different numbers of correct endpoints on the two cuts. The observed employee transcript rows remain open, so both 1/100 ratios are unqualified.

Fixture records are in the [independent SQL answer key](../../../test-results/employee-desk-fixture/answer-key.json) and [signed API readback](../../../test-results/employee-desk-fixture/signed-api-readback.json). The [final owner readback](../../../test-results/employee-desk-fixture/final-oracle-readback.json) and [SHA-256 manifest](../../../test-results/employee-desk-fixture/replay-sha256.json) seal the paired evidence.

The earlier candidate recordings under `test-results/employee-desk-candidate` retained a cold sign-in or Investigation compilation timeout. The warm attempt under `test-results/employee-desk-candidate-warm` retained a test locator that also matched the framework route announcer. The final recordings used warm routes and the specific refusal message. The baseline startup log retains missing shared imports during initial preparation of its detached frontend archive.

## Remaining required actions

- The authorized reviewer must assess materiality. A consequential action still requires the authorized person’s explicit disposition and any existing attestation on the exact effect.
- Two authorized human operators must perform the counterbalanced task sessions. An observer records active time, wrong turns, repeated input and decisions. The checker grades each result against the owning records.
