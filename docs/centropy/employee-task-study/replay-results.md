# Paired browser results

The signed candidate completed all four tasks in both profiles. The replayed baseline flow reached the correct brief and pending step in both profiles. It exposed citation metadata. Its comparison omitted the source contents and its draft reopened beside the newer active Work.

The baseline frontend came from `dca4921324fe138b5f44bdf81a7ac208d624aef4`. Both frontends used the same disposable API, identities and PostgreSQL data. Chrome reported `158.0.8127.108`. The desktop viewport was 1280 × 720 with pointer navigation. The constrained viewport was 375 × 812 with keyboard navigation, reduced motion and a 400 ms added delay on private requests.

| Task | Baseline, both profiles | Candidate, both profiles |
| --- | --- | --- |
| Assigned brief | Correct Work and pending review step | Visible desk entry, correct Work and pending review step with a direct action link |
| Exact cited source | Version ID available under Provenance | Exact source and cited contents matched the SQL key |
| Current change | Version numbers and metadata visible | Both exact contents visible, latest version checked at the source owner and a direct return from the review to its brief |
| Resume after reload | Same document version reopened alongside the newer active Work | Same selected Work and exact draft version reopened, with the Work visibly linked and focus on the draft title |

Candidate checks also covered keyboard focus, enabled reject and escalation controls, unavailable confirmation without a compiled effect, assigned participant scope, same-team foreign Work denial, an unrelated draft and a mismatched version. An independent SQL readback kept each fixture review pending with zero finalized decisions. The existing Work visibility test passed 12 cases on disposable PostgreSQL, the Investigation suite passed 17 cases, and the signed-out workstation browser checks passed 10 route and profile combinations.

## Replay files

| Cut | Profile | Independently correct tasks | Script inputs recorded | Replay | Transcript |
| --- | --- | ---: | ---: | --- | --- |
| Baseline | Desktop | 1/4 | 10 | [Trace](../../../test-results/employee-desk-baseline-verified/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-desktop-chromium/trace.zip) | [JSON](../../../test-results/employee-desk-baseline-verified/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-desktop-chromium/transcript.json) |
| Baseline | Constrained | 1/4 | 30 | [Trace](../../../test-results/employee-desk-baseline-verified/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-mobile-375/trace.zip) | [JSON](../../../test-results/employee-desk-baseline-verified/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-mobile-375/transcript.json) |
| Candidate | Desktop | 4/4 | 12 | [Trace](../../../test-results/employee-desk-candidate-verified/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-desktop-chromium/trace.zip) | [JSON](../../../test-results/employee-desk-candidate-verified/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-desktop-chromium/transcript.json) |
| Candidate | Constrained | 4/4 | 41 | [Trace](../../../test-results/employee-desk-candidate-verified/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-mobile-375/trace.zip) | [JSON](../../../test-results/employee-desk-candidate-verified/centropy-employee-desk-ass-fc78b-ved-draft-from-signed-entry-mobile-375/transcript.json) |

Script input totals include navigation and keyboard actions. Visible desk entry and the direct return from review removed two scripted inputs per profile from the earlier candidate's 14 desktop and 43 constrained inputs. Baseline and candidate reached different numbers of correct endpoints. The [employee study score](../../../test-results/employee-desk-closeout/human-study-status.json) records zero of 16 observed pairs. Both 1/100 targets remain unmeasured.

Fixture records are in the [independent SQL answer key](../../../test-results/employee-desk-closeout-fixture/answer-key.json) and [signed API readback](../../../test-results/employee-desk-closeout-fixture/signed-api-readback.json). The [final owner readback](../../../test-results/employee-desk-closeout-fixture/final-oracle-readback.json) and [SHA-256 manifest](../../../test-results/employee-desk-closeout/replay-sha256.json) seal the paired evidence. The [second operator fixture readback](../../../test-results/employee-desk-operator-2-fixture/signed-api-readback.json) verifies a separate reviewer identity with equivalent access.

The earlier candidate recordings under `test-results/employee-desk-candidate` retained a cold sign-in or Investigation compilation timeout. The warm attempt under `test-results/employee-desk-candidate-warm` retained a test locator that also matched the framework route announcer. The first follow-up recordings under `test-results/employee-desk-candidate-closeout` show the draft title locator omitted the file extension. The verified replays use the full document title and warm routes.

## Remaining required actions

- The authorized reviewer must assess materiality. A consequential action still requires the authorized person’s explicit disposition and any existing attestation on the exact effect.
- Two authorized human operators must perform the counterbalanced task sessions. An observer records active time, wrong turns, repeated input and decisions. The checker grades each result against the owning records.
