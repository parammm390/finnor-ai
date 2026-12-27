import { closingReview, closingRiskIds, orderedClosingRisks } from "@finnor/shared-types/src/closing-review";
import type { ClosingReadinessResult } from "@finnor/shared-types/src/operational-queries";
import type { DealFormat } from "@finnor/shared-types/src/deal-turn";

type Row = { label: string; text: string; refs: string[] };
type Section = { title: string; rows: Row[] };
const ink = "142C32", spruce = "136758", slate = "465D64", mint = "B6E5CD", paper = "F7F8F3";
const plain = (x: unknown) => typeof x === "string" ? x.replace(/[\p{Cc}]+/gu, " ").replace(/\s+/g, " ").trim() : "";
const label = (x: unknown) => plain(x).replaceAll("_", " ");
const concise = (x: string, max: number) => x.length <= max ? x : x.slice(0, max - 1).trimEnd() + "…";
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
const row = (label: string, text: string, ...refs: unknown[]): Row => ({
  label, text: plain(text), refs: [...new Set(refs.map(plain).filter(Boolean))],
});

/** Both renderers use a single, pinned query. Never supplement a historical
 * answer with today's graph or invent valuation, committee approval or owners. */
export function buildDealBrief(r: ClosingReadinessResult) {
  const { limited, verdict, next, verification } = closingReview(r);
  const blockers = closingRiskIds(r);
  const risks = orderedClosingRisks(r.relevantDealRisks, blockers);
  const sections: Section[] = [];
  const section = (title: string, rows: Row[]) => { if (rows.length) sections.push({ title, rows }); };
  const requirement = (value: unknown) => "Unmet requirement — “" + (plain(value) || "Description unavailable") + "”";
  const required = [
    ...r.failedConditions.map(c => row("Failed condition", [requirement(c.condition), plain(c.reason)].filter(Boolean).join(" · "), c.id)),
    ...r.blockingConditions.filter(c => !r.failedConditions.some(f => f.id === c.id))
      .map(c => row(label(c.state) || "Condition outstanding", requirement(c.condition), c.id)),
    ...r.unverifiedClosingItems.map(c => row("Verification due", requirement(c.item), c.id)),
    ...r.invalidWaivers.map(c => row("Invalid waiver", (plain(c.condition) || "Condition unavailable") + ". Obtain valid waiver approval or satisfy the condition.", c.id)),
    ...r.integrityErrors.map(c => row("Record needs review", c)),
  ];
  const exposures = risks.map((risk, index) => {
    const findings = r.relevantFindings.filter(f => risk.findingRefs.includes(f.id));
    const blocked = r.criticalDependencies.filter(d => !d.resolved && d.blocker.entityType === "pe_deal_risk" && d.blocker.entityId === risk.id);
    const severity = label(risk.severity) || "Risk";
    return row((index + 1) + ". " + (blockers.has(risk.id) ? "Closing blocker · " + severity : severity),
      [plain(risk.statement), ...findings.map(f => plain(f.statement))].filter(Boolean).join(" · "),
      risk.id, ...risk.findingRefs, ...risk.evidenceRefs, ...findings.flatMap(f => f.evidenceRefs),
      ...blocked.map(d => d.dependencyId));
  });
  // Collapse only adjacent identical actions with the same owner and
  // blocking status. The visible range and notes preserve every risk.
  const actions: Row[] = [];
  for (let i = 0; i < risks.length;) {
    const risk = risks[i]!;
    const response = plain(risk.response);
    const start = i++;
    if (!response) continue;
    const blocker = blockers.has(risk.id);
    while (i < risks.length && risks[i]!.ownerPartyId === risk.ownerPartyId &&
        blockers.has(risks[i]!.id) === blocker && plain(risks[i]!.response) === response) i++;
    const scope = i === start + 1 ? "Risk " + i : "Risks " + (start + 1) + "–" + i;
    actions.push(row(blocker ? "Response to blocker" : "Recorded response", scope + " · " + response,
      ...risks.slice(start, i).map(r => r.id), risk.ownerPartyId));
  }
  const gaps = r.epistemicWarnings.map(w => {
    const key = w.propositionId.split(":")[4];
    const index = required.findIndex(item => key && item.refs.includes(key));
    const topic = w.predicate === "closing_condition.evidence_sufficient" ? "Evidence supporting the condition"
      : w.predicate === "closing_condition.waiver_valid" ? "Validity of a waiver"
      : label(w.predicate.replaceAll(".", " "));
    const reason = plain(w.reason);
    const body = w.status === "UNKNOWN" && /^no evidence[.]?$/i.test(reason)
      ? w.predicate === "closing_condition.evidence_sufficient" ? "The record lacks evidence that the closing condition has been met."
        : w.predicate === "closing_condition.waiver_valid" ? "No evidence confirms a valid waiver. If a waiver applies, obtain the signed approval."
        : "No evidence was recorded for this check — " + topic + "."
      : topic + (reason ? " — " + reason : "");
    return row(index >= 0 ? "Requirement " + (index + 1) + " · " + label(w.status) : label(w.status),
      body, w.propositionId, ...w.evidenceRefs);
  });
  const scope = limited ? "This snapshot has incomplete coverage. Counts and listed items may differ. Check the full record."
    : "This review covers required closing controls. Optional conditions, pricing and investment approval are outside its scope.";
  section("Outstanding requirements", required.map((item, n) => ({ ...item, label: (n + 1) + ". " + item.label })));
  section("Downside exposure", exposures);
  section("Open findings", r.relevantFindings.filter(f => !r.relevantDealRisks.some(risk => risk.findingRefs.includes(f.id)))
    .map(f => row(label(f.severity) || "Finding", plain(f.statement), f.id, ...f.evidenceRefs)));
  const names = new Map([...r.relevantDealRisks, ...r.relevantFindings].map(item => [item.id, plain(item.statement)]));
  const describe = (ref: {entityId: string; entityType: string}) => {
    const index = required.findIndex(item => item.refs.includes(ref.entityId));
    return index >= 0 ? "requirement " + (index + 1) : names.get(ref.entityId) || label(ref.entityType.replace(/^pe_/, ""));
  };
  const dependencies = r.criticalDependencies.filter(d => !d.resolved);
  section("Dependencies", [...dependencies.map(d => {
    const target = describe(d.blocked);
    const blocker = describe(d.blocker);
    const critical = r.blockingDependencies.some(b => b.dependencyId === d.dependencyId);
    return row(critical ? "Closing blocker" : "Open dependency",
      (target.startsWith("requirement ") ? "Resolve the following issue before clearing " + target + ". " + blocker
        : "Open issue — " + blocker + " Affected record — " + target)
      + (d.blockerDueAt ? " · Due " + day(d.blockerDueAt) : ""),
      d.dependencyId, d.blocker.entityId, d.blocked.entityId, ...d.ownerRefs.map(o => o.partyId));
  }), ...r.blockingDependencies.filter(b => !dependencies.some(d => d.dependencyId === b.dependencyId))
    .map(b => row("Closing blocker", "Review this dependency in the full record. Its supporting detail is unavailable.", b.dependencyId))]);
  section("Evidence gaps", gaps);
  const pastDue = Boolean(r.verifiedClosing?.status !== "CLOSED" && r.targetClosingAt && Date.parse(r.targetClosingAt) < Date.parse(r.asOf));
  section("Next steps", [
    ...actions,
    ...(pastDue ? [row("Schedule", "Confirm a revised closing date with the deal lead. The target date has passed.")] : []),
    row("Review", next),
  ]);
  const notes = [scope, verification.endsWith(".") ? verification : verification + ".", "This private draft confers no authority to close or commit capital."];
  const references = [...new Set(sections.flatMap(section => section.rows.flatMap(item => item.refs)))];
  const origin = (id: string) => required.some(item => item.refs.includes(id)) ? "Requirement"
    : r.relevantDealRisks.some(item => item.id === id) ? "Risk"
    : r.relevantFindings.some(item => item.id === id) ? "Finding"
    : r.criticalDependencies.some(item => item.dependencyId === id) ? "Dependency"
    : r.epistemicWarnings.some(item => item.propositionId === id) ? "Evidence check"
    : (risks.some(item => item.ownerPartyId === id) || r.criticalDependencies.some(item => item.ownerRefs.some(owner => owner.partyId === id))) ? "Owner"
    : r.relevantFindings.some(item => item.evidenceRefs.includes(id)) || r.relevantDealRisks.some(item => item.evidenceRefs.includes(id)) ? "Evidence"
    : "Record";
  const metrics = [
    { value: required.length, title: "Outstanding controls" },
    { value: r.coverage?.risks ?? exposures.length, title: "Open or mitigating risks" },
    { value: r.coverage?.warnings ?? gaps.length, title: "Evidence warnings" },
  ];
  return {
    name: plain(r.dealName) || "Deal " + r.dealId.slice(0, 8), verdict, next, sections, metrics, notes, references, origin,
    date: day(r.asOf), target: r.targetClosingAt ? day(r.targetClosingAt) + (pastDue ? " · Past due" : "") : "No date recorded",
    sources: ["Deal  " + r.dealId, "Query  " + r.execution!.id, "Snapshot  " + r.asOf,
      "Revision  " + (r.eligibility?.graphVersion ?? "unavailable")],
  };
}
type Brief = ReturnType<typeof buildDealBrief>;

async function memo(b: Brief) {
  const { Document, Packer, Paragraph, TextRun, HeadingLevel, Footer, PageNumber } = await import("docx");
  const line = (text: string, size = 22, color = ink, bold = false, keep = false) =>
    new Paragraph({ keepNext: keep, spacing: { after: 100, line: 295 },
      children: [new TextRun({ text, size, color, bold, font: "Calibri" })] });
  const heading = (text: string) => new Paragraph({ heading: HeadingLevel.HEADING_2, keepNext: true,
    spacing: { before: 240, after: 100 }, children: [new TextRun({ text, color: spruce, bold: true, size: 28 })] });
  const sourceIndex = new Map(b.references.map((ref, i) => [ref, i + 1]));
  const citation = (item: Row) => item.refs.length ? "     [" + item.refs.map(ref => sourceIndex.get(ref)).join(", ") + "]" : "";
  const doc = new Document({ creator: "Finnor", title: b.name + " · Closing memo",
    sections: [{
      properties: { page: { margin: { left: 1260, right: 1260, top: 1150, bottom: 1150 } } },
      footers: { default: new Footer({ children: [new Paragraph({ children: [
        new TextRun({ text: "FINNOR     /     PRIVATE DRAFT      •      " + b.date + "                                      ", color: slate, size: 17 }),
        new TextRun({ children: [PageNumber.CURRENT], color: slate, size: 17 }),
      ] })] }) },
      children: [
        line("INVESTMENT COMMITTEE     /     CLOSING MEMO                                         DRAFT", 18, spruce, true),
        new Paragraph({ heading: HeadingLevel.TITLE, keepNext: true,
          children: [new TextRun({ text: b.name, size: 44, bold: true, color: "000000", font: "Calibri" })] }),
        line("As of " + b.date + "     •     Target close    " + b.target, 20, slate),
        heading(b.verdict),
        line(b.next, 23, ink, true), line(b.notes[1]!, 20, slate),
        line(b.metrics.map(m => m.title + "   " + m.value).join("      •      "), 19, spruce, true),
        ...b.sections.flatMap(section => [heading(section.title), ...section.rows.flatMap(item => [
          line(item.label.toUpperCase() + citation(item), 18, slate, true, true), line(item.text),
        ])]),
        new Paragraph({ heading: HeadingLevel.HEADING_1, pageBreakBefore: true, keepNext: true,
          children: [new TextRun({ text: "Scope and sources", size: 34, bold: true, color: ink })] }),
        ...b.notes.map(text => line(text)), heading("Closing snapshot"), ...b.sources.map(text => line(text, 20, slate)),
        ...(b.references.length ? [heading("Record references"), ...b.references.map((ref, i) =>
          line("[" + (i + 1) + "]   " + b.origin(ref) + "     " + ref, 19, slate))] : []),
      ],
    }],
  });
  return Packer.toBuffer(doc);
}

async function deck(b: Brief) {
  const { default: PptxGenJS } = await import("pptxgenjs");
  const file = new PptxGenJS();
  file.layout = "LAYOUT_WIDE";
  file.author = "Finnor";
  file.title = b.name + " · Closing review";
  let page = 0;
  function slide(title: string, dark = false) {
    const s = file.addSlide();
    const color = dark ? "FFFFFF" : ink, accent = dark ? mint : spruce;
    s.background = { color: dark ? ink : paper };
    function text(value: string, y: number, h: number, size: number, options: {
      x?: number; w?: number; bold?: boolean; color?: string; align?: "left" | "right";
    } = {}) {
      s.addText(value, { x: .72, y, w: 11.87, h, fontFace: "Calibri", fontSize: size, color,
        margin: 0, valign: "middle", fit: "shrink", breakLine: false, ...options });
    }
    text("FINNOR     /     INVESTMENT COMMITTEE                                          PRIVATE DRAFT", .38, .3, 12, { bold: true, color: accent });
    text(concise(title, 105), .96, 1.02, 33, { bold: true });
    s.addShape(file.ShapeType.line, { x: .72, y: 6.72, w: 11.87, h: 0, line: { width: .8, color: dark ? "527775" : "BBCAC2" } });
    text(concise(b.name, 70) + "    /    " + b.date, 6.86, .3, 12, { color: accent, w: 10.9 });
    text(String(++page).padStart(2,"0"), 6.86, .3, 12, { align: "right", color: accent, bold: true });
    return { s, text };
  }
  const cover = slide(b.name, true);
  cover.text(b.verdict, 2.3, .68, 27, { bold: true, color: mint });
  cover.text("Target close    " + b.target, 3.12, .44, 18);
  b.metrics.forEach((m, i) => {
    cover.text(String(m.value), 4.32, .95, 48, { x: .72 + i * 4.05, w: 3.7, bold: true });
    cover.text(m.title, 5.47, .52, 16, { x: .72 + i * 4.05, w: 3.72, color: mint });
  });
  cover.text(b.notes[1]!, 3.67, .42, 15, { color: mint });
  cover.s.addNotes([b.name, b.next, ...b.notes, ...b.sources].join("\n"));
  for (const section of b.sections) {
    // Paginate every returned row. Keep long statements and all source
    // identifiers together in the notes on the slide that cites them.
    for (let i = 0; i < section.rows.length;) {
      const group = [section.rows[i]!];
      for (const item of section.rows.slice(i + 1, i + 3)) {
        const limit = group.length === 1 ? 220 : 145;
        if (item.text.length > limit || group.some(row => row.text.length > limit)) break;
        group.push(item);
      }
      const { s, text } = slide(section.title + (section.rows.length > group.length
        ? "    /    " + (i + 1) + "–" + (i + group.length) + " of " + section.rows.length : ""));
      i += group.length;
      const height = 4.1 / group.length;
      group.forEach((item, n) => {
        const y = 2.22 + height * n;
        text(item.label.toUpperCase(), y, height - .18, 14, { w: 2.5, bold: true, color: spruce });
        text(concise(item.text, [0, 420, 240, 158][group.length]!), y, height - .18, group.length === 1 && item.text.length < 180 ? 26 : 18, { x: 3.44, w: 9 });
      });
      text("Full text and source IDs in speaker notes", 6.29, .25, 11, { color: slate });
      s.addNotes(group.map(item => [item.label, item.text, ...item.refs].join("\n")).join("\n\n"));
    }
  }
  const last = slide("Scope and sources");
  last.text(b.notes.join(" "), 2.08, 1.4, 20);
  b.sources.forEach((line,i) => last.text(line, 3.9 + i * .53, .45, 16, { color: spruce }));
  last.s.addNotes([...b.sources, ...b.notes].join("\n"));
  return Buffer.from(await file.write({ outputType: "nodebuffer", compression: true }) as ArrayBuffer);
}

export async function renderDealBrief(r: ClosingReadinessResult, format: DealFormat) {
  const b = buildDealBrief(r);
  return format === "memo" ? memo(b) : deck(b);
}
