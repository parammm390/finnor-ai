import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { FulfillmentReview } from "../../../../finnor-os/packages/shared-types/src/fulfillment-discovery"
import { MissionRevision } from "../../../../finnor-os/packages/shared-types/src/mission-ports"
import { MandateProgress } from "./MandateProgress"

const id = (n: number) => "50000000-0000-4000-8000-" + String(n).padStart(12, "0")
const observedAt = "2026-01-04T00:00:00Z"
const period = { startAt: observedAt, endAt: "2027-01-04T00:00:00Z" }
const money = { lower: "100000000", upper: "100000000" }
const value = MissionRevision.parse({
  version: 1, revision: 3, generation: 1, observedAt, event: "review", ownerId: id(5), evidenceDigest: null,
  mandate: { version: 1, workId: id(1), loopId: id(2), workInputId: id(3), instructionId: id(3),
    tenantId: id(4), acceptedBy: id(5), acceptedAt: observedAt, wording: "Generate additional net profit", root: null,
    intent: { target: money.lower, currency: null, metric: "incremental_net_profit", multiple: null,
      horizon: "rolling_months", months: 12 }, period, basis: null, reportingCurrency: "USD",
    grant: { maxSteps: 20, maxActions: 0, maxQueries: 4, maxEstimatedCostMicros: 1000, controllerDeadline: "2027-03-04T00:00:00Z" } },
  measures: { verifiedOperatingProfit: null, netProfit: null, collectedCash: null, ownerDistributions: null,
    postings: null, projected: money, incrementalCosts: null, recognizedGrossBenefit: null, gap: money.lower },
  source: null, unknowns: ["independent finance assessment"], proposals: [], selected: [], pending: [], readId: null,
  uncovered: money.lower, bindingConstraint: null,
  next: { kind: "review", reason: "Obtain independent finance assessment.", dueAt: "2026-01-10T00:00:00Z", root: null },
})

describe("Current mandate on Work", () => {
  it("shows the full gap when only cash, postings and projections reach the target", () => {
    const ref = (owner: string, digit: string) => ({
      owner, id: "economic-record:" + digit.repeat(64), contentDigest: digit.repeat(64), version: "s7-economic-record-v2",
    })
    const registration = ref("S7", "1"), assessment = ref("S7", "2")
    const programme = { registration: ref("S7", "3"), assessment, sources: {
      bank: ref("BANK_SOURCE", "4"), finance: ref("FINANCIAL_SOURCE", "5"),
      field: { destination: ref("DESTINATION_SOURCE", "6"), allocation: ref("ALLOCATION_SOURCE", "7") },
      economics: { controller: ref("FINANCIAL_SOURCE", "8"), treasury: ref("TREASURY_SOURCE", "9"),
        control: ref("BUSINESS_OWNER", "a"), evaluator: ref("INDEPENDENT_VALUER", "b") },
      cashBaseline: ref("TREASURY_SOURCE", "c"), cashAttribution: ref("INDEPENDENT_VALUER", "d"),
    } }
    const current = MissionRevision.parse({ ...value,
      mandate: { ...value.mandate, basis: { companyId: id(8), reportingEntityId: "fund", perimeter: "fund only",
        accountingBasis: "accrual", currency: "USD", ledger: registration } },
      source: { tenantId: id(4), principalId: id(5), workId: id(1), loopId: id(2), workInputId: id(3), registration, assessment },
      measures: { ...value.measures, programme, collectedCash: money, postings: money },
    })
    expect(MissionRevision.safeParse({ ...current, source: null }).success).toBe(false)
    expect(MissionRevision.safeParse({ ...current, measures: { ...current.measures, programme: undefined } }).success).toBe(false)
    const ui = renderToStaticMarkup(<MandateProgress value={current} />)
    expect(ui).toContain(programme.sources.bank.id)
    expect(ui).toContain(programme.sources.finance.id)
    expect(ui).toContain("Verified net profit · Unavailable")
    expect(ui).toContain("Gap to target</dt><dd>USD 100,000,000")
    expect(ui).toContain("independent finance assessment")
    expect(ui).toContain(value.mandate.grant.controllerDeadline)
    expect(ui).toContain(value.next.dueAt)
    expect(ui).toContain(period.endAt)
  })
  it("separates a selected projection from the unproved amount and keeps the original duty visible", () => {
    const ui = renderToStaticMarkup(<MandateProgress value={{ ...value, pending: [value.next],
      selected: ["a"], uncovered: "0", proposals: [{ key: "a", lever: "Renewals", source: "cohort", exposure: "renewal",
        projectedNet: money.lower, cashRequired: "2500", objections: [], experiment: "Compare with a holdout." }] }} />)
    expect(ui).toContain("Verified net profit · Unavailable")
    expect(ui).toContain("Gap to target</dt><dd>USD 100,000,000")
    expect(ui).toContain("Gap if the selected plan succeeds</dt><dd>USD 0")
    expect(ui).toContain("Outstanding duties · 1")
    expect(ui).toContain("Cash required · USD 2,500")
  })
  it("shows the current owner restriction, readback and alternatives without claiming a sale", () => {
    const current = MissionRevision.parse({ ...value, generation: 3,
      policy: { version: 1, epoch: 2, inputId: id(7), instruction: "Freeze acquisitions. Continue permitted pricing work.", frozen: ["acquisitions"] },
      capacity: { version: 1, source: "Slot register", choice: "permission", fallback: "24000", fallbackBuyers: [id(12)],
        usesBackup: false, ifAccepted: "41000", acceptedBuyers: [id(12),id(13)], ifRejected: "24000", expected: "32200",
        testBuyer: id(13), exposure: "0", rationale: "Request permission.", contactAllowed: false },
      readId: id(10), decisionRead: { activity: "pricing", proposalKey: "record/rates", executionId: id(10), stepId: id(11),
        policyEpoch: 2, observed: "One holding" } })
    const ui = renderToStaticMarkup(<MandateProgress value={current} />)
    for (const term of ["Frozen · acquisitions", "Completed pricing investigation", "Contact permission needed",
      "USD 24,000", "USD 32,200", "Verified net profit · Unavailable", current.ownerId]) expect(ui).toContain(term)
    const compact = renderToStaticMarkup(<MandateProgress value={current} compact />)
    expect(compact).toContain("Gap USD 100,000,000 · Restrictions in force")
    expect(compact).toContain(current.mandate.wording)
    expect(MissionRevision.safeParse({ ...current, readId: id(8) }).success).toBe(false)
  })
  it("binds the outstanding source, deadline and current owner to each missing fact", () => {
    const requirement = { missing: value.unknowns[0], source: "field_ledger", ownerId: value.ownerId,
      expiresAt: period.endAt, successor: "observe" }
    const current = MissionRevision.parse({ ...value, evidenceDuties: [requirement] })
    const ui = renderToStaticMarkup(<MandateProgress value={current} />)
    for (const term of ["Evidence still needed · 1", "independent field ledger", current.ownerId, period.endAt]) expect(ui).toContain(term)
    for (const edit of [{ ownerId: id(23) }, { missing: "other need" }, { expiresAt: "2028-01-01T00:00:00Z" }])
      expect(MissionRevision.safeParse({ ...current, evidenceDuties: [{ ...requirement, ...edit }] }).success).toBe(false)
  })
  it("rejects unbound profit even if the interval parses", () => {
    expect(MissionRevision.safeParse({ ...value, measures: { ...value.measures, netProfit: money } }).success).toBe(false)
  })
})

describe("Order discovery in the owner’s mandate", () => {
  const review: FulfillmentReview = {
    status: "candidate", currency: "USD", asOf: "2026-01-03T22:00:00Z", source: "Depot <daily>",
    exhaustive: true, searchSteps: 72, spendLimitCents: 300000, revenueCents: 369123, costCents: 250023,
    contributionCents: 119100, singleSourceCents: 119097,
    plan: [
      { requestId: "R9", lotId: "A", laneId: "overnight", units: 1 },
      { requestId: "R9", lotId: "B", laneId: "local", units: 2 },
    ],
    executionAuthorityGranted: false, verifiedProfit: null, verifiedCash: null,
  }
  const render = (fulfillment: FulfillmentReview) =>
    renderToStaticMarkup(<MandateProgress value={{ ...value, fulfillment }} compact />)

  it("shows a proposed split, the exact advantage over intact orders and the unchanged financial gap", () => {
    const ui = render(review)
    for (const text of [
      "Projected contribution · USD 1,191.00", "Best without splits", "USD 1,190.97", "USD 0.03",
      "USD 3,691.23", "USD 2,500.23", "USD 3,000.00", "1 request", "3 units",
      "Standalone forecast", "Do not add this gain to other plans", "Delivery days count from the snapshot",
      "Request R9", "1 unit from lot A via overnight", "2 units from lot B via local",
      "Depot &lt;daily&gt;", review.asOf, "No dispatch authorized", "Verified net profit · Unavailable",
      "Cash collected</dt><dd>Unavailable", "Gap to target</dt><dd>USD 100,000,000",
    ]) expect(ui).toContain(text)
    expect(ui).not.toContain("Gap if the selected plan succeeds")
  })

  it("keeps an unfinished search distinct from a proved absence of gain", () => {
    const partial = { ...review, exhaustive: false, singleSourceCents: null }
    const ui = render(partial)
    expect(ui).toContain("A better plan may exist")
    expect(ui).not.toContain("Best without splits")
    const empty = { ...partial, plan: [], revenueCents: 0, costCents: 0, contributionCents: 0 }
    const incomplete = render({ ...empty, status: "incomplete" })
    expect(incomplete).toContain("Search stopped before finding a profitable plan")
    expect(incomplete).not.toContain("No positive contribution")
    const complete = render({ ...empty, status: "no_gain", exhaustive: true, singleSourceCents: 0 })
    expect(complete).toContain("No positive contribution")
    expect(complete).not.toContain("Projected contribution")
  })
})

it("distinguishes a venture question from a funded decision and hides a blocked test", () => {
  const record = { id: "s", issuer: "s", ticker: "SRC", url: "https://example.org/disclosure",
    role: "constraint", date:"2024-09-15", text:"This text is untrusted <img src=x>." }
  const lead = {signal:["reservation"], sources:[record,{...record,id:"b",ticker:"B"},{...record,id:"c",role:"asset",ticker:"C"}],
    draft:null,stage:"blocked",question:"Run a trial with two sites.",challenge:{...record,id:"d",role:"contradiction"}}
  const venture = {cutoff:"2024-12-31", examined:4, leads:[lead],unmatchedDrafts:0,verifiedDemand:null,
    verifiedProfit:null,executionAuthorityGranted:false}
  const render = (research: unknown) => renderToStaticMarkup(<MandateProgress value={MissionRevision.parse({...value,venture:research})} />)
  const blocked = render(venture)
  expect(blocked).toContain("Hold for conflicting evidence")
  expect(blocked).not.toContain(lead.question)
  expect(blocked).not.toContain("<img")
  expect(blocked).toContain("No action authorized")
  expect(render({...venture,leads:[{...lead,stage:"investigate",challenge:null}]})).toContain(lead.question)
  expect(render({...venture,leads:[]})).toContain("No supported connection")
})

it("offers a local purchase search on an open owner mandate and hides it on freeze or reserved decisions", () => {
  const render = (frozen:string[], reservedDecisions:string[]) => renderToStaticMarkup(<MandateProgress value={MissionRevision.parse({
    ...value, mandate: { ...value.mandate, basis: { companyId: id(9), reportingEntityId: "Agency", perimeter: "Company",
      accountingBasis: "Accrual", currency: "USD", reservedDecisions } },
    policy: { version: 1, epoch: 1, inputId: id(3), instruction: "Explore new markets.", frozen }
  })} />)
  const search = "Explore new offers from purchases"
  expect(render([],[])).toContain(search)
  expect(render(["other"],[])).not.toContain(search)
  expect(render([],["Pricing"])).not.toContain(search)
})
