# Centropy local candidate

Use Python 3.11 or later with the standard library and SQLite. From the directory containing the `centropy` package, supply one UTF-8 JSON value on standard input. Each invocation prints one JSON value. The package has no live provider adapter.

```sh
python3 -B -S -m centropy plan < visible.json > before.json
python3 -B -S -m centropy decide < response-envelope.json > after.json
python3 -B -S -m centropy audit < audit-envelope.json
```

## Run an isolated evaluation

Give the evaluator this package only. Keep the evaluator’s test cases, answers and scoring logic in its own environment. Use fresh processes with the same public working directory, environment and arguments for matched inputs. Send only authorized records. Do not include paths, filenames, world labels, hidden IDs or eventual outcomes. Use one shared pre-observation call for indistinguishable inputs. Save the entire returned plan before making a local observation available. Condition responses on the requested instrument only. The deadline and the precommitment stay fixed.

## Record contract

A planning input is an array of records for one local work opportunity. Project the public subject as `lot`. Cross-record references are public evidence identifiers. All monetary amounts are integer USD cents. Time is in integer minutes relative to the public decision epoch. Booking is inclusive of its last minute. A source’s validity interval includes `at` and excludes optional `until`. The initial planning epoch is zero. Each record contains these fields.

| Key | Meaning |
|---|---|
| id, subject, field, value | Stable public record key, entity, attribute and typed value |
| source, unit, uncertainty | Originating system, unit label and uncertainty description |
| at, until | Effective start and optional end, in minutes |
| seen, rights | Map of first visibility by role and array of permitted roles. A planner needs both |
| rev, replaces, parents | Revision number, previous record ID or null, and an array of source IDs. One parent denotes an exact copy |

The initial projection requires all nine attributes below. `centropy/records.py` and `centropy/physics.py` specify the validation rules. Supply separated, normalized records from a trusted ingest layer.

| Field | Unit | Value |
|---|---|---|
| policy | record | Posted default, rule and veto role |
| order | min, lot, USD cent | origin, target, units, reward, due, book_by, capacity_unit, time_unit and money_unit |
| gates | min | Map of gate names to label, values, unit and positive integer weights aligned with values, or null weights when unsupported |
| steps | min | Topologically ordered array. Each step has a node, nonempty prerequisite names in needs and a duration in minutes. The final node is the release |
| offers | min, lot, USD cent | Array of edges with key, start, end, minutes, cost, floor, capacity, resource, op, cutoff and consent |
| fallback | min, USD cent | margin, expires, extended, hold and resource |
| tariff | USD cent, min | delay per minute, failed attempt, rescue, compute per decision call, budget and max_reads equal to 1 |
| instruments | min, USD cent | Array of key, gate, fee, minutes, owner, role, op, unit, response and reliability. Fractions use two integers in numerator-denominator order. Optional by_value lists conditional response fractions in gate-value order |
| permissions | record | qualified operations, planner role, people and veto role |

Supported finite gate distributions are independent when weights are provided. Null weights produce conservative bounds. Supply no weights when independence or frequency lacks support. A null response gives an interval. Missing or null reliability disqualifies an instrument. Exact readings support arbitrary finite values. The error model for two values is symmetric. Conditional response rates require exact readings and a compatible marginal response. Route legs use separate exclusive resources. Capacity is a lot count. Late service is physically possible and earns no conditional fee. All offers apply to the same one-lot decision.

The `plan` response includes the proposed immediate action or request, all costed choices, switches, evidence references and original deadlines. Values marked `net` are lower and upper bounds as exact rational strings in cents. If the proposal requests an observation, the `decide` envelope contains `records`, unchanged `before`, and an optional `answer`. A response includes `instrument`, `from` equal to the registered owner, `value`, `unit`, `rights` equal to planner, `as_of` equal to 0 and `minute`. Omit the answer at timeout. Record late replies separately. Treat invalid data or errors as a hold pending review. Stateless replay recomputes the precommitment. The durable interface adds one-use correlation to the transport.

## Other entry points

- `centropy.book.Book(directory)` manages a SQLite test register in an existing disposable directory. Register Work, grant authority, request only the committed measurement and pass its separately issued challenge to `select`. For an immediate proposal call `select` at zero. A simulated scheduler must select the fallback by its timeout. The record cannot be backdated. Human assignment precedes internal commitment or provider intent. Reconcile the local provider before accepting a performance record. Close a work item only after its obligations resolve.
- `centropy audit` takes `records` and `minute`. The historical adapter expects a site policy, team roster and per-job queue, proposal, physical dispatch, terms, receipt, financial posting and optional exception records. It inspects permitted history only. An event log does not establish motives.
- The caller supplies authentic records, roles, clocks and operating authority in this simulation. The code provides neither identity authentication nor a live integration. It has no network operation. Do not use it for actual commitments.

## Monitored instruments

Monitoring is opt-in at a site with independently qualified references. Legacy records without the monitoring contract use their declared calibration. The input contains observations and physical relationships. It has no drift verdict or corrected reliability field.

1. An instrument's `audit` names a schedule. The independently supplied `permissions.monitoring` map must bind exactly those instrument keys to their schedules. Set `permissions.metrology` to the issuing office and `tariff.monitor` to the nonnegative per-decision charge for processing local evidence. A monitored instrument supports two gate values, a specified response probability independent of state, supported gate weights and existing qualification. A second alias for the same physical owner cannot bypass monitoring.
2. One native record with the schedule as subject and `audit_protocol` as field must have been issued and visible before the first trial. Its value identifies the instrument, gate, unit, start, spacing, block size, maximum age in `max_age`, sampling mode `scheduled`, list of two reference sources in `witnesses`, and maps `units` and `dependencies` by source. Dependencies must describe physical clocks, upstream sources and common calibration paths, including the access register and issuing office. Reference origins must be disjoint from each other and from the instrument, calibration and audit office. Trusted ingestion remains responsible for authentic identity, completeness and the truth of this graph.
3. For index i from 0 to twice the block size minus one, submit three original `duration` records. Use subject `<schedule>/<i>` and effective start equal to `start + i × spacing`. The owner reports its prediction. Both references record independently observed physical durations. The units min, s and ms must convert exactly to one of the supported gate values. Set uncertainty to `recorded`. Preserve role visibility, revisions and rights. Measurements outside the schedule cannot fill a missing trial. Each block needs at least 16 trials per physical state. Windows expire against the original cutoff.
4. The plan returns `metrology` with provenance, error lists, old and recent directional accuracy intervals, temporal tests and usable status. It returns monetary bounds, the point estimate and conditional action maps in `readings`. An optional certificate records the lower bound, cost weights and rational cover of the joint loss boundary. These inferences require independent trials with stable class-conditional error probabilities within each window. They are fixed-window results, without a lifetime false-alarm guarantee.
5. Submit later permitted historical corrections to `Book.revise_audit(work, minute, corrections)` before dispatch. Each replaces its active native record, retains source, slot, start and units, advances the revision and first becomes visible at submission. The decision can be withdrawn, reaffirmed or held. Reassign any replacement commitment. Evidence received after a possible effect calls for reconciliation first.
6. A site can require a passive physical cross-check by including `permissions.interlocks` keyed by monitored instrument. Each entry has an independent source, dependency list and positive `minimum_dwell` in minutes. Give `Book.dispatch` the existing native event via its `witness` keyword. The subject is the physical load tag, the field is `engaged_since`, and the integer value is the engagement minute relative to the decision epoch. Both capture and planner visibility must equal the current dispatch minute. A qualified event can disprove a release time. A compatible event cannot prove one. A failed check retires the intent and uses a protected local option or stops, subject to authorization and budget. The calculation-only CLI never dispatches.

The local guard cannot authenticate hardware or detect undeclared shared clocks, forged source registries or a fault with no observable consequence before commitment. Apply qualified metrology and site access controls before any real use.
