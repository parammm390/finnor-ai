import { describe, expect, it, vi } from "vitest";
import { interpretOperationalQuery, isConversationalTurn, resolveInstructionRoute } from "@finnor/orchestration";
import { recordReviewInterval, requestedDeadline, requestsMonitoring } from "../../packages/orchestration/src/delegated-work";
import { defaultObjectiveSuccessCondition, prohibitedForInstruction } from "../../packages/orchestration/src/objective-success";
import { safeReadFallbackForInstruction } from "../../packages/orchestration/src/read-routing";
import { plannerInspectionContext } from "../../packages/orchestration/src/planner";
import { createDefaultPluginRegistry, planningCapabilitiesForVertical } from "../../packages/orchestration/src/plugin-registry";

describe("delegated monitoring", () => {
  // a request for a future check survives unavailable and misleading intent providers.
  // Regression property
  it("keeps monitoring requests on the objective path", async () => {
    const provider = vi.fn(async () => JSON.stringify({ route: "CONVERSATION", confidence: "high", executableClauses: [] }));
    for (const instruction of [
      "Over the coming 13 weeks, identify supplier overcharges and pursue recoveries.",
      "Keep me posted on changes to the delivery terms.",
      "Watch the supplier workbook for revisions and flag new exceptions.",
      "For the next 13 weeks, monitor supplier rebates against signed terms. Keep all data private.",
      "Keep an eye on changes to the closing checklist.",
      "Let me know when the supplier revises its terms.",
      "Alert me if any invoice is overdue.",
      "Please keep tabs on covenant breaches.",
      "Every Friday check the revised forecast for exceptions.",
      "Notify me whenever the workbook changes.",
      "Can you watch the selected workbook for changes?",
      "Stay on top of these invoices until they are reconciled.",
      "If the vendor replies, flag any changed terms.",
      "Own the supplier credit review for the next 13 weeks.",
      "Show the current backlog and monitor incoming invoices.",
    ]) {
      const route = await resolveInstructionRoute({ instruction, fastReadDecision: interpretOperationalQuery(instruction),
        conversational: isConversationalTurn(instruction), ctx: { tenantId: "tenant" } }, provider);
      expect(route.route, instruction).toBe("OBJECTIVE");
      expect(defaultObjectiveSuccessCondition(instruction).criteria.some(c => c.kind === "manual_verification")).toBe(true);
    }
    expect(provider).not.toHaveBeenCalled();
  });

  it("distinguishes a mandate from quoted text, negation and a forecast horizon", () => {
    const now = new Date("2026-11-01T00:00:00Z");
    for (const text of ["Explain what it means to monitor a workbook.", "Translate: Watch the invoices for changes.",
      "Tell me what changed last week.", "Tell me which invoices are overdue.",
      "Do not monitor or track invoices.", "What is a 13-week cash flow forecast?", "Prepare a forecast for the next 13 weeks.",
      'Rewrite "Monitor rebates for the next 13 weeks." in a friendlier tone.', "How should I monitor this?"]) {
      expect(requestsMonitoring(text), text).toBe(false);
      expect(requestedDeadline(text, now)).toBeUndefined();
    }
    expect(requestedDeadline("For the next 13 weeks, monitor the selected workbook.", now)?.toISOString()).toBe("2027-01-31T00:00:00.000Z");
    expect(requestedDeadline("Watch for 3 days or for 4 weeks.", now)).toBeUndefined();
  });

  it("preserves the requested cadence without substituting a timer for an event or a payment", () => {
    const fast = "For the next 10 minutes, monitor this fund every minute.";
    const now = new Date("2026-11-01T00:00:00Z");
    expect(recordReviewInterval(fast)).toBe(60_000);
    expect(requestedDeadline(fast, now)?.toISOString()).toBe("2026-11-01T00:10:00.000Z");
    expect(recordReviewInterval("Monitor this deal for the next 13 weeks.")).toBe(604_800_000);
    expect(recordReviewInterval("Monitor this deal daily for the next 2 weeks.")).toBe(86_400_000);
    for (const instruction of ["Monitor this deal every Friday for the next 13 weeks.",
      "Monitor the workbook for changes for 13 weeks.", "Monitor for 13 weeks and pay the revised balance.",
      "Monitor this deal every 2 hours and weekly.", "Notify me if the offer changes over the next 13 weeks."]) {
      expect(recordReviewInterval(instruction), instruction).toBeUndefined();
    }
  });

  it("keeps private research out of web fallback and effect proposals", () => {
    const manifest = planningCapabilitiesForVertical(createDefaultPluginRegistry(), "private_equity");
    for (const instruction of ["Research our internal records for competitor pricing.", "Research benchmarks. Use only our files.",
      "Research rebates without using the internet.", "Look up the current market. Keep everything private."]) {
      expect(safeReadFallbackForInstruction(instruction, ["search_web"]), instruction).toBeNull();
      const prohibited = prohibitedForInstruction(instruction, manifest);
      expect(prohibited).toContain("search_web");
      expect(manifest.filter(row => row.externalSideEffect).every(row => prohibited.includes(row.capability))).toBe(true);
    }
    expect(safeReadFallbackForInstruction("Research public private equity benchmarks.", ["search_web"])).toHaveProperty("action_type", "search_web");
  });
});

// a change in source order cannot hide the only adverse observation.
// Regression property
it("keeps the supplier exception and its source in a bounded redacted planner request", () => {
  const normal = { supplier: "Incumbent", status: "settled", note: "No exceptions" };
  const adverse = { supplier: "Cedar Components", status: "overdue", invoiceId: "late-321", sourceRef: "Sheet1!C322",
    contact: "private@example.com", amount: "12.30" };
  for (const index of [0, 160, 320]) {
    const rows = Array.from({ length: 321 }, (_, i) => i === index ? adverse : normal);
    const prompt = JSON.stringify(plannerInspectionContext({
      businessState: { rows, secret: { schema: "finnor.recorded-revenue-statement.v1", status: "overdue", value: "HIDDEN_AMOUNT" } },
      privateEquityIcBasis: { cases: Array(300).fill(normal) }, actions: rows, businessEffects: rows,
      executionAccess: { computer: { enabled: false } }, eventWake: { event: { id: "event-1" } },
    }));
    expect(prompt.length).toBeLessThanOrEqual(24_000);
    for (const fact of ["late-321", "Sheet1!C322", "12.30", "event-1", '"enabled":false']) expect(prompt).toContain(fact);
    expect(prompt).not.toContain("private@example.com");
    expect(prompt).not.toContain("HIDDEN_AMOUNT");
    expect(JSON.parse(prompt).decisionExceptions.items).toHaveLength(3);
  }
});

it("omits oversized evidence without manufacturing a partial account, value or source", () => {
  const oversized = { account: "whole-or-absent-" + "q".repeat(3000), source: "Ledger!A19" };
  const short = { account: "other", amount: "118.75" };
  const evidence = plannerInspectionContext({ businessState: { entries: [short, oversized] }, actions: [oversized] });
  expect(evidence).toMatchObject({ partial: true, businessState: { entries: [short] }, actions: [] });
  expect(JSON.stringify(evidence)).not.toContain("whole-or-absent-");
});
