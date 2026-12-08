import { describe, expect, it } from "vitest";
import { NS, OfficePackage, sha256, writeZip, xmlEscape } from "@finnor/ooxml";
import type { DerivationProgram, EvidenceHandle, EvidenceValue, EvidenceWitness, FinancialSemantics, IndependentCheck } from "@finnor/shared-types";
import { affectedClaims, projectBlockedClaims, projectCurrentClaims } from "../../packages/private-equity/src/evidence-execution/claim-projection";
import { parseDocumentPayload } from "../../packages/private-equity/src/evidence-execution/documents-parser";
import { sourcingIndicationWorkbook } from "../artifact-corpus/sourcing-indication";

const root = { entityType: "external_organization", entityId: "4d9c2cfe-5859-405f-a67f-f41c9741ae29" } as const;
const now = "2026-04-01T00:00:00.000Z";
const semantics: FinancialSemantics = {
  ...root, periodStart: "2025-01-01T00:00:00.000Z", periodEnd: "2025-12-31T00:00:00.000Z",
  frequency: "annual", unit: "currency", currencyCode: "USD", calendar: "OWNER_RECORDED",
  consolidation: "OWNER_SUBJECT_ONLY", instrument: "UNSPECIFIED", scale: "1", sign: "AS_RECORDED",
};
const ids = ["revenue", "adjustment", "other"];
const program: DerivationProgram = {
  schema: "finnor.derivation-ir.v1",
  nodes: [
    ...ids.flatMap(inputId => [
      { id: inputId + "Rows", inputId, op: "source" as const },
      { id: inputId + "Value", input: inputId + "Rows", op: "unique" as const },
    ]),
    { id: "adjustedRevenue", op: "subtract", left: "revenueValue", right: "adjustmentValue", decimalPlaces: 18 },
  ],
  outputs: ["revenueValue", "adjustedRevenue", "otherValue"],
};
function exhibit(): Parameters<typeof projectCurrentClaims>[0] {
  const sourceHandles: EvidenceHandle[] = ids.map(inputId => ({
    id: "handle-" + inputId, inputId, tenantId: "tenant", principalId: "reviewer", root, schema: "finnor.evidence-handle.v1",
    source: { ...semantics, kind: "artifact", subject: root, documentId: "doc-" + inputId, documentVersionId: "rev-7", metricKey: inputId, layout: { format: "xlsx", headerRow: 1 } },
    digest: "source-" + inputId, rightsRevision: 7, validAt: now, knowledgeAt: now, expiresAt: "2026-04-01T00:15:00.000Z",
    dependencies: [{ key: "document:doc-" + inputId, revision: 7, nodeIds: [], digest: null }],
    coverage: { status: "COMPLETE", rowCount: 1, reasons: [] }, acquisitionInvocations: [],
  }));
  const witnesses: EvidenceWitness[] = ids.map((id, i) => ({
    id, sourceKind: "xlsx", owner: "artifact", recordId: "doc-" + id, version: "rev-7",
    contentDigest: "bytes-" + id, field: "value", rawValue: ["105.50", "10", "2"][i]!,
    anchor: { sheet: "Exhibit", cell: "B" + (i + 2) }, semantics, modulePath: ["P4:node:" + id + "Rows"], uncertainty: [],
  }));
  const value = (v: string, witnessIds: string[]): EvidenceValue => ({ kind: "scalar", value: v, semantics, truthClass: "DERIVED_VALUE", witnessIds, qualification: [] });
  const check = (id: string): IndependentCheck => ({ id, method: "POSTGRES_NUMERIC", status: "PASS", expected: null, actual: null, predicate: "exact", witnessIds: [] });
  return {
    id: "derivation-1", code: { version: "p4-native-v1", digest: "checker-build-1", schemaDigest: "schema-1" }, status: "TESTED",
    knowledgeAt: now, queryProgram: program, sourceHandles, witnesses,
    coverage: { status: "COMPLETE_SELECTED_UNIVERSE", globalAbsenceClaimsPermitted: false, reasons: [] },
    contradictions: [], failure: null, result: { digest: "result-1", outputs: {
      revenueValue: value("105.5", ["revenue"]), adjustedRevenue: value("95.5", ["revenue", "adjustment"]), otherValue: value("2", ["other"]),
    }},
    invalidationKeys: sourceHandles.flatMap(h => h.dependencies.map(dep => ({ ...dep, nodeIds: [h.inputId + "Rows"] }))),
    independentChecks: [
      ...ids.flatMap(id => [
        { ...check("raw-fields:" + id), witnessIds: [id] },
        check("coverage:" + id),
        check("source-table:" + id + "Rows"),
      ]),
      ...["revenueValue", "adjustmentValue", "otherValue", "adjustedRevenue"].flatMap(id => ["numeric:" + id, "output-semantics:" + id].map(check)),
    ],
  };
}

describe("P4 revenue exhibit claim projection", () => {
  it("pins the exact scoped inputs, exhibit positions, transformations, and receipt for only the selected claim", () => {
    const [claim] = projectCurrentClaims(exhibit(), ["adjustedRevenue"]);
    expect(claim).toMatchObject({
      presence: "PRESENT", freshness: "CURRENT", checkOutcome: "PASSED", sufficiency: "SUFFICIENT_FOR_CALCULATION",
      output: { value: "95.5" }, checkerReceipt: { derivationId: "derivation-1", codeDigest: "checker-build-1", resultDigest: "result-1" },
    });
    expect(claim!.inputs.map(i => [i.inputId, i.witnesses[0]!.anchor.cell, i.witnesses[0]!.version, i.witnesses[0]!.rawValue])).toEqual([
      ["revenue", "B2", "rev-7", "105.50"], ["adjustment", "B3", "rev-7", "10"],
    ]);
    expect(claim!.transformations.at(-1)).toMatchObject({ op: "subtract", left: "revenueValue", right: "adjustmentValue" });
    expect(claim!.checkerReceipt!.checks.map(c => c.id)).toContain("coverage:revenue");
    expect(claim!.checkerReceipt!.checks.map(c => c.id)).not.toContain("numeric:otherValue");
  });

  it("does not turn source presence into a passing check or clear a planted checker mismatch", () => {
    const d = exhibit();
    d.independentChecks.find(c => c.id === "numeric:adjustedRevenue")!.status = "FAIL";
    expect(projectCurrentClaims(d, ["adjustedRevenue"])[0]).toMatchObject({
      presence: "PRESENT", checkOutcome: "FAILED", sufficiency: "BLOCKED", output: null, reason: "INDEPENDENT_CHECK_FAILED",
    });
    d.independentChecks = [];
    expect(projectCurrentClaims(d, ["adjustedRevenue"])[0]).toMatchObject({
      presence: "PRESENT", checkOutcome: "NOT_CHECKED", sufficiency: "BLOCKED", output: null,
    });
  });

  it("attributes an inherited witness only to the current input whose checker receipt records it", () => {
    const upstream = exhibit();
    const reusedNodeId = "adjustmentRows";
    upstream.queryProgram = { ...program, nodes: [{ op: "source", id: reusedNodeId, inputId: "revenue" }], outputs: [reusedNodeId] };
    upstream.witnesses = [{ ...upstream.witnesses[0]!, modulePath: ["P4:node:" + reusedNodeId] }];
    const d = exhibit();
    d.sourceHandles[0]!.source = { kind: "derivation", derivationId: "upstream", output: "revenue" };
    expect(upstream.queryProgram.nodes[0]).toMatchObject({ id: reusedNodeId, inputId: "revenue" });
    expect(d.queryProgram.nodes.find(n => n.id === reusedNodeId)).toMatchObject({ inputId: "adjustment" });
    d.witnesses[0] = { ...upstream.witnesses[0]!, modulePath: [...upstream.witnesses[0]!.modulePath, "P4:derivation:upstream", "P4:node:revenueRows"] };
    const [claim] = projectCurrentClaims(d, ["adjustedRevenue"]);
    expect(claim!.inputs.map(input => [input.inputId, input.witnesses.map(w => w.id)])).toEqual([
      ["revenue", ["revenue"]], ["adjustment", ["adjustment"]],
    ]);
    expect(claim!.sufficiency).toBe("SUFFICIENT_FOR_CALCULATION");
  });

  it("blocks planted contradictory and missing sources even if all retained check receipts say PASS", () => {
    const d = exhibit();
    d.contradictions = [{ values: ["105.5", "110"], witnessIds: ["revenue"] }];
    expect(projectCurrentClaims(d, ["adjustedRevenue"])[0]).toMatchObject({ reason: "CONTRADICTORY_SOURCE_VALUES", sufficiency: "BLOCKED", output: null });
    d.contradictions = [];
    d.sourceHandles[0]!.coverage.rowCount = 0;
    expect(projectCurrentClaims(d, ["adjustedRevenue"])[0]).toMatchObject({ presence: "MISSING", reason: "MISSING_SOURCE", sufficiency: "BLOCKED", output: null });
  });

  it("identifies transitive dependents and distinguishes historical success from current availability", () => {
    const d = exhibit();
    const affected = affectedClaims(program, program.outputs, d.invalidationKeys, ["document:doc-revenue"]);
    expect(affected).toEqual(["revenueValue", "adjustedRevenue"]);
    const claims = projectBlockedClaims(program.outputs, "SOURCE_RIGHTS_MEMBERSHIP_OR_WORK_CHANGED", { prior: d, freshness: "STALE", affected });
    expect(claims.map(c => c.recheckRequired)).toEqual([true, true, false]);
    for (const claim of claims) expect(claim).toMatchObject({
      verifiedThen: true, freshness: "STALE", checkOutcome: "NOT_AVAILABLE", sufficiency: "BLOCKED",
      output: null, checkerReceipt: null, inputs: [], transformations: [], pinnedAt: null,
    });
  });

  it.each([
    { rowKind: "unrelated", presence: "MISSING", reason: "MISSING_SOURCE" },
    { rowKind: "cached formula", presence: "UNKNOWN", reason: "INCOMPLETE_SOURCE_COVERAGE" },
    { rowKind: "uncached formula", presence: "UNKNOWN", reason: "INCOMPLETE_SOURCE_COVERAGE" },
    { rowKind: "matching period", presence: "PRESENT", reason: null },
    { rowKind: "different period", presence: "MISSING", reason: "MISSING_SOURCE" },
    { rowKind: "matching sub-millisecond period", presence: "PRESENT", reason: null },
    { rowKind: "different sub-millisecond period", presence: "MISSING", reason: "MISSING_SOURCE" },
  ])("distinguishes an exact match, clean absence, and incomplete coverage ($rowKind)", async ({ rowKind, presence, reason }) => {
    const headers = ["entityId", "metricKey", "value", "periodStart", "periodEnd", "currencyCode", "frequency", "unit", "calendar", "consolidation", "instrument", "scale", "sign"];
    const columns = { entityId: "A", metricKey: "B", value: "C", periodStart: "D", periodEnd: "E", currencyCode: "F", frequency: "G", unit: "H", calendar: "I", consolidation: "J", instrument: "K", scale: "L", sign: "M" };
    const exactFraction = rowKind === "matching sub-millisecond period";
    const values = [root.entityId, rowKind === "unrelated" ? "unrelated_metric" : "revenue", "105.50", "2025-01-01", exactFraction ? "2025-12-31T01:00:00.000100+01:00" : "2025-12-31", "USD", "annual", "currency", "OWNER_RECORDED", "OWNER_SUBJECT_ONLY", "UNSPECIFIED", "1", "AS_RECORDED"];
    const row = (cells: string[], n: number) => `<row r="${n}">${cells.map((value, i) => {
      const address = String.fromCharCode(65 + i) + n;
      return rowKind === "cached formula" && address === "C2" ? '<c r="C2"><f>100+5.5</f><v>105.5</v></c>' : `<c r="${address}" t="inlineStr"><is><t>${xmlEscape(value)}</t></is></c>`;
    }).join("")}</row>`;
    const base = new OfficePackage(sourcingIndicationWorkbook([]));
    const parts = new Map(Array.from(base.parts, ([name, part]) => [name, part.bytes]));
    const dataRow = rowKind === "uncached formula" ? '<row r="2"><c r="C2"><f>100+5.5</f></c></row>' : row(values, 2);
    parts.set("xl/worksheets/sheet1.xml", Buffer.from(`<worksheet xmlns="${NS.sheet}"><sheetData>${row(headers, 1)}${dataRow}</sheetData></worksheet>`));
    const bytes = writeZip(parts);
    const d = exhibit();
    const handle = d.sourceHandles[0]!;
    const source = {
      kind: "artifact" as const, subject: root, metricKey: "revenue",
      documentId: root.entityId, documentVersionId: root.entityId,
      layout: { format: "xlsx" as const, sheet: "Sourcing Indication TEST v1", headerRow: 1, columns },
      periodStart: "2025-01-01T01:00:00+01:00",
      periodEnd: rowKind.includes("sub-millisecond") ? "2025-12-31T00:00:00.0001Z" : rowKind === "different period" ? "2025-12-31T00:00:01Z" : "2025-12-31T00:00:00Z",
      unit: semantics.unit, currencyCode: semantics.currencyCode,
      frequency: semantics.frequency, calendar: semantics.calendar, consolidation: semantics.consolidation,
      instrument: semantics.instrument, scale: semantics.scale, sign: semantics.sign,
    };
    const extracted = await parseDocumentPayload({ bytes: bytes.toString("base64"), source, digest: sha256(bytes), version: source.documentVersionId });
    if (presence === "PRESENT") {
      expect(extracted.reasons).toEqual([]);
      expect(extracted.rows).toMatchObject([{ metricKey: "revenue", value: "105.5", semantics: {
        ...semantics, periodEnd: exactFraction ? "2025-12-31T00:00:00.0001Z" : semantics.periodEnd,
      } }]);
      return;
    }
    expect(extracted.rows).toEqual([]);
    expect(extracted.reasons).toContain(presence === "MISSING" ? "EXACT_REGISTERED_DOCUMENT_VALUE_ABSENT" : "XLSX_MATERIAL_FORMULA_CACHE_UNVERIFIED");
    handle.coverage = { status: "PARTIAL", rowCount: extracted.rows.length, reasons: extracted.reasons };
    d.status = "PARTIAL";
    d.result = null;
    d.independentChecks = [];
    d.coverage.status = "PARTIAL";
    expect(projectCurrentClaims(d, ["revenueValue"])[0]).toMatchObject({
      presence, checkOutcome: "NOT_CHECKED", reason,
      sufficiency: "BLOCKED", output: null,
    });
  });

  it("redacts prior witnesses on loss of access and blocks conservatively on incomplete coverage", () => {
    const d = exhibit();
    const [revoked] = projectBlockedClaims(["revenueValue"], "SOURCE_ACCESS_UNAVAILABLE", { prior: d, freshness: "UNAVAILABLE" });
    expect(revoked).toMatchObject({ verifiedThen: true, freshness: "UNAVAILABLE", output: null, inputs: [], checkerReceipt: null, sufficiency: "BLOCKED" });
    expect(affectedClaims(program, program.outputs, d.invalidationKeys, ["unmapped-change"])).toEqual(program.outputs);
    d.invalidationKeys[0]!.nodeIds = [];
    expect(affectedClaims(program, program.outputs, d.invalidationKeys, ["document:doc-revenue"])).toEqual(program.outputs);
    expect(projectCurrentClaims(d, ["revenueValue"])[0]).toMatchObject({ reason: "INCOMPLETE_DEPENDENCY_COVERAGE", output: null, sufficiency: "BLOCKED" });
    d.coverage.status = "PARTIAL";
    expect(projectCurrentClaims(d, ["otherValue"])[0]).toMatchObject({ reason: "INCOMPLETE_SOURCE_COVERAGE", output: null, sufficiency: "BLOCKED" });
  });
});
