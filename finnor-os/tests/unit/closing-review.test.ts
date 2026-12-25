import { randomUUID as uuid } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareClosingChecks, previousClosingComparison } from "../../packages/orchestration/src/closing-comparison";
import { describe, expect, it } from "vitest";
import { buildDealBrief, renderDealBrief } from "@finnor/artifacts/src/deal-brief";
import { ClosingEvidenceSchema } from "@finnor/shared-types/src/closing-evidence";
import { closingReview } from "@finnor/shared-types/src/closing-review";
import { operationalQueryPresentation } from "@finnor/shared-types/src/operational-query-presentation";
import type { ClosingReadinessResult } from "@finnor/shared-types/src/operational-queries";

// Run with FINNOR_RENDER_OFFICE=1 on a host with LibreOffice and Poppler.
// Check the printed pages independently of paragraph, slide and notes XML.
function printedText(archive: Uint8Array, extension: "docx" | "pptx") {
  const dir = mkdtempSync(join(tmpdir(), "closing-review-"));
  try {
    const input = join(dir, "review." + extension);
    writeFileSync(input, archive);
    execFileSync("soffice", ["-env:UserInstallation=" + pathToFileURL(join(dir, "profile")).href,
      "--headless", "--convert-to", "pdf", "--outdir", dir, input], { timeout: 30_000 });
    return execFileSync("pdftotext", ["-layout", join(dir, "review.pdf"), "-"],
      { encoding: "utf8", timeout: 10_000 }).replace(/\s+/g, " ");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function snapshot(): ClosingReadinessResult {
  const dealId = uuid();
  const asOf = "2026-07-01T15:15:00.000Z";
  const source = { kind: "canonical_postgres" as const, tables: ["pe_deals"] };
  return {
    kind: "operational_query_result", intent: "closing_readiness", status: "ok", data: {}, version: 1, source, asOf,
    meta: { version: 1, asOf, source }, execution: { id: uuid(), workId: uuid(), workInputId: uuid(), executionKey: "hidden", status: "succeeded" },
    dealId, dealName: "Harbour Foods", eligible: true, eligibility: { graphVersion: 2 },
    count: 1, page: { returned: 1, hasMore: false, truncated: false, nextCursor: null, limit: 1, totalCount: 1, totalCountExact: true },
    coverage: { limited: false, conditions: 0, items: 0, risks: 0, findings: 0, dependencies: 0, warnings: 0 },
    verifiedClosing: { status: "READY_FOR_PUBLICATION", reasons: [], programme: null, specDigest: "private" },
    truncated: false, failedConditions: [], blockingConditions: [], invalidWaivers: [], integrityErrors: [],
    unverifiedClosingItems: [], blockingDependencies: [], criticalDependencies: [], relevantFindings: [],
    relevantDealRisks: [], epistemicWarnings: [], decisionReadiness: [{
      decisionId: "pe:decision:deal-close:" + dealId, decisionType: "deal_close", ready: true,
      unresolvedPropositionIds: [], acquisitionOptions: [],
    }], queryTrace: ["closing_readiness"],
  };
}

function challenged() {
  const r = snapshot();
  r.eligible = false;
  r.verifiedClosing.status = "BLOCKED";
  r.blockingConditions = Array.from({ length: 9 }, (_, i) =>
    ({ id: uuid(), condition: "Lender consent " + (i + 1), state: "open" }));
  r.failedConditions.push({ id: uuid(), state: "failed", condition: "Property transfer", reason: "Consent expired" });
  r.invalidWaivers.push({ id: uuid(), condition: "State licence", authorityDecisionId: uuid() });
  const evidence = uuid(), finding = uuid(), risk = uuid();
  r.relevantDealRisks = Array.from({ length: 8 }, (_, i) => ({
    id: i === 7 ? risk : uuid(), dealId: r.dealId, severity: i === 7 ? "medium" : "critical",
    state: "open", statement: i === 7 ? "Facility could lapse" : "Unrelated exposure " + i,
    response: i === 7 ? "Obtain a signed extension" : "Review internally", evidenceRefs: [],
    findingRefs: i === 7 ? [finding] : [], epistemicWarnings: [],
  }));
  r.relevantFindings.push({ id: finding, dealId: r.dealId, statement: "Funding ends on 7 July", state: "open",
    evidenceRefs: [evidence], riskRefs: [risk], epistemicWarnings: [] });
  const edge = { dependencyId: uuid(), blocker: { entityType: "pe_deal_risk", entityId: risk },
    blocked: { entityType: "pe_closing_condition", entityId: String(r.blockingConditions[8]!.id) } };
  r.blockingDependencies.push(edge);
  r.criticalDependencies.push({ ...edge, resolved: false, ownerRefs: [], paths: [], workRefs: [],
    blockerState: "open", blockedState: "open", blockerDueAt: null, blockedDueAt: null });
  Object.assign(r.coverage!, { risks: 8, findings: 1, conditions: 11, dependencies: 1 });
  return { r, evidence };
}

describe("one closing decision across the answer, evidence and editable exports", () => {
  it("never turns a failed gate, an incomplete cut or missing independent verification into readiness", () => {
    const baseline = snapshot();
    expect(closingReview(baseline).ready).toBe(true);
    for (const input of [
      { decisionReadiness: [] }, { decisionReadiness: [...baseline.decisionReadiness, ...baseline.decisionReadiness] },
      { decisionReadiness: [{ ...baseline.decisionReadiness[0]!, ready: false }] },
      { decisionReadiness: [{ ...baseline.decisionReadiness[0]!, decisionId: "pe:decision:deal-close:" + uuid() }] },
      { decisionReadiness: [{ ...baseline.decisionReadiness[0]!, unresolvedPropositionIds: ["funding"] }] },
      { truncated: true }, { page: { ...baseline.page, truncated: true } }, { count: 0, page: { ...baseline.page, returned: 0 } },
      { coverage: undefined }, { coverage: { ...baseline.coverage!, limited: true } },
      { coverage: { ...baseline.coverage!, warnings: 1 } }, { integrityErrors: ["Conflict"] },
      { invalidWaivers: [{ id: uuid(), condition: "Consent" }] }, { eligible: false },
      ...(["WAITING", "NOT_REGISTERED", "UNAVAILABLE", "BLOCKED", "CLOSED", "REOPENED"] as const)
        .map(status => ({ verifiedClosing: { ...baseline.verifiedClosing, status } })),
    ]) {
      const r = { ...baseline, ...input };
      const review = closingReview(r);
      expect(review.ready).toBe(false);
      expect(buildDealBrief(r).verdict).toBe(review.verdict);
      expect(operationalQueryPresentation(r).summary).toContain(review.verdict);
      expect(closingReview(ClosingEvidenceSchema.parse(r))).toEqual(review);
    }
  });
  it("attributes the actual blocker, preserves the waiver subject and strips private records", () => {
    const { r } = challenged();
    const text = operationalQueryPresentation(r).summary;
    expect(text).toContain("Funding ends on 7 July");
    expect(text).toContain("Obtain a signed extension");
    expect(text).not.toContain("Unrelated exposure");
    const view = ClosingEvidenceSchema.parse(r);
    expect(view.invalidWaivers).toEqual([{ id: r.invalidWaivers[0]!.id, condition: "State licence" }]);
    expect(JSON.stringify(view)).not.toMatch(/authorityDecisionId|specDigest|executionKey/);
    r.blockingDependencies = [];
    expect(operationalQueryPresentation(r).summary).not.toContain("Funding ends on 7 July");
  });
  it("groups duplicate responses without crossing ownership or concealing the supporting risks", () => {
    const { r } = challenged();
    const actions = () => buildDealBrief(r).sections.find(section => section.title === "Next steps")!.rows;
    const common = actions().filter(item => item.text.includes("Review internally"));
    expect(common).toHaveLength(1);
    expect(common[0]!.text).toContain("Risks 2–8");
    expect(common[0]!.refs).toEqual(r.relevantDealRisks.slice(0, 7).map(risk => risk.id));
    r.relevantDealRisks[2]!.ownerPartyId = uuid();
    expect(actions().filter(item => item.text.includes("Review internally"))).toHaveLength(3);
  });
  it("retains every row in the actual Office files, including later rows and finding-level evidence", async () => {
    const { r, evidence } = challenged();
    // Parse the saved containers independently. Notes cannot rescue a missing visible row.
    for (const format of ["memo", "deck"] as const) {
      const archive = await renderDealBrief(r, format);
      const decoded = execFileSync("python3", ["-c", `import io,json,sys,zipfile,xml.etree.ElementTree as ET
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
 def read(prefix):
  return " ".join(t.text or "" for n in z.namelist() if n.startswith(prefix) and n.endswith(".xml") for t in ET.fromstring(z.read(n)).iter() if t.tag.endswith("}t"))
 print(json.dumps([read("word/document") or read("ppt/slides/slide"),read("ppt/notesSlides/notesSlide")]))`], { input: archive });
      const [body, notes] = JSON.parse(decoded.toString()) as [string, string];
      const facts = ["Not ready to close", "State licence", "Consent expired", "Funding ends on 7 July", "Obtain a signed extension",
        ...r.blockingConditions.map(c => c.condition), ...r.relevantDealRisks.map(c => c.statement)];
      for (const value of facts) expect(body).toContain(value);
      if (process.env.FINNOR_RENDER_OFFICE === "1") {
        const printed = printedText(archive, format === "memo" ? "docx" : "pptx");
        for (const value of facts) expect(printed, format + " missing " + value).toContain(value);
      }
      for (const ref of [r.dealId, r.execution!.id, evidence, ...r.blockingConditions.map(c => c.id)])
        expect(body + notes).toContain(ref);
    }
  }, process.env.FINNOR_RENDER_OFFICE === "1" ? 100_000 : 20_000);
});

describe("saved check comparisons", () => {
  it("surfaces a moved dependency deadline even outside the blocking list and catches elapsed deadlines", () => {
    const { r } = challenged();
    const before = ClosingEvidenceSchema.parse(r);
    before.blockingDependencies = [];
    Object.assign(before.criticalDependencies![0]!, {
      blockerLabel: "Facility extension", blockedLabel: "Funding", blockerDueAt: "2026-07-01T16:00:00Z",
    });
    const after = structuredClone(before);
    after.asOf = "2026-07-01T17:00:00Z";
    after.execution.id = uuid();
    const elapsed = compareClosingChecks(before, after);
    expect(elapsed).toContain("Facility extension");
    expect(elapsed).toContain("past due");
    after.criticalDependencies![0]!.blockerDueAt = "2026-07-08T16:00:00Z";
    const moved = compareClosingChecks(before, after);
    expect(moved).toContain("2026-07-01T16:00:00Z");
    expect(moved).toContain("2026-07-08T16:00:00Z");
    after.criticalDependencies!.push(after.criticalDependencies![0]!);
    after.coverage!.dependencies = 2;
    expect(compareClosingChecks(before, after)).toContain("Duplicate records");
  });
  it("tracks the downstream due date even if the prerequisite keeps its original date", () => {
    const { r } = challenged();
    Object.assign(r.criticalDependencies[0]!, {
      blockerLabel: "Sign consent", blockedLabel: "Draw funding", blockedDueAt: "2026-07-01T16:00:00Z",
    });
    const before = ClosingEvidenceSchema.parse(r);
    r.asOf = "2026-07-01T17:00:00Z";
    r.execution!.id = uuid();
    const elapsed = compareClosingChecks(before, ClosingEvidenceSchema.parse(r));
    expect(elapsed).toContain("Draw funding");
    expect(elapsed).toContain("past due");
    r.criticalDependencies[0]!.blockedDueAt = "2026-07-03T12:00:00Z";
    expect(compareClosingChecks(before, ClosingEvidenceSchema.parse(r))).toContain("2026-07-01T16:00:00Z → 2026-07-03T12:00:00Z");
  });
  it("reports changed deal-close evidence even if the verdict and number of unresolved questions stay fixed", () => {
    const before = ClosingEvidenceSchema.parse(challenged().r);
    const decision = before.decisionReadiness![0]!;
    decision.ready = false;
    decision.unresolvedPropositionIds = ["private-A", "private-B"];
    const after = structuredClone(before);
    after.asOf = "2026-07-01T17:00:00Z";
    after.execution.id = uuid();
    after.decisionReadiness![0]!.unresolvedPropositionIds.reverse();
    expect(compareClosingChecks(before, after)).toContain("No differences");
    after.decisionReadiness![0]!.unresolvedPropositionIds[0] = "private-C";
    const delta = compareClosingChecks(before, after);
    expect(delta).toContain("Closing decision evidence changed");
    expect(delta).not.toContain("private-");
  });
  it("separates a disappearing blocker from evidence of resolution and catches changes with unchanged totals", () => {
    const { r } = challenged();
    const before = ClosingEvidenceSchema.parse(r);
    const after = structuredClone(before);
    after.asOf = "2026-07-01T16:00:00.000Z";
    after.execution.id = uuid();
    expect(compareClosingChecks(before, after)).toContain("No differences");
    after.targetClosingAt = "2026-07-19T10:00:00.000Z";
    after.relevantDealRisks[7]!.response = "New deadline";
    after.blockingConditions[1] = { id: uuid(), condition: "Lender C signed consent", state: "open" };
    const changes = compareClosingChecks(before, after);
    expect(changes).toContain("Target close");
    expect(changes).toContain("Lender C signed consent");
    expect(changes).toContain("No longer listed");
    expect(changes).toContain("does not prove resolution");
    expect(changes).toContain("Supporting details changed");
    expect(compareClosingChecks(after, before)).toBeNull();
    expect(compareClosingChecks(before, { ...after, dealId: uuid() })).toBeNull();
    expect(compareClosingChecks(before, { ...after, truncated: true })).toContain("incomplete");
    expect(compareClosingChecks(before, { ...after, execution: before.execution })).toBeNull();
  });
  it("will not step over denied, foreign or mismatched evidence", () => {
    const now = snapshot(), past = snapshot();
    const threadId = uuid();
    past.asOf = "2026-07-01T10:00:00.000Z";
    past.dealId = now.dealId;
    past.decisionReadiness = now.decisionReadiness;
    const message = (r: ClosingReadinessResult, sequence: number) => ({
      id: uuid(), threadId, sequence, role: "assistant" as const, channel: "text" as const,
      originalText: "Previously shown", instructionId: uuid(), createdAt: r.asOf,
      workId: r.execution!.workId, workInputId: r.execution!.workInputId,
      outcomeRefs: [{ kind: "work_query", intent: r.intent, asOf: r.asOf }],
    });
    const loaded = {
      thread: { id: threadId, revision: 2, title: null, summary: null, lastActivityAt: now.asOf, createdAt: past.asOf,
        activeWorkId: now.execution!.workId, activeObjectiveLoopId: null, summaryThroughSequence: 0,
        activeReferences: [], unresolvedReferences: [], outcomeRefs: [] },
      messages: [message(past, 2), message(now, 4)],
    };
    const permitted = new Map([[past.execution!.workInputId!, past], [now.execution!.workInputId!, now]]);
    const evidence = uuid(), other = uuid(), replacement = uuid(), id = uuid();
    const finding = { id, dealId: now.dealId, statement: "Consent", state: "open", evidenceRefs: [evidence, other],
      riskRefs: [], epistemicWarnings: [] };
    past.relevantFindings.push(finding);
    now.relevantFindings.push({ ...finding, evidenceRefs: [other, evidence] });
    past.coverage!.findings = now.coverage!.findings = 1;
    const active = ClosingEvidenceSchema.parse(now);
    expect(previousClosingComparison(loaded, permitted, active)).toContain("No differences");
    now.relevantFindings[0]!.evidenceRefs = [replacement, other];
    const change = previousClosingComparison(loaded, permitted, active);
    expect(change).toContain("Sources changed");
    expect(change).not.toContain("No differences");
    for (const ref of [evidence, other, replacement]) expect(change + JSON.stringify(active)).not.toContain(ref);
    now.relevantFindings[0]!.evidenceRefs = [evidence, other];
    now.verifiedClosing.specDigest = "private-replacement";
    const revised = previousClosingComparison(loaded, permitted, active);
    expect(revised).toContain("Independent closing requirements changed");
    expect(revised).not.toContain("private-replacement");
    expect(previousClosingComparison(loaded, permitted, active)).toContain(past.asOf);
    expect(previousClosingComparison(loaded, new Map([[past.execution!.workInputId!, past]]), active)).toBeNull();
    expect(previousClosingComparison(loaded, new Map(), active)).toBeNull();
    for (const changes of [{ workId: uuid() }, { workInputId: uuid() }, { threadId: uuid() }, { outcomeRefs: [] }]) {
      const earlier = { ...message(past, 3), ...changes };
      expect(previousClosingComparison({ ...loaded, messages: [message(past, 2), earlier, message(now, 4)] }, permitted, active)).toBeNull();
    }
  });
});
