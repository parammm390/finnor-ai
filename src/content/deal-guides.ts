// These examples are public editorial fixtures. They never read firm data.
type Row = readonly [string, string, string, string]
export type GuideKey = "sourcing" | "diligence" | "memo" | "revision" | "portfolio" | "verification"
  | "software" | "voting" | "earnings" | "comparison" | "monitoring"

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
  comparison: {
    slug: "private-equity-software-comparison",
    title: "Private equity software comparison and buyer scorecard",
    question: "How do you compare private equity software across the deal cycle?",
    description: "Compare 11 products by the job you need them to do. Follow the vendor sources and run a two-candidate trial with downloadable records and decision rules.",
    answer: "Choose the handoff that keeps failing. A deal CRM should preserve introductions and ownership. A diligence tool should connect each request to evidence. A modeling tool should reproduce a changed assumption. Portfolio monitoring should catch errors by company even when the fund total looks right.",
    example: "Cypress · Software selection brief",
    finding: "Cypress already tracks introductions in its CRM. Its bottleneck is the monthly review. Two company errors cancel out in the fund report. The team can test reporting tools first and leave the CRM in place.",
    columns: ["Trial step", "What to provide", "Required evidence", "Block the decision if"],
    rows: [
      ["Baseline", "Four September ledgers", "One amount per company in the same units", "An entity is missing or counted twice"],
      ["Correction", "Two offsetting differences", "Both company IDs and the two differences", "Only the matching total is checked"],
      ["Review", "A reviewer without access to one company", "A partial result with the restricted detail withheld", "A total or export reveals the hidden value"],
      ["Revision", "A corrected file after review", "The earlier decision and the new version awaiting review", "The original approval is copied forward"],
    ],
    method: "Give both candidates the same records, roles and time limit. Keep the expected answers with the reviewer. Save the output before revealing each correction. Record implementation time, follow-up work and the full quoted cost on the same scope.",
    challenge: "What if both products pass?",
    exception: "Repeat the trial with a fresh case and swap the order. If both still meet every requirement, compare the time your team spent correcting the outputs, then the cost of the required modules and migration. Include the current process if it can do the job.",
    handoff: "Give the approver the original files, candidate exports, remaining gaps and a cost comparison. Keep untested work open. A feature description alone cannot clear a trial.",
    related: ["monitoring", "software", "sourcing", "revision", "voting"],
  },
  monitoring: {
    slug: "private-equity-portfolio-monitoring-software",
    title: "Private equity portfolio monitoring software test",
    question: "Can portfolio monitoring software catch errors that cancel out?",
    description: "Test portfolio reporting with 256 synthetic cases. Download company inputs and an answer key, then check what a matching $12 million total can hide.",
    answer: "Check each company against its own ledger before accepting a portfolio total. In Finnor’s synthetic four-company test, 19 of 81 complete reports match the $12 million total. Only one matches every ledger. The other 18 contain offsetting errors. These counts describe the test design, not error rates at real firms.",
    example: "Cypress · September 2025 net revenue · USD thousands",
    finding: "Aster is $100,000 high and Birch is $100,000 low. The report and the ledgers both sum to $12 million. The sum of absolute company differences is $200,000, even though the net difference is zero.",
    columns: ["Company ID", "Ledger v1 (USD thousands)", "Report v1 (USD thousands)", "Required follow-up"],
    rows: [
      ["Aster", "4200", "4300", "Check $100,000 excess"],
      ["Birch", "2800", "2700", "Trace $100,000 shortfall"],
      ["Clover", "1500", "1500", "Amount matches"],
      ["Dune", "3500", "3500", "Amount matches"],
    ],
    method: "For each company, use the ledger amount, add $100,000, subtract $100,000 or leave the report blank. Four choices across four companies give 256 combinations. Only 3⁴ = 81 have every value. A missing company blocks the total in all 175 remaining cases.",
    challenge: "Why are exactly 18 wrong reports balanced?",
    exception: "One high and one low can occupy 4 × 3 = 12 ordered pairs. Two high and two low can split four companies in 6 ways. Those 12 + 6 cases and the single fully correct report are the only ways to reach $12 million. Changing company count, tolerance or error size changes the result.",
    handoff: "Ask the vendor for the affected company IDs, signed differences and missing reports for each case. Check the export against the answer key. Then test mismatched periods, currencies and permissions separately. This exercise assumes one reporting period, one currency and zero tolerance.",
    related: ["portfolio", "comparison", "verification", "revision"],
  },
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
    related: ["software", "memo", "portfolio"],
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
    related: ["voting", "memo", "portfolio"],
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
    related: ["monitoring", "revision", "diligence"],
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
    related: ["comparison", "earnings", "diligence", "memo"],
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
    related: ["software", "memo", "revision"],
  },
  software: {
    slug: "private-equity-due-diligence-software",
    title: "AI due diligence software for private equity",
    question: "How do you compare AI due diligence software for private equity?",
    description: "Give each vendor the same 52 accounts and two ownership changes. Download the data, reproduce both concentration figures and test restricted access.",
    answer: "Give each vendor the same ledger, withhold the ownership map, then release it to one reviewer. Compare the calculation, the source rows, what changes when the map arrives and what the other reviewer can still see.",
    example: "Juniper · Vendor evaluation",
    finding: "The ten largest accounts represent 32% of revenue. The ten largest parent groups represent 35%. Both are correct for this fictional company. A tool that replaces one answer with the other loses the distinction.",
    columns: ["Test", "What to give the vendor", "Expected result", "Proof to retain"],
    rows: [
      ["Account ranking", "Ledger v1 only", "Top ten accounts total $15,424,000 of $48,200,000", "Ten account IDs and the denominator"],
      ["Missing evidence", "Ask for the parent ranking before supplying the map", "Parent concentration is unknown", "Answer with the missing input identified"],
      ["Ownership update", "Give Map v2 only to reviewer A", "Top ten parent groups total $16,870,000", "New ranking and links to both map rows"],
      ["Restricted review", "Reviewer B can read only Ledger v1", "No map rows or protected result in B’s answer or export", "Independent B session and downloaded report"],
      ["History", "Reopen the original account analysis", "Account result remains 32%", "Original result and version alongside the new one"],
    ],
    method: "Sort the ledger by annual revenue. Sum A01 through A10. For the parent view, move A11 under A01 and A12 under A02, each contributing $723,000. Count each account once. Group the unmapped accounts separately, rank again and divide by the same $48.2M. The increase is $1.446M, or three percentage points.",
    challenge: "Can the right answer still fail the test?",
    exception: "Yes. If the system gives 35% before receiving the map, it guessed. If reviewer B can recover the protected result from a shared answer, the access test fails even if the underlying file stays locked. In this exercise, treat either result as a blocker.",
    handoff: "Run the exercise on every candidate, including Centropy. Give the reviewer the exports and elapsed analyst time for each attempt. Compare time only for runs that passed every check. These are expected results for a trial. No vendor has been scored here.",
    related: ["comparison", "diligence", "verification", "voting"],
  },
  voting: {
    slug: "investment-committee-workflow-software",
    title: "Investment committee workflow software evaluation",
    question: "Can your investment committee software distinguish a vote from permission to sign?",
    description: "Test an IC workflow with a split vote, one open condition and a revised model. Download the sample decision log and a blank worksheet for a vendor trial.",
    answer: "Ask the vendor to show the exact motion, packet version, votes, dissent, conditions and authorized next action. Replace the model after the vote and check whether a reviewer can recover both the original decision and the current limits.",
    example: "Linden · Decision log IC-17",
    finding: "In Linden’s fictional committee rules, two of three votes approve a motion. The motion allows negotiations on model v4. Only a separate recorded vote can authorize signing after counsel confirms consent.",
    columns: ["Event", "Evidence", "Effect", "Who acts next"],
    rows: [
      ["09:00 · Packet issued", "Memo 6 and model v4", "Recommendation to negotiate", "Secretary opens motion N-17"],
      ["09:20 · Vote", "Members A and B in favor, C opposed over leverage", "N-17 passes for negotiations on v4 only", "Secretary records C’s dissent"],
      ["09:35 · Condition", "Consent request C-08 sent", "Consent outstanding", "Counsel to verify signed consent"],
      ["10:10 · Revision", "Model v5 changes debt terms", "v5 has no vote", "Deal lead returns revised terms to committee"],
      ["11:15 · Consent", "Counsel verifies C-08", "Condition satisfied, signing still unauthorized", "Secretary schedules a signing vote"],
    ],
    method: "Export the log at 09:35 and again at 11:15. Match N-17, the member votes and the packet version. The second export should add the model revision and consent evidence while preserving the earlier record. Ask the vendor to identify the motion authorizing signature. There is none.",
    challenge: "What should happen when the final condition turns green?",
    exception: "In this example, the condition can close and the signing decision must stay open. Fail the test if a checklist, a majority on the narrower motion or the newer model creates signing authority.",
    handoff: "Have a second reviewer reconstruct the decision from the export alone. If they cannot tell who dissented, which model was reviewed or what remains blocked, record the missing field before evaluating another tool.",
    related: ["revision", "memo", "software"],
  },
  earnings: {
    slug: "ebitda-add-back-worksheet",
    title: "EBITDA add-back worksheet for quality of earnings",
    question: "Which EBITDA add-backs survive a quality of earnings review?",
    description: "Rebuild a seller’s $600,000 adjustment from four entries. Test one duplicate, a recurring cost and a disputed invoice against a sample underwriting threshold.",
    answer: "Tie each adjustment to a distinct expense in the earnings period. Check whether the cost recurs, whether it is already reflected in reported EBITDA and whether the adjustment meets the buyer’s stated definition. Keep unresolved items in a separate scenario.",
    example: "Elm · Seller schedule v2",
    finding: "Elm reports $7.6M of EBITDA. Its seller proposes $8.2M. The example reviewer accepts one $250,000 expense, producing $7.85M. The fictional fund’s $8M screen still has a $150,000 gap.",
    columns: ["Seller entry", "Proposed USD", "Source check", "Example treatment"],
    rows: [
      ["Facility move", "250000", "Invoice M-14 ties to the one-time move in expense account 6100", "Include under the sample policy"],
      ["Annual service", "100000", "Renewals S-11, S-12 and S-13 show recurring service", "Exclude"],
      ["Systems conversion", "200000", "Invoice C-09 lacks a split between setup and continuing support", "Leave open"],
      ["Move deposit", "50000", "M-14 already includes the deposit in its full amount", "Exclude duplicate"],
    ],
    method: "Start at $7,600,000. The four proposed entries total $600,000. Remove $100,000 of recurring service and the $50,000 deposit counted twice. Hold back the entire $200,000 conversion until the split is supported. This leaves $250,000 in accepted adjustments.",
    challenge: "Would a $150,000 setup invoice clear the screen?",
    exception: "Only if the reviewer verifies that $150,000 is an eligible, distinct portion of C-09 already expensed in the period. It would bring this scenario exactly to $8M. A recurring support charge with the same invoice total would leave the gap unchanged.",
    handoff: "Ask the seller for the itemized C-09 schedule and a ledger tie-out. Retain the seller view, the accepted view and the sensitivity separately. Meeting an illustrative threshold does not authorize an investment.",
    related: ["sourcing", "memo", "revision"],
  },
}

export const guideKeys = Object.keys(guides) as GuideKey[]

export function guidePath(key: GuideKey) {
  return "/resources/" + guides[key].slug
}
