# Retention evidence availability

The original local measurement runs and their capture validation completed before
publication. Their aggregate receipts, retained-result digests, source identities,
historical manifests and correctness readbacks remain in this directory. Four
original raw execution-plan captures were not successfully published and are now
unavailable. **The original row-visit aggregates cannot currently be independently
recomputed from their complete execution-plan trees.**

The [publication transfer incident](correctness/publication-transfer-incident.json)
records the missing files, exact known identities, attempted transfers and
subsequent availability checks. The [original run report](../run-report.md)
preserves the measured numbers and their scope. It does not claim that the
all-inclusive 100× performance objective passed.

The [fresh replay report](../replay-report.md) records separately executed purge,
recovery and signed consumer measurements with their own identities and available
plan captures. It does not replace the original records or recover missing bytes.

## Unavailable original captures

The paths below identify missing original files; they are deliberately plain text
rather than download links. Git blob SHA-1 and content SHA-256 are distinct
identities. An unrecorded SHA-256 is left unrecorded.

| Original capture, relative to this directory | Bytes | Required Git blob SHA-1 | Transfer observation |
| --- | ---: | --- | --- |
| `final-corpus/plan-traces.jsonl` | 1,442,564 | `6e3a79bb47c8b68ba9333e2128db3c7bba90aeed` | Creator call remained pending for 3,869.7 seconds; interrupted without a response. |
| `jobs-only/plan-traces.jsonl` | 1,249,583 | `ff251827a16d0f75d88e5852290e08df7c86675d` | Payload validated locally; upload was not invoked. |
| `consumers/plan-traces.jsonl.gz` | 1,214,896 | `14d0f440aacd56e6e5d62c0db057d0beca16ac9b` | Creator call remained pending for 3,705.7 seconds; interrupted without a response. |
| `recovery/plan-traces.jsonl.gz` | 1,013,561 | `481a5071dac72186d5e1704c67bf2ee5b445cc36` | Payload validated locally; upload was not invoked. |

The retained original compressed-content hashes are:

- Consumers SHA-256:
  `4633baa23d69e71b5913fbccc025b21b5debef8b99c20d244a051e5c1cb81fc0`.
- Recovery SHA-256:
  `e783e66f36056616149723529e218b9b2de80660bd951e87aa32c1e8fcb24a13`.

The creator calls used `github.create_blob` with base64 payloads validated against
the local commit's blob identities. During publication, executor scratch storage
reset. On resume, the original files and the agents' temporary payload stores were
absent. GitHub blob lookups by all four original SHA-1 values returned **404 Not
Found**. No successful upload response was observed. The underlying cause of the
pending calls and reset was not established.

The recovered original Git tree identifier is metadata about referenced objects;
it does not restore any missing capture contents. No synthetic or inferred trace
files have been substituted for these originals.

## Available original records

| Original evidence set | Surviving records | Present limitation |
| --- | --- | --- |
| Paired recurring purge | [Scan summary](final-corpus/paired-row-visits.json), [baseline](final-corpus/baseline-100.json), [candidate](final-corpus/candidate-100.json), [environment and source manifest](final-corpus/environment.json) | The aggregate and exact retained-readback receipts survive; complete original plan recomputation is unavailable. |
| Jobs-only counterexample | [Experiment scope](jobs-only/README.md), [scan summary](jobs-only/paired-row-visits.json), [baseline](jobs-only/baseline-100.json), [candidate](jobs-only/candidate-100.json) | This remains the original negative performance experiment; its complete plans are unavailable. |
| Signed consumer journey | [Consumer receipt](consumers/consumers-1.json), [scan summary](consumers/paired-row-visits.json), [mixed-source readback](correctness/financial-readback.json) | The original whole-journey costs and surface assertions survive; complete original plan recomputation is unavailable. |
| Logical recovery | [1× receipt](recovery/restore-1.json), [100× receipt](recovery/restore-100.json), [scan summary](recovery/paired-row-visits.json), [encrypted recovery readback](correctness/encrypted-recovery-readback.json) | The original cost ledger and source/target readbacks survive; complete original plan recomputation is unavailable. |
| Correctness and worker restart | [Integration results](correctness/integration-tests.json), [surface readback](correctness/surface-readback.json), [worker drain](correctness/heavy-worker-drain.json), [unit and typecheck provenance](correctness/unit-and-typechecks.json) | These are their recorded, scoped executions; they do not supply the missing performance-plan trees. |

The incident does not revise any original numeric result, source ID, JSON receipt,
historical source manifest or test. Preserving those records does not establish
that the missing raw captures accompany them.

## Separately labeled fresh replay

A fresh paired replay is separate work. No passing result from that work is
asserted here. Any resulting evidence must carry its own corpus, source
identities, environment, execution results and retained plans. Its measurements
must not be combined with the original aggregates or presented as recovery of
the missing historical bytes. The run report can link that separate evidence
after its outcome and publication have been verified.
