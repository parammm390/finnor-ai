# Centropy 04 · From an incident to a reusable operation

## The decision

An owner has a set of unfamiliar records and needs a defensible calculation before choosing what to do. A calculation that survives review can be reused by another Work item with different records. A worked example can also teach the system a previously unknown metric or grouping. New predictions remain labeled as inferences. The planner requires separately approved authority to do anything with the result.

The incoming request for broader discovery changed the design. The first two methods solved company selection and interval normalization. The additional engine identifies an operation by its typed structure and binds its roles to the current document. For example, an approved stock-price calculation with an exact lookup and delay threshold can answer a later hospital staffing question with different column names, keys, group labels and quantities. A total cannot silently replace a mean. A new meaning for a named metric needs a new review.

## Public specialist review

This is a fit ranking among the public materials examined. I used three criteria in order. First, evidence of published tests for dynamic method discovery or tool execution. Second, demonstrated work on agent evaluation or safety. Third, a publicly stated consulting practice. Individual test authorship, current availability, commercial terms, a head-to-head score and a global ranking cannot be established from these materials. No one was contacted or engaged.

| Specialist | Strongest evidence and recommended role | What remains open |
| --- | --- | --- |
| Simon Willison | Best documented consulting fit for capability boundaries and execution safety. His [about page](https://simonwillison.net/about/) describes independent work and consulting. The [tool tests in LLM](https://github.com/simonw/llm/blob/57caccaf48cd7cac0db6b8c20d38d2d24bb1e077/tests/test_tools.py#L103-L248) cover refusal before execution, model-specific support, audit history and executor separation. [Further cases](https://github.com/simonw/llm/blob/57caccaf48cd7cac0db6b8c20d38d2d24bb1e077/tests/test_tools.py#L517-L605) cover preparation and retries. | Availability and delivery experience on this specific tenant policy and accounting stack. |
| Mario Zechner | Closest loader architecture reference. The [published Pi suite](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts) tests discovery, precedence, opt-out, formatting and naming conflicts. His [site](https://mariozechner.at/) lists independent consulting. | His [April announcement](https://mariozechner.at/posts/2026-04-08-ive-sold-out/) describes joining Earendil with Pi. Treat this as a technical reference until an engagement is confirmed. |
| Dan Corin | Candidate for an independent evaluation and implementation review. His [practice description](https://www.danielcorin.com/about/) specifically mentions select engineering engagements, coding agents and reliability evaluations. | No comparable public loader suite was established in this review. |

**Difficulty assessment.** This is a senior systems and evaluation problem. A loader alone can pass every formatting case and still execute the wrong unit conversion, use a superseded grant or mistake a forecast for a result. My work sample for any consultant would require a new schema after review, a hidden semantic mutation, replay under a different owner, replacement during live Work, withdrawal between compilation and dispatch, and independent reproduction of the result. Require the candidate to show the database observations for each. A privilege escalation, fabricated label, stale dispatch or economic overclaim fails the exercise regardless of speed.

## What was actually extracted and run

The [offline architecture canvas](../../architecture/skill-discovery/index.html) reconstructs the loader, refresh and explicit invocation boundary from a public MIT checkout. It has nine measurement passes, 57 numbered observations, a behavior-only specification and ranked unknowns. The supplied extraction protocol ended during item 9. The five additional views cover admission invariants, failure and consistency, observability, topology and reconstruction. The 28 original loader cases are indexed in [the runtime evidence](../../architecture/skill-discovery/evidence/pass-6-runtime.md). They ran in the source checkout with an empty home and environment restricted to the test toolchain and scratch directories. Nine selected LLM tool cases ran in their own checkout with a clean environment. The two test runs establish reference behavior. They are excluded from Centropy's pass count and comparative quality score.

| Reference behavior | Centropy test derived from the behavior |
| --- | --- |
| Missing or disabled resources yield no automatic guidance. A misplaced directory cannot take precedence. | No compatible method, inactive approval, wrong principal, changed authority and expired or withdrawn review each prevent use. Developer directories cannot supply runtime instructions. |
| Escaping and visibility have explicit loader tests. | No path lookup or execution from Markdown. Hostile fields, quoted requests and commands embedded in an attachment cannot become control instructions. |
| Repeated definitions and competing names have deterministic precedence. | A new approved definition applies to fresh Work. The original Work retains its earlier definition. Disable is a barrier across reactivation. |
| Tool support is checked per instance before execution. Local and server executors have distinct responsibilities. | Each proposal and read requires current contracts, exact Work and source scope, tenant authority and a selected query. The native worker needs a separate eligible profile. The isolated interpreter has no credential, network or file-open authority. |
| Preparation is scoped and a failed preparation can be retried. | Admission and queue requests use idempotency keys. Failed or ambiguous inference confers no authority. Correcting the evidence creates a different source version eligible for a new incident. |

Where an external behavior is inappropriate for this product, the test targets the underlying failure. For example the reference can resolve an explicit path. Centropy accepts only a selected current document through its existing authorization checks.

## External calculations

[SkillsBench's sales-pivot task](https://github.com/benchflow-ai/skillsbench/blob/c4fd665ad7221c9071263668fd77adf6ad3703d7/tasks/sales-pivot-analysis/task.md) asks for a workbook. The independent check here uses its original income worksheet. The fixture preserves the state digit, earners and median. It maps the first SA2 digit to a state, replaces suppressed values with null, and calculates expected results separately in SQLite. The [ABS source](https://www.abs.gov.au/statistics/labour/earnings-and-working-conditions/personal-income-australia/2022-23) is credited under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The source URL, pinned workbook URL, modifications and workbook hash are recorded in the fixture.

Region counts use all 2,450 rows. The two numeric calculations use the 2,405 complete rows. The 45 suppressed rows are excluded from the numeric inputs, with no estimate substituted. Summing earners times the median by state extends the workbook's row formula. It is a computational check and is unsuitable as a measure of actual total income or profit. Count and sum were learned from depot and carrier examples. Multiplication was learned from textile measurements. The planner sees only the projected rows and the new task. The expected SQL answers stay outside the proposer and its interpreter.

This is a subset and adaptation. The full workbook, pivot structures, quartiles, PDF extraction and original workbook verifier were outside this calculation experiment. [Manufacturing coverage](https://github.com/benchflow-ai/skillsbench/blob/c4fd665ad7221c9071263668fd77adf6ad3703d7/tasks/manufacturing-codebook-normalization/verifier/test_outputs.py#L227-L267) and [invoice false-positive checks](https://github.com/benchflow-ai/skillsbench/blob/c4fd665ad7221c9071263668fd77adf6ad3703d7/tasks/invoice-fraud-detection/verifier/test_outputs.py#L35-L60) informed the independent coverage and negative controls. Neither benchmark was scored.

## Reproduction and scoring

Run these commands in the backend. Use the pinned workbook from the fixture for optional regeneration. The committed JSON is sufficient for the offline integration suite.

```sh
python3 tests/fixtures/derive-income.py /path/to/pinned/income.xlsx
npx vitest run tests/unit/planner-analysis.test.ts
mkdir -p /tmp/centropy-transfer
TMPDIR=/tmp/centropy-transfer CENTROPY_FIXTURE_REPORT=1 npx vitest run tests/integration/planner-transfer.test.ts
```

The optional report appends only disposable test inputs and outputs to `centropy-transfer.ndjson` in the specified temporary directory. Use a fresh directory per run. The test proposes and evaluates methods, checks quarantine, then invokes the existing policy with a test owner. It never provisions production access. Tests involving activation use a disposable tenant and the native job queue. Neither a production model nor a real commercial action is necessary.

**Quality metric.** A paired task earns one point for a compiled native query on the intended Work, accepted through the immutable plan, whose independently re-read rows equal the separate oracle. The guidance-disabled arm uses the same planner and context in optimization replay with the same offline clarification provider. The order alternates. An accepted clarification is a valid action but earns no answer point on a fully specified calculation. On an ambiguous task, abstention is tested separately. On the exact-title task, the built-in deterministic proposal wins at zero guidance bytes. Post-admission transfer tasks are unseen by generation. The fixtures are visible to developers and do not constitute a sealed third-party examination.

**Speed and efficiency metrics.** Measure elapsed time for each planner call through compilation. Record successful readbacks separately. A fallback that produces no calculations has no comparable time or cost per correct answer. No live provider, billing, freelance timing or model-quality comparison is available. The 100× target applies separately to matched throughput, time, cost per correct outcome and output quality. A zero denominator does not yield a measured multiplier. Performance on this cut establishes no additional net profit.

## Measured results

The recorded disposable run used 9 admissions across 8 distinct program families. Their 27 internal held-out proposals matched the verifier. A tenth attempt changed just one withheld label. It failed with `ANALYSIS_INDEPENDENT_LABEL_MISMATCH` and could not activate. These admission checks are separate from the paired cases below.

| Post-admission cases | Exact reviewed answers | Exact guidance-disabled answers |
| --- | ---: | ---: |
| Lookup, filter and ranked mean on new schemas | 2/2 | 0/2 |
| Two reviewed meanings of one metric | 2/2 | 0/2 |
| External worksheet calculations | 3/3 | 0/3 |
| Seeded new field names and data for multiplication | 8/8 | 0/8 |
| Learned categorical grouping | 1/1 | 0/1 |
| Ungrouped maximum with arithmetic precedence | 1/1 | 0/1 |
| **Total** | **17/17** | **0/17** |

The disabled arm produced 17 valid clarification plans. The 17 pairs include repeated uses of an operation on different data. They are not 17 statistically independent method families. Maximum observed projection was 636 bytes. The separate machine-fault Work item moved from continue to completed with two matching receipts and no business action.

| Planner latency in this run | Median | p90 |
| --- | ---: | ---: |
| Offline clarification | 66.67 ms | 107.83 ms |
| Reviewed query | 529.08 ms | 703.45 ms |

These are wall-clock samples on a shared Cloud computer. The guided arm reads authoritative state, rechecks the release environment and runs the isolated operation. The unguided arm asks a question. It is faster here. This comparison cannot establish the cost or speed of an alternative that actually solves the calculation. No 100× claim follows from it.
