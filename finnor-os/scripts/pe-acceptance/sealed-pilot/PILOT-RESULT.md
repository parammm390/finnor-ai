# Sealed pilot cohort v1 — result

**INTERNAL PILOT. Not an independent audit. Not a passed release gate.**

| | |
| --- | --- |
| Cohort | 12 cases, 2 per stage, each a verbatim window of a cited SEC EDGAR filing (merger agreements and amendments, credit amendments, forbearance agreements, non-reliance notices, sponsor sell-down prospectuses). Sealed outside the repository. |
| Cohort SHA-256 | `97296abe08150f914517cf522690cb96b55069aad7e9f6a1f491d827dd672797` |
| Registration digest (archived 2026-11-30 01:05 UTC, before any scored run) | `68f1d91d56ef438227504039e13f71e36d683123d4cf4e705294a9a26d2525b5` |
| FINNOR revision run | `5021462c44c8075e303452e27d8fcfebdcf34850` (head of PR #208) |
| Model | Local diagnostic observer only; no model provider authorized |

| Stratum | Eligible intake | Independently verified completion | FINNOR outcome | Active human time vs strongest alternative | Deadline completion |
| --- | --- | --- | --- | --- | --- |
| Sourcing | 2/2 | 0/2 (no verifier) | 2 unresolved | Unmeasured | Unmeasured |
| Diligence | 2/2 | 0/2 (no verifier) | 2 unresolved | Unmeasured | Unmeasured |
| Acquisition | 2/2 | 0/2 (no verifier) | 2 unresolved | Unmeasured | Unmeasured |
| Financing | 2/2 | 0/2 (no verifier) | 2 unresolved | Unmeasured | Unmeasured |
| Portfolio operations | 2/2 | 0/2 (no verifier) | 2 unresolved | Unmeasured | Unmeasured |
| Exit | 2/2 | 0/2 (no verifier) | 2 unresolved | Unmeasured | Unmeasured |

Every case was admitted (HTTP 202 with a Work id) and every Objective loop then failed with `Objective candidate planning exhausted its configured recovery attempts`, in 14–17 s, with no action or effect. The planner needs a model to propose candidates, and none is authorized, so this measures intake and the no-model floor, not FINNOR's capability on these cases. The native six-stage paths on PR #208 take typed source events and are not reached from an employee's free-text instruction.

## Unmeasured, not zero

- Verified completion: no independent blinded verifier was assigned. The harness counts 0 verified, but nothing was verified or refuted.
- Active human time, for FINNOR and for the alternative: nobody timed setup, review or repair, and no strongest eligible alternative was selected or run.
- Deadline completion: on-time requires verified completion.

## Caveats

- The harness schema requires `sampling: independent-complex-unseen`. One session selected these cases and wrote their reference facts, so the cohort does not meet that claim.
- The runner's fixture PDF writes non-ASCII characters (curly quotes) into a Type1 stream, so exhibit readback did not match the verbatim text in any case. This is a runner limitation, not a FINNOR finding, but it means the exhibits FINNOR stored differ from the source in those characters.
- Compass Diversified supplies 3 cases (1 diligence, 2 portfolio operations). Scoring treats each filing as an independent unit, without cluster adjustment.
- The historical frozen eight-job cohort (2 accepted, 0 verified) stays separate and unchanged.
