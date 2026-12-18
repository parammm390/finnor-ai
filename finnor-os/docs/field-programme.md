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

A field programme requires distinct principals for the actual BUSINESS_OWNER,
FINANCIAL_SOURCE, INDEPENDENT_VALUER, TREASURY_SOURCE, CONTROL_SOURCE,
ALLOCATION_SOURCE and DESTINATION_SOURCE in the reviewed S6 transport policy.
The control source records each equipped operator's primary evidence. The
owner/principal pairs and rightsRef are bound on the existing field mandate.
The signed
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
field protection domain. For a field registration, bind each eligible case to
its original Work, approved resource and permission scope, and a Finance-owned
exclusive economic-unit claim. The allocation owner signs the funded
perimeter. Disposable signed sources qualify for shadow runs.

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
S7 assessment must be current for the registered reporting entity, exact full
year and first $100B prior revenue / $1T incremental **net-profit** target.
This adapter does not assign revenue or AP credits to income on its own.

For the same programme and S7 assessment the primary owners separately publish:

1. TREASURY_SOURCE: the complete opening unrestricted/restricted balance and
   independently observed **material-event** bank checkpoints plus one final
   daily UTC checkpoint for each date through the last cash-tail day.
2. FINANCIAL_SOURCE: typed financing, operating, investing, restriction and
   risk events, the fixed no-FINNOR cash contrast, gross deployment, funded
   exposure, stress and outstanding obligations. Finance binds the exact bank
   ref, signs coverage and ownership, and attests losses, cost, tax, reversal
   and exclusivity against the same S7 assessment. Unknown cash is not zero.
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

For a cash result, supply both `sources.cashBaseline` and
`sources.cashAttribution` in `read-field-programme`. The registered control
source signs the complete series of operating, investing and principal
events under the `cashBaseline` key for this registration and assessment.
Each event must match Finance on identity, timestamp, kind and the amount
expected without FINNOR, including explicit zeros. The independent valuer
signs the exact Finance and baseline references under `cashAttribution`.
The baseline must follow the assessment and cover the full observation
period. The valuer must have both signed records before confirming them.

A missing pair leaves the cash result open. A partial pair, wrong owner,
substituted claim or wrong record key cannot qualify a result. The
independent measurement includes both references for subsequent review.
Confidence intervals expand outwards to cents. Individual postings and
payments continue to require exact cents.

Obtain the Controller's first-year accounting close after the registered
cash and reversal tail. Send the original fiscal year-end as `asOf` to the
S7 reconciliation. S7 derives the observation tail from the protected
programme registration. The Controller's claim and the independent causal
review both bind that registration and date. A late destination readback or
ledger confirmation may substantiate a first-year accrual or adjustment.
An accrual dated at or after the fiscal cutoff is outside the first year.
An early signature leaves the corresponding evidence incomplete.

`POST /api/economic-outcomes/read-field-programme` takes
`{ registrationId, assessmentId?, sources?: { bank, finance, field?, comparison? } }`.
For field measurement, supply the bank and finance refs from `closeKey` and
the destination and allocation refs from `fieldCloseKey`, each tied to the
same assessment. The reader verifies the first-year accounting and causal
evidence and can return `fieldMeasurement` before the matched equipped-stack
comparison arrives. The separate V5 gate stays open until its comparator,
dollar threshold, cash and all downside conditions pass.

The read rechecks current Work visibility, issuer authority, immutable
preimages, and assessment freshness. An independently recognized late cost
or reversal can invalidate the older result. Obtain a successor assessment
and use the deterministic output slots for that assessment. The outcome
reader grants zero execution, booking or aggregation authority.

For a supplier credit, the protected field join requires a live destination
owner's receipt for the original Work, effect and S5 reservation. The native
standing-settlement receipt currently supports the disposable supplier
provider. It can substantiate a gross fixture posting. Live supplier credit
stays held until a reviewed destination adapter supplies protected custody.

An arithmetic pass requires positive lifecycle *incremental* cash. The
field calculation excludes financing inflows and restricted-cash transfers
and includes principal repayments as outflows. It also requires no interim floor,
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

    stage4_run_dir="$(mktemp -d)"
    node --import=tsx scripts/s7/run-field-programme-e2e.mts "$stage4_run_dir/field-programme"
    FINNOR_S7_EVIDENCE_DIR="$stage4_run_dir/legacy" node --import=tsx scripts/s7/run-field-test-ledger-e2e.mts
    node node_modules/vitest/vitest.mjs run --maxWorkers=2 \
      tests/unit/enterprise-field-programme.test.ts tests/unit/field-programme.test.ts \
      tests/unit/field-programme-evidence.test.ts tests/unit/supplier-credit-finance.test.ts \
      tests/unit/supplier-credit-receipt.test.ts tests/unit/price-leakage-value.test.ts \
      tests/unit/price-leakage-attribution.test.ts tests/unit/price-leakage-revision.test.ts
    node node_modules/typescript/bin/tsc --noEmit -p tsconfig.field-programme.json

The replay provisions two separate local tenants, role-scoped S6 receipts,
signed HTTP sessions (no auth bypass) and a disposable PostgreSQL. Its
generated contracts and 12-month future-looking journal/trace samples are
deliberate negative controls. No days elapse by changing either production
or test clocks. Both sites must remain OPEN. A passing CI job is never a
customer installation, evidence of headroom, a funded obligation, a field
denominator, a first real adoption, a booked dollar or a comparative win.

## Treasury admission and realized economics

Use the existing signed programme routes. The sponsoring owner must still
be active and able to read every enrolled Work. A protected registration
also needs a Treasury approval and earmark. First freeze the source account
revision, entity, unrestricted balance, holds and current dues. Publish the
approval returned by `programmeFundingClaims`, then the earmark against
that exact approval in `treasuryEarmarkKey(entity, account, revision)`.
The earmark must cover the peak limit after preserving the liquidity floor.
Its dates cover the year and the whole tail. Have Treasury endorse the
protocol after the earmark. A historical earmark reports headroom at that
cut. Only the allocation owner can authorize another use on current facts.

The optional `plan.study` adds matched triples to the single-site screen.
Before intervention, the control owner signs the outside roster and the
independent valuer signs the ceiling inventory over `studyBasis`. A treated
unit, its no-product holdout and a distinct qualified V5 unit form one
triple. Cross-arm cluster overlap, missing cases and unsupported assignment
designs withhold the result. The independently priced inventory includes
ownership, costs, dates, legal combinations and shared resource minima.
Unknown market coverage leaves the certified ceiling empty. A ceiling
alone supplies no executable portfolio.

At close, use `sources.economics` with the four slots derived by `studySlot`.
The signed cut digest covers the tenant, mandate, registration, assessment,
plan, primary bank and primary finance references in that order. Treasury
reconciles separate bank histories. The controller binds the complete unit
ledger and matching books. The control owner certifies the qualified V5
campaign. The independent evaluator signs the error bounds, interference
review and exact sources. The destination and allocation owners independently
bind `realizationCustody`. Preserve the original attempt, receipt, rights,
reviewed vote, remaining budget and deadline through any correction.

The supported close uses one entity, USD, one full collection per posting
and fully linked refunds. Unsettled exposure, netted payments, partial
refunds, principal flows in a matched study and ambiguous ordering keep the
economic result open. Charge each displaced opportunity once. Report the
full original population including losses. Reconcile the no-product series
against both books by instant and amount. Reconcile every material movement
and daily balance through the tail. Store a fresh signed assessment after
a correction. Older reads must withhold superseded amounts.

Read `realizedEconomics` separately from the inherited screen. On the fixed
$100 billion perimeter the first-year lower bound must reach both $100
trillion and 100 times the positive qualified V5 upper bound. Independently
require positive incremental cash through the tail at 100 times the positive
V5 upper bound. All inherited financial conditions continue to apply.
Missing evidence yields `UNSCORED`. Receipt capacity and elapsed time need
a separate matched campaign. Fixture outputs carry no live credit.
