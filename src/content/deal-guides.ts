// These examples are public editorial fixtures. They never read firm data.
type Row = readonly [string, string, string, string]
export type GuideKey = "sourcing" | "diligence" | "memo" | "revision" | "portfolio" | "verification"

export interface DealGuide {
  slug: string
  title: string
  question: string
  description: string
  answer: string
  example: string
  finding: string
  columns: Row
  rows: readonly Row[]
  method: string
  challenge: string
  exception: string
  handoff: string
  related: [GuideKey, GuideKey, ...GuideKey[]]
}

export const guides: Record<GuideKey, DealGuide> = {
  memo: {
    slug: "investment-committee-memo-template",
    title: "Private equity investment committee memo template",
    question: "What belongs in a private equity investment committee memo?",
    description: "Download a sample IC memo and a blank template. Trace revenue growth, document conflicting evidence and separate a recommendation from a vote.",
    answer: "Lead with the decision requested. State the investment case, the strongest reason to decline, the evidence behind each figure and the conditions still open. Give each condition an owner. Record the actual vote separately.",
    example: "Northstar · IC memo 03",
    finding: "The deal lead requests more diligence. Revenue grew 18.1%, but the team cannot yet tell how much revenue depends on its largest customers. No vote has taken place.",
    columns: ["Memo section", "Draft for discussion", "Source", "Review status"],
    rows: [
      ["Decision requested", "Continue diligence before a purchase decision", "Deal brief v3", "Proposal only"],
      ["Investment case", "Revenue rose from $40.8M to $48.2M", "Financials v12 · Income statement row 8", "Recalculated"],
      ["Growth bridge", "$5.1M net expansion plus $2.3M new business", "Revenue bridge v2 · page 4", "Agrees to total change"],
      ["Downside", "Top ten customers represent 32% or 35% of revenue", "Cohorts v7 and Ledger v18", "Disputed"],
      ["Condition", "Finance lead to supply a common customer map before the next vote", "Risk register · item 4", "Open"],
      ["Disposition", "No authorization to close", "Committee minutes", "Vote pending"],
    ],
    method: "For the two years ending in December, subtract $40.8M from $48.2M. Divide the $7.4M increase by the earlier $40.8M to get 18.1% rounded. The $5.1M and $2.3M components explain the change, but say nothing about its durability.",
    challenge: "Would an accurate growth rate justify approving the transaction?",
    exception: "The growth calculation survives review. The concentration claim still has two incompatible inputs. A reviewer can accept the arithmetic and leave the recommendation open.",
    handoff: "The deal lead should attach the reconciled schedule and a revised downside case. The committee secretary records the vote, dissent and remaining conditions against the exact memo version reviewed.",
    related: ["diligence", "verification", "revision"],
  },
  diligence: {
    slug: "diligence-exception-register",
    title: "Due diligence exception register",
    question: "How do you reconcile two customer concentration figures?",
    description: "Work through a 32% versus 35% customer concentration discrepancy. Download the diligence request register and check what would close each item.",
    answer: "Keep both figures visible. Match the entity, period, currency, customer grouping and revenue denominator before comparing the top ten. Assign the discrepancy to a reviewer and define what evidence closes it.",
    example: "Northstar · Request 04",
    finding: "The report and the ledger differ by three percentage points. The common denominator makes it possible to size the gap. It cannot tell the team which accounts belong together.",
    columns: ["Request", "Source received", "Owner", "Evidence still needed"],
    rows: [
      ["Confirm net revenue", "Financials v12 · $48.2M for year ended December", "Controller", "Matched in both extracts"],
      ["Test account rollup", "Cohorts v7 · top ten at 32%", "Revenue analyst", "Parent and subsidiary IDs"],
      ["Retie the ledger", "Ledger v18 · top ten at 35%", "Controller", "Year-end map and exclusions"],
      ["Clear the exception", "Risk register · item 4", "Deal lead", "Rerun both lists and document residuals"],
    ],
    method: "Using the displayed shares, 32% of $48.2M implies $15.424M and 35% implies $16.870M. The implied spread is $1.446M. Ask for unrounded extracts before treating that amount as a ledger difference.",
    challenge: "Can we split the difference and use 33.5%?",
    exception: "A midpoint has no source. Two subsidiaries may count as one customer in one report and two in the other. Group both sets by the same parent IDs and rerank them before choosing the top ten.",
    handoff: "Send the mapping request to finance. Keep the item open until the reviewer can reproduce the agreed population, exclusions and denominator. Attach any unresolved difference to the memo.",
    related: ["memo", "portfolio"],
  },
  revision: {
    slug: "ic-approval-after-forecast-change",
    title: "Forecast revisions after IC approval",
    question: "What happens when a forecast changes after IC approval?",
    description: "Compare two forecast versions, trace the original investment committee vote and check a revised shipment schedule even when its total is unchanged.",
    answer: "Keep the original vote tied to the forecast the investment committee reviewed. Record the revision separately and identify the assumptions and exhibits it changes. Your firm’s policy determines when to reopen a decision.",
    example: "Harbor · Forecast register",
    finding: "Vote 04 covered version 7 at 120 shipments. Version 8 forecasts 108 shipments, down 10%. The revised case awaits review.",
    columns: ["Record", "Source", "What changed", "Decision"],
    rows: [
      ["September 3", "Forecast v7 · D14", "FY2027 base case of 120 units", "Vote 04 applies to v7"],
      ["September 10", "Forecast v8 · D14", "Supplier schedule revised to 108 units", "Pending review"],
      ["Affected exhibits", "Model v8 · working capital and liquidity", "Collection timing may move", "Recalculate before release"],
    ],
    method: "Compare the same entity, scenario, year and unit. The change is (108 − 120) ÷ 120 = −10%. This is a change in expected shipments. Actual shipments have yet to be observed.",
    challenge: "If both versions show 120 units, can the old vote carry forward?",
    exception: "An equal total can hide a timing change. Move four shipments from Q3 to Q4 and annual volume stays flat, but the expected cash collection date may change. Check the quarterly schedule against the authority recorded in the original vote.",
    handoff: "The model owner should update affected exhibits and document the reason for the change. The authorized reviewer records whether a new vote is needed, who decided and which version the decision covers.",
    related: ["memo", "portfolio"],
  },
  portfolio: {
    slug: "portfolio-kpi-reconciliation",
    title: "Portfolio KPI reconciliation worksheet",
    question: "Why does the board pack disagree with portfolio company revenue?",
    description: "Reconcile a portfolio company’s board pack to its ledger. Separate a unit conversion, a late credit and an unresolved difference in a downloadable worksheet.",
    answer: "First match the entity, accounting period, reporting currency and definition. Convert both figures into one unit. Bridge each remaining difference to a dated source and leave any unexplained balance open.",
    example: "Cedar · September reporting",
    finding: "The board pack shows $2.40M of September revenue. The ledger shows $2.37M. One credit explains $20,000 of the $30,000 gap, leaving $10,000 unresolved.",
    columns: ["Line", "Source", "Amount", "Interpretation"],
    rows: [
      ["Starting point", "Board pack v3 · page 6", "USD 2.40 million", "Net revenue for September"],
      ["Reconciliation target", "Ledger v9 · account 4000", "USD 2,370 thousand", "Same month and entity"],
      ["Late credit", "Credit note CN-18", "USD 20,000 reduction", "Posted after board pack cutoff"],
      ["Remaining difference", "Bridge v1 · line 4", "USD 10,000", "Owner to investigate"],
    ],
    method: "Express both inputs in USD. Subtract $20,000 from $2,400,000 and compare the resulting $2,380,000 with $2,370,000. The difference is $10,000. The unit conversion itself creates no economic change.",
    challenge: "Does locating the credit close the month?",
    exception: "Only part of the difference is explained. If the credit was already included in the board figure, subtracting it again would overstate the reconciliation. Check the posting date and the original extract.",
    handoff: "Ask the portfolio controller for the ledger detail and cutoff policy. The operating partner can then decide whether to issue a revised pack and identify which board materials it replaces.",
    related: ["revision", "diligence"],
  },
  sourcing: {
    slug: "private-equity-deal-screening",
    title: "Private equity deal screening worksheet",
    question: "What should a sourcing team hand over to diligence?",
    description: "Screen a US middle-market opportunity against a sample mandate, identify duplicate outreach and assign a follow-up before moving the deal to diligence.",
    answer: "Hand over one company record, its source, the relationship owner, the mandate test and the facts still missing. Check for an existing conversation before contacting the company or its banker.",
    example: "Alder · Screening note 12",
    finding: "Two introductions point to the same legal entity. The analyst can resolve the duplicate outreach risk, but a proposed earnings adjustment still needs evidence.",
    columns: ["Check", "Evidence", "Decision", "Next owner"],
    rows: [
      ["Relationship", "CRM entry A-17 and banker email B-04 share entity ID 217", "Route both introductions to one owner", "Sourcing lead"],
      ["Mandate", "Example fund screen · US businesses with at least $8M EBITDA", "Apply the agreed earnings definition", "Deal lead"],
      ["Reported earnings", "CIM v2 · page 16 lists $7.6M EBITDA", "Below the sample floor", "Analyst"],
      ["Proposed add-back", "Seller schedule v1 · $0.6M", "Supporting invoices missing", "Finance lead"],
    ],
    method: "The seller’s proposed case gives $7.6M + $0.6M = $8.2M. The documented case is $400,000 below the example threshold. The team would need support for at least $400,000 of qualifying adjustments to meet that screen.",
    challenge: "Would matching company names be enough to combine the introductions?",
    exception: "Two subsidiaries may share a trading name. Without the matching entity ID or other conclusive evidence, retain both records and send them for review before outreach.",
    handoff: "Log the relationship owner and hold the mandate decision. Request the invoices, the adjustment rationale and the earnings period. Preserve a decline if the agreed screen still fails.",
    related: ["diligence", "memo"],
  },
  verification: {
    slug: "verify-ai-investment-memo-citations",
    title: "AI investment memo citation checklist",
    question: "How do you verify an AI-generated investment memo before committee?",
    description: "Check an AI-drafted memo against the original sources. Test numerical support, stale versions, disputed facts and access for the intended reviewer.",
    answer: "Split each sentence into claims. Open the cited version as an authorized reviewer, locate the supporting cell or passage and recompute each material number. Remove unsupported conclusions and route conflicts to a named owner.",
    example: "Northstar · Independent review",
    finding: "One sentence says revenue rose 18.1% and the customer base became safer. Only the first claim can be reproduced from the cited financial statements.",
    columns: ["Claim to test", "Locator", "Result", "Reviewer action"],
    rows: [
      ["Revenue was $48.2M", "Financials v12 · Income statement row 8", "Supported", "Match year and unit"],
      ["Revenue grew 18.1%", "Same row · prior year $40.8M", "Reproducible", "Keep the calculation"],
      ["Customer risk fell", "Cohorts v7 · 32% versus Ledger v18 · 35%", "Conflicting inputs and no prior trend", "Remove the conclusion"],
      ["The committee approved closing", "Memo 03 · recommendation only", "Unsupported", "Require an actual decision record"],
    ],
    method: "Check each claim independently. Growth equals ($48.2M − $40.8M) ÷ $40.8M, or 18.1% rounded. A revenue comparison cannot establish which customers drove the result or whether their concentration fell.",
    challenge: "What if the analyst can open the file but the reviewer cannot?",
    exception: "Keep the item unverified for that reviewer. Check their authorization and request an approved review path. A copied excerpt or a link to a different version cannot establish that they inspected the cited evidence.",
    handoff: "Save the memo revision, the source versions, the reviewer and the outcome for each claim. If a referenced source changes, identify the affected statements and review those claims again before circulation.",
    related: ["memo", "revision"],
  },
}

export const guideKeys = Object.keys(guides) as GuideKey[]

export function guidePath(key: GuideKey) {
  return "/resources/" + guides[key].slug
}
