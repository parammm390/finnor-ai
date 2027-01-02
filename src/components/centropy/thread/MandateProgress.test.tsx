import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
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
  it("labels per-company evidence without counting it as mandate profit", () => {
    const scoped = {
      ...value, reporting_perimeter: { includedEntityIds: [id(6), id(7)], excludedEntityIds: [] },
      mandate: { ...value.mandate, basis: { companyId: id(6), reportingEntityId: id(6),
        perimeter: "Standalone", accountingBasis: "accrual", currency: "USD" } },
      perEntityFinance: { companyId: id(6), netProfit: { lower: "1200", upper: "1200" } },
    }
    const ui = renderToStaticMarkup(<MandateProgress value={MissionRevision.parse(scoped)} />)
    expect(ui).toContain("Per-company finance · USD 1,200")
    expect(ui).toContain("Consolidation has not been verified")
    expect(ui).toContain("Verified net profit · Unavailable")
    expect(MissionRevision.safeParse({ ...scoped, perEntityFinance: { companyId: id(8), netProfit: null } }).success).toBe(false)
  })
  it("puts the exact target, applicable period, constraints and scope decision first", () => {
    const ui = renderToStaticMarkup(<MandateProgress value={MissionRevision.parse({
      ...value, unknowns: ["company and reporting perimeter"],
      mandate: { ...value.mandate, reportingCurrency: "INR", intent: { ...value.mandate.intent, target: "10000000" } },
      policy: { version: 1, epoch: 1, inputId: id(3), instruction: "Keep prices fixed.", frozen: ["pricing"] },
      holdBaseline: { incrementalProfit: "0", baselineProfit: "100", opportunityCost: null },
    })} />)
    expect(ui).toContain("₹1,00,00,000 (INR 10,000,000)")
    expect(ui).toContain("Prices fixed")
    expect(ui).toContain("2027-01-04 00:00:00 UTC")
    expect(ui).toContain("Which companies count toward this target?")
    expect(ui).toContain("Do nothing (hold baseline)")
    expect(ui).toContain("Not estimated")
  })
  it("keeps quotes separate from authority and drops conflicting revisions and invalid terms", () => {
    const advice = { revision: value.revision, decision: "investigate", selected: "verify", permissionFor: null,
      validUntil: Date.parse(period.endAt), executionAuthorityGranted: false, reservation: null } as const
    const show = (patch: Record<string, unknown> = {}) =>
      renderToStaticMarkup(<MandateProgress value={value} advice={{ ...advice, ...patch }} />)
    expect(show()).toContain("Recommended check · verify")
    expect(show()).toContain("No budget reserved or execution authorized.")
    expect(show({decision: "request_permission", selected: null, permissionFor: "review"})).toContain("Permission needed for review")
    for (const mismatch of [{revision: 2}, {executionAuthorityGranted: true}, {reservation: "id"},
      {validUntil: 0}, {validUntil: NaN}, {permissionFor: "review"}, {decision: "unknown"}]) {
      expect(show(mismatch)).not.toContain("Compute advice")
    }
  })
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
    const pending = renderToStaticMarkup(<MandateProgress value={{ ...current, measures: { ...current.measures,
      netProfit: money, collectedCash: null, incrementalCash: { lower: "0", upper: "0" }, gap: "0", minimumUnrestrictedCash: "8" },
      unknowns: ["a current bank record"] }} compact />)
    for (const term of ["Settlement pending", "a current bank record", "Cash collected</dt><dd>Unavailable",
      "Incremental cash in period</dt><dd>USD 0", "Lowest unrestricted cash</dt><dd>USD 8"]) expect(pending).toContain(term)
    expect(renderToStaticMarkup(<MandateProgress value={{ ...current, event: "withdrawn" }} />)).toContain("Completion withdrawn")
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
  it("shows conditional downside and the best substitute beside its governing evidence", () => {
    const input = { ...value, selected: ["a"], evidenceDigest: "a".repeat(64), readId: id(10),
      proposals: [{ key: "a", lever: "Refurbishment", source: "lot A", exposure: "aisle 1", projectedNet: "80", cashRequired: "10",
        objections: [], experiment: "Check yields", allocation: { foregoneNet: "30", alternativeNet: "50", alternative: [1] } },
      { key: "b", lever: "Wholesale", source: "lot B", exposure: "aisle 1", projectedNet: "50", cashRequired: "0",
        objections: [], experiment: "Verify receipts" }],
      organization: { readId: id(10), ownerId: value.ownerId, generation: 1, evidenceDigest: "a".repeat(64),
        mode: "pooled", reason: "One record supports both forecasts.",
        groups: [{ keys: ["a"], latestStartAt: period.endAt, fallback: "Retain the wholesale offer", status: "checked",
          stepId: id(11), findings: [{ key: "a", downside: "-20", breakEvenBps: 2000, switchBps: 7000, nextEvidence: "Measure rejects" }] }] } }
    const ui = renderToStaticMarkup(<MandateProgress value={MissionRevision.parse(input)} />)
    for (const phrase of ["Shared review", "Forecast at stake · USD 30", "Wholesale · USD 50", "USD -20", "20%", "70%", "Measure rejects", id(11)]) expect(ui).toContain(phrase)
    expect(MissionRevision.safeParse({ ...input, evidenceDigest: "b".repeat(64) }).success).toBe(false)
  })
  it("rejects unbound profit even if the interval parses", () => {
    expect(MissionRevision.safeParse({ ...value, measures: { ...value.measures, netProfit: money } }).success).toBe(false)
  })
  it("keeps an unfilled post and a bounded comparison separate from a real reservation", () => {
    const input = { ...value, selected: ["solo"], readId: id(5), evidenceDigest: "f".repeat(64),
      proposals: [{ key: "solo", lever: "Finish", experiment: "Check prices", exposure: "paint", source: "Buyer report",
        objections: [], projectedNet: "200", cashRequired: "90",
        allocation: { foregoneNet: "50", alternative: [1], alternativeNet: "150", alternativeCeiling: "175" } },
      { key: "pair", lever: "Seal", experiment: "Check coverage", exposure: "tools", source: "Shop floor",
        objections: [], posts: [3, 3, 3], projectedNet: "230", cashRequired: "10" }],
      organization: { mode: "delegated", ownerId: value.ownerId, generation: 1, readId: id(5), evidenceDigest: "f".repeat(64),
        reason: "Check coverage", groups: [{ keys: ["solo"], latestStartAt: period.endAt, fallback: "Hold",
          testStaffing: true, stepId: id(6), status: "checked",
          findings: [{ key: "solo", downside: "-5", breakEvenBps: 20, switchBps: null, nextEvidence: "Confirm" }],
          vacancy: { index: 1, post: 2, plan: [1], qualified: 2, startBy: period.endAt, net: "230", toTie: "30", freeCash: "90" } }] } }
    const ui = renderToStaticMarkup(<MandateProgress value={MissionRevision.parse(input)} />)
    for (const term of ["Specialist review", "3 posts compete for 2 available units", "USD 30", "USD 90",
      "No capacity has been reserved", "Search incomplete", "USD 175", "Feasible plan"]) expect(ui).toContain(term)
    expect(ui).not.toContain("Best plan without")
    const [g] = input.organization.groups
    const empty = { ...input, selected: [], organization: { ...input.organization, groups: [
      { ...g, keys: [], findings: [], vacancy: { ...g.vacancy, toTie: g.vacancy.net } },
    ] } }
    const held = renderToStaticMarkup(<MandateProgress value={MissionRevision.parse(empty)} />)
    expect(held).toContain("Unfunded work")
    expect(held).toContain("USD 230")
    expect(MissionRevision.safeParse({ ...empty, selected: ["solo"] }).success).toBe(false)
    expect(MissionRevision.safeParse({ ...empty, organization: { ...empty.organization,
      groups: [{ ...empty.organization.groups[0], testStaffing: undefined }] } }).success).toBe(false)
    input.organization.groups[0].vacancy.index = 2
    expect(MissionRevision.safeParse(input).success).toBe(false)
  })
})

it("shows a challenged supplier alternative even when the ordinary schedule has no gain", () => {
  const empty = { batches: [], orders: [], terms: [], proceeds: "0", costs: "0", outlay: "0", net: "0",
    firstUse: null, collectBy: null }
  const by = "2026-01-05T00:00:00Z"
  const at = "2026-01-07T00:00:00Z"
  const inquiry = { stage: "draft", term: "supply", batch: "assembly", party: "mill", inspector: "auditor",
    until: by, at, gross: "20", cash: "10", offset: "10", fee: "0", premium: "0", face: "20", payable: "10",
    conditionalNet: "16", versus: "0", digest: "a".repeat(64), remaining: "1", maxExtra: "1", orders: ["sale"],
    lots: [{ order: "sale", sku: "item", units: 1, by, face: "10" }], requiredStock: [],
    schedule: { ...empty, batches: ["assembly"], orders: ["sale", "later"], terms: ["supply"], proceeds: "36",
      costs: "20", outlay: "20", net: "16", firstUse: by, collectBy: period.endAt } }
  const render = (checked: boolean) => renderToStaticMarkup(<MandateProgress value={MissionRevision.parse({
    ...value, proposals: [{ key: "production/alternative", activity: "capacity", lever: "Keep stock",
      experiment: "Check delivery", source: "Operating register", exposure: "production", projectedNet: "0",
      cashRequired: "0", objections: ["Nonpositive contribution after costs"], production: {
        versions: [id(11)], expires: by, complete: true, visited: 10, rights: [], flows: [], direct: empty,
        immediate: empty, alternative: empty, preferred: empty, excluded: [], blockedInputs: [], exchange: inquiry,
        ...(checked && { incumbent: { net: "0", selected: [] } }),
      } }],
  })} />)
  expect(render(false)).not.toContain("Draft for review")
  const checked = render(true)
  expect(checked).toContain("Draft for review")
  expect(checked).toContain("Conditional net USD 16 versus USD 0")
  expect(checked).not.toContain("Selected for investigation")
})
