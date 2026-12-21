// Only describe the cited material. A trial result belongs to the buyer.
export const softwareSources = [
  {
    job: "Sourcing and CRM",
    rows: [
      ["4Degrees", "https://www.4degrees.ai/use-cases/private-equity-crm",
        "Introduction paths through the firm’s relationships",
        "Remove an intermediary’s access and check the path again."],
      ["Affinity", "https://www.affinity.co/industries/private-equity",
        "Relationship history and meeting preparation",
        "Give two bankers the same name. Check which meeting enters the brief."],
      ["Carta Deal CRM", "https://carta.com/product-updates/deal-crm/",
        "Contact management, relationship mapping and deal status",
        "Change a deal stage during a review. Compare the saved view with the new status."],
      ["InvestorFlow", "https://www.investorflow.com/deal-pipeline-management/",
        "Salesforce-based tracking by deal stage, source and owner",
        "Submit the same company through two bankers. Retain both sources and one follow-up owner."],
    ],
  },
  {
    job: "Diligence and modeling",
    rows: [
      ["AtlasAI", "https://atlas-ai.io/solutions/private-equity.html",
        "Contract provisions linked to source clauses",
        "Supply a signed amendment. Ask which clause changed and where the old one still applies."],
      ["DealRoom", "https://dealroom.net/product/diligence",
        "Assigning and tracking diligence requests alongside documents",
        "Attach a partial response. Check who still owns the unanswered part."],
      ["Mosaic", "https://www.mosaic.pe/for-private-equity",
        "Leveraged buyout scenarios and Excel exports",
        "Change just the purchase price. Reproduce the resulting equity requirement from the export."],
    ],
  },
  {
    job: "Portfolio monitoring",
    rows: [
      ["FactSet Cobalt", "https://advantage.factset.com/hubfs/factset-for-private-equity-and-venture-capital-brochure.pdf#page=2",
        "Financial metric ingestion and KPI tracking (PDF, p. 2)",
        "Compare the four reported amounts with the ledgers before relying on the total."],
      ["FIS Private Equity Rainmaker", "https://www.fisglobal.com/-/media/fisglobal/files/pdf/product-sheet/fis-private-equity-rainmaker-product-sheet.pdf#page=1",
        "Portfolio company collection and validation services (PDF, pp. 1–2)",
        "Withhold one report. Ask who follows up, what stays open and which work the service covers."],
    ],
  },
  {
    job: "Review and approvals",
    rows: [
      ["Centropy by Finnor", "https://finnorai.com/product",
        "A sample deal investigation, evidence review and committee preparation",
        "Change the forecast after a vote. Ask which version the reviewer saw and what is pending."],
      ["Process Street", "https://www.process.st/help/docs/approvals/",
        "Approval tasks for selected steps or sections of a workflow",
        "Reject one item in a group. Check which downstream tasks can still proceed."],
    ],
  },
] as const

export const trialChecks = [
  ["Company detail", "Identify both offsetting company differences. Save the exported rows."],
  ["Missing report", "Withhold one company. Require an incomplete report and a named owner for follow-up."],
  ["Restricted review", "Test with a second role. Check the screen and export for restricted values or totals that reveal them."],
  ["New version", "Revise the report. Find the earlier sign-off and verify the replacement still awaits review."],
] as const

export type TrialMark = "Untested" | "Pass" | "Fail"

export function trialVerdict(marks: readonly TrialMark[]) {
  if (marks.includes("Fail")) return "Blocked by a failed check"
  if (marks.length !== trialChecks.length || !marks.every(mark => mark === "Pass")) return "Trial incomplete"
  return "All four checks passed by your assessment"
}
