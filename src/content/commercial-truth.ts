export const DEPLOYMENT_START_USD = 30_000

export const productCategory = "Private Equity decision + execution infrastructure"

export const productPillars = [
  {
    name: "Company Brain",
    verb: "Find the original record",
    copy: "See related documents, findings, risks, and commitments for a deal. If two records disagree, you can open each version and check the difference.",
  },
  {
    name: "Underwriting",
    verb: "Trace a model output",
    copy: "Follow a change back to its assumption, source, and model version. Compare a scenario with the approved case before making a revision.",
  },
  {
    name: "Investment committee",
    verb: "Prepare a decision",
    copy: "Keep the memo, outstanding questions, recommendations, votes, dissent, and conditions together. A draft stays separate from the committee’s final decision.",
  },
  {
    name: "Work",
    verb: "Give every follow-up an owner",
    copy: "Turn a missing exhibit or closing condition into an assignment. Keep its due date, dependencies, and review criteria with the work.",
  },
  {
    name: "Approvals",
    verb: "Check permission when an action runs",
    copy: "A proposed change needs permission for the specific record and version. If the underlying evidence changes, the reviewer can look at the new information.",
  },
  {
    name: "Evidence and receipts",
    verb: "Verify the outcome",
    copy: "See what a worker attempted and what the destination recorded. A document request remains open until the right exhibit arrives and passes review.",
  },
  {
    name: "AI workforce",
    verb: "Delegate a repeatable responsibility",
    copy: "Choose a bot, define its assignment, and set limits on the records and actions it can use. The team keeps control of investment decisions.",
  },
] as const

export const operatingAreas = productPillars.map((pillar, index) => ({
  ...pillar,
  accent: ["electric", "blue", "violet", "orange"][index % 4],
}))

export const faqItems = [
  {
    question: "What is Centropy?",
    answer:
      "Centropy is Finnor’s AI workspace for private equity teams. Analysts can check figures against source files, deal leads can assign diligence work, and committee members can review the evidence behind a proposal.",
  },
  {
    question: "Where does my team start?",
    answer:
      "Sign in to open an investigation, review work, or choose a bot. Team members with individual assignments can use the employee desk to open their briefs. What each person sees depends on their access.",
  },
  {
    question: "Can Centropy approve an investment?",
    answer:
      "No. Centropy can prepare a memo, compare scenarios, and flag missing evidence. Your authorized committee members cast votes and record the decision.",
  },
  {
    question: "Do we have to replace our current systems?",
    answer:
      "You can keep the systems your team relies on. During setup, we agree on which source owns each record, how to connect it, and which changes require approval.",
  },
  {
    question: "What is Company Brain?",
    answer:
      "Company Brain brings together the records you can access for a deal, including documents, findings, models, questions, and related work. You can inspect the source behind each connection.",
  },
  {
    question: "What if a figure is out of date or disputed?",
    answer:
      "Centropy identifies a fact as known, unknown, stale, or conflicting. A reviewer can check the source and its date before relying on the number.",
  },
  {
    question: "What can I delegate to a bot?",
    answer:
      "A bot can track closing conditions, check for missing diligence evidence, or identify the dependency holding up a task. You set its scope, review requirements, and what counts as complete.",
  },
  {
    question: "Who can access deal information?",
    answer:
      "Your signed-in identity and permissions determine which records you can open. A shared link or a bot assignment doesn’t give someone access to the rest of a deal.",
  },
  {
    question: "What does setup involve?",
    answer:
      "We start with one workflow, identify the source records, agree on approvals, and test how the team handles missing data or interruptions. Production access follows a separate rollout review.",
  },
  {
    question: "How much does a deployment cost?",
    answer:
      "Production deployments start around $" +
      DEPLOYMENT_START_USD.toLocaleString("en-US") +
      ". We price the final scope around data connections, workflow configuration, testing, and ongoing support.",
  },
] as const
