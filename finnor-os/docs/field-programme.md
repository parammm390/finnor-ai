# Stage 4: prospective single-site operating trial

This opt-in addition to S7 tests one USD reporting perimeter. The original
signed economic-outcomes handlers, historical records, posting semantics and
execution fences are unchanged. The new endpoints do not dispatch, post to a
bank or GL, admit Work, grant consent or automatically promote a release.
A signed AP credit is still a gross posting. It is not profit or cash.

## Start the next lawful site

The customer's authorised business owner first uses the existing signed
`POST /api/economic-outcomes/register-field-test` with a prospective 12-month
price-leakage mandate, immutable eligible population and cluster assignments.
Do not create, infer or borrow a customer's account or consent. This first
implementation supports design-based cluster controls, USD, one reporting
entity, complete UTC fiscal days and a separately registered cash/reversal
tail. There is no extrapolation across companies, currencies or partial years.

Six distinct locally authorised principals must exist in the reviewed S6
transport policy: the actual `BUSINESS_OWNER`, `FINANCIAL_SOURCE`,
`INDEPENDENT_VALUER`, `TREASURY_SOURCE`, `DESTINATION_SOURCE` and
`CONTROL_SOURCE` (the equipped operator's independent primary recorder).
The corresponding owner/principal
pairs and `rightsRef` are bound on the existing field mandate. The signed
finance and evaluator refs name their respective authorities. Source origin
and transport protection are verified separately; describing a disposable
receipt as “field” does not change its protection domain.

Before first intervention, freeze the scope, actual ownership and financing
waterfall, risk/permission limits, accounting basis, priors, assignment,
confidence method and universe, and each challenger's priced stack, allowed
sources, API/human capacity, capital, deadline, eligible output and constraints.
Archive the exact originals under the owner's retention policy and use their
digests in `programmePlan`. Register a credible strongest equipped team,
not just a vendor feature or a trial with default tools. Use only one trial
registration per mandate. It cannot be replaced after learning the outcomes.

The sponsoring owner, finance, treasury and independent causal reviewer
each publish a protected source record whose signed `content.claim` is:
`{ ...programmeIntent(tenantId, mandateRef, plan), role: theirOwnRole }`.
Send the resulting four refs and the plan to
`POST /api/economic-outcomes/register-field-programme` as
`{ mandateRecordId, plan, endorsements }`. The programme reuses S7's
tenant/principal checks, database-time prospective fence and idempotency. In
production the source evidence must originate in the independently reviewed
field protection domain. Four correctly signed fixture sources are only
enough to exercise a shadow registration.

Protected registration also requires `plan.admission`. Set `cashStartsAt` to
the first covered UTC date, including work and outlays incurred before the
reporting year. Include every original predecessor Work ID and the selected
equipped incumbent's operating policy, actual staffing and tools, and fully
loaded budget. The exact incumbent preimage hashes to its registered stack
digest. The business owner binds the cohort, permission grant and destination.
Finance binds the legal entity, prior revenue, waterfall and accounting basis.
Treasury binds the approved, already available resource and downside limits.
The control recorder binds the incumbent to the same eligible roster and
operating constraints. Each publishes its exact `programmeAdmissionClaims`
record under its own reviewed source role before the period opens. Add their
references to `plan.admission.sources` before signing the four programme
endorsements. The Work owner must be able to read the original predecessor
Works under current rights. Legacy shadow records stay readable.

For a protected registration, Treasury supplies two separate immutable
`TREASURY_SOURCE` references in `plan.admission.funding`. The approval binds
the eligible cohort, reporting entity, current rights, dates and every risk
limit. The existing reservation binds that exact approval, its committed USD
exposure and the single S7 mandate it covers. `programmeFundingClaims` emits
their exact claim shapes. Publish the approval first, then the reservation,
then the Treasury admission claim that cites both. Registration reads the
two original records under the mandate's reviewed rights and issuer policy.
The reserved exposure covers the approved peak and the reservation term
includes the trial and its cash tail. A protected historical registration
without verified funding remains open. Treasury retains ownership of the
reservation. Each verified effect still carries its own settled S5 consumption.

### Before spending capital: falsify insufficient headroom

The optional headroom model is not a value estimate. Each opportunity (i)
has an ownership-adjusted upper bound on recognized incremental net profit
per unit (v_i), a maximum eligible quantity (u_i), and certified **minimum**
resource use per unit (a_{ji}). Shared resources (j) have certified capacities
(b_j), e.g. the same funds, capacity or mutually exclusive legal right.
Assume the complete lawfully eligible universe, no omitted positive value,
and the signed bounds really do bind. Optimistic relaxations make the bound
looser, not realized. The origin, completeness, ownership and constraints
are independent finance/risk responsibilities. A digest without an actual
authoritative source is not a justified economic assumption.

For any submitted nonnegative prices (y_j), the maximum over the feasible
set is bounded above by:

    sum_j b_j*y_j + sum_i u_i*max(0, v_i - sum_j a_ji*y_j)

The engine also bounds by the uncoupled sum, uses exact integer/rational
arithmetic, and rounds down only on an integer-cent objective. This is weak
duality, not a trusted solver or a candidate-portfolio valuation. A sufficient
upper bound **below** $1T disproves sufficiency for that certified scope.
An upper bound at or above $1T proves neither feasible opportunity nor returns.
A missing certified universe remains an explicit hold. A broader portfolio
must obtain fresh, independent, appropriately scoped authorization and shared
constraints. Never sum two sites' bounds or earned credit across a common
asset or duty. No aggregate claim is emitted by this implementation.

## Close and read (never pay or dispatch)

The existing S7 append, reconcile and signed source routes remain the owners
of intervention/effect evidence, incurred cost, realized results, causal
identification, losers/refusals, costs and corrections. One closed causal
S7 assessment must be current for the registered reporting entity and exact
first-year accrual cut. Finance separately signs `observationThroughAt` equal to
the registered tail end in its S7 close. The signer must have observed that
cut by the time it publishes. Finance includes programme costs in the S7 close
and records any tail restatement of the first-year accounts in S7. Incremental
costs booked outside the year reduce the Stage 4 economic result separately.

For the same programme and S7 assessment the primary owners separately publish:

1. TREASURY_SOURCE: the complete opening unrestricted/restricted balance and
   independently observed **material-event** bank checkpoints plus one final
   daily UTC checkpoint for each date from `cashStartsAt` through the last
   cash-tail day. Sign `exposureDigest` over the corresponding opening and
   dated funded exposure, stress, obligations and gross deployment.
2. FINANCIAL_SOURCE: typed financing, operating, investing, restriction and
   risk events, the fixed no-FINNOR cash contrast, gross deployment, funded
   exposure, stress and outstanding obligations. Finance binds the exact bank
   ref, signs coverage and ownership, and attests losses, cost, tax, reversal
   and exclusivity against the same S7 assessment. Unknown cash is not zero.
   Its `operatingAccount` lists every offered case and exact `originalWorkId`
   from its S7 outcome, including refusals and offers with no resulting Work.
   The destination owner signs the independently observed S7 outcome with
   the original Work, effect hash and S5 reservation for a verified effect.
   Readback checks the native Work, Business Effect and settled S5 consumption.
   For an offer without a verified effect, put the independent causal
   reviewer's signed `fieldOfferDispositionClaim` in the S7 `manualAttestationRef`.
   It binds the offered cohort, observed disposition and any original Work.
   Include predecessor and offered Work in `coveredWorkIds`. Join each cost or
   reversal to its canonical S7 journal line or to a separate finance-signed
   pre-year or tail charge, with the exact cash payments where paid. Use
   `fieldJournalKey` for the immutable journal object across mandates and
   `outsideYearChargeClaim` for a separately signed outside-year charge.
3. CONTROL_SOURCE: one primary equipped stack trace per registered contender,
   under its unique immutable `controlTraceKey`. List every eligible case,
   its receipt and disposition, recognized operating result, without-policy
   result, and canonical shared operating costs. Retain data for declined,
   unsuccessful and late cases. Each primary trace must be signed at or after its
   declared final cutoff and the named S7 assessment, and no later than its
   adjudication. A signature before the reversal tail cannot be updated by a
   later reviewer signature. INDEPENDENT_VALUER signs the exact comparison
   document, finance ref, matched trace refs and conservative qualified bounds
   derived under the frozen inference protocol. Recomputing a point does not
   itself validate the statistical identification; that remains an explicit
   independent adjudication.
4. CONTROL_SOURCE signs `finnor.field-programme-cash-baseline.v1` over the
   identified no-FINNOR operating and investing cash series with its source
   record digest, matched trial cut and full material coverage. Include the
   explicit zero rows and comparator-only events. INDEPENDENT_VALUER signs
   `cashAttributionClaim` binding this control evidence and the exact finance
   close under the registered inference policy. Submit both for any attributed
   cash read. The reader joins every event identity, date, class and amount.

Use the immutable output IDs returned by `closeKey(registrationRef, assessmentRef,
'bank'|'finance'|'cashBaseline'|'cashAttribution'|'comparison')`. The protected
owner prevents overwrites.
`POST /api/economic-outcomes/read-field-programme` takes `{registrationId,
assessmentId?, sources?:{bank, finance, cashBaseline, cashAttribution, comparison}}`.
The read rechecks
current consent/registered issuers, matched immutable source preimages,
cohort arithmetic, and S7 assessment freshness. Any missing owner, time,
positive qualified comparator, complete field/cash evidence, prior revenue,
pre-intervention commitment, risk limit, or final realized threshold keeps the
gate **OPEN** and the final cash, profit and ratio headlines **null**. An independent corrected
S7 correction invalidates the old conclusion. Reconcile its successor, then
obtain a new separately signed set of terminal records under the deterministic
slots for that specific assessment. Old evidence cannot be attached to a revision.
There is no automatic economic re-recognition. Readback success is not permission to spend, book, or aggregate.

After independent field reconciliation, `fieldOutcome` can report the bounded
site's measured first-year books, attributable range after all offered costs,
and dated cash, including a breached downside limit or a sub-target result.
The final gate still requires the original $100B baseline, $1T target, matched
100× result and all downside limits. The comparator close is optional on the
field outcome read and remains required for the final gate. A fractional-cent
confidence bound rounds outward before the whole-cent threshold. Booked lines
and paid amounts retain exact-cent checks. The single-site
screen withholds overlapping exposure until disjoint settlement is established.

An arithmetic pass requires positive lifecycle *incremental* cash (excluding
debt/equity principal and restricted-cash transfers), no interim floor,
exposure, stress or obligation breach, and discharge of outstanding cash-tail
obligations. A comparator-only cash flow must have zero actual movement and
an explicit operating or investing classification; a risk snapshot has no
cash movement in either arm. The FINNOR lower bound must equal or exceed $1T **and** 100 times
the highest positive upper bound across all enrolled qualified challengers
with at least one demonstrably positive incumbent/challenger. No division by
zero, annualized short pilot, or money transferred is a denominator.

## Replay without contacting a customer

From `finnor-os` with the repository-locked dependencies and matching Node
22.22.3 / native fs-ext ABI:

    node --import=tsx scripts/s7/run-field-programme-e2e.mts /tmp/field-programme-evidence
    node node_modules/vitest/vitest.mjs run tests/unit/field-programme.test.ts tests/unit/supplier-credit-finance.test.ts tests/unit/price-leakage-value.test.ts tests/unit/price-leakage-attribution.test.ts tests/unit/price-leakage-revision.test.ts --maxWorkers=1 --no-file-parallelism
    node node_modules/typescript/bin/tsc --noEmit -p tsconfig.field-programme.json

The replay provisions the original two separate local tenants, role-scoped S6 receipts,
signed HTTP sessions (no auth bypass) and a disposable PostgreSQL. Its
generated contracts and 12-month future-looking journal/trace samples are
deliberate negative controls. No days elapse by changing either production
or test clocks. Both sites must remain OPEN. A passing CI job is never a
customer installation, evidence of headroom, a funded obligation, a field
denominator, a first real adoption, a booked dollar or a comparative win.
