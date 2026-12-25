import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluatePublicExclusivity, type PublicExclusivityTerms, type PublicIssuerScope, type PublicSource,
} from "../../packages/private-equity/src/economic-orchestration/sourcing-public-exclusivity";

const dir = join(__dirname, "../artifact-corpus/sec/soundthinking-transom-2026");
const json = <T>(file: string): T => JSON.parse(readFileSync(join(dir, file), "utf8")) as T;
const { sources } = json<{ sources: PublicSource[] }>("sources.json");
const terms = json<PublicExclusivityTerms>("exclusivity-terms.json");
const issuerScope = json<PublicIssuerScope>("issuer-scope.json");
const plan = json<{ ownerCanonical: boolean; cases: { id: string; test: string }[] }>("verification-plan.json");
const allocation = json<{ ownerCanonical: boolean; functions: { owner: string }[] }>("functional-allocation.json");
const read = (source: PublicSource) => readFileSync(join(dir, source.file));
const at = (checkedAt: string, overrides: Partial<Parameters<typeof evaluatePublicExclusivity>[0]> = {}) =>
  evaluatePublicExclusivity({ sources, terms, issuerScope, read, checkedAt, ...overrides });
const evidence: Record<string, unknown> = {};

describe("sourcing on cited public inputs (SEC EDGAR, not owner-canonical)", () => {
  it("P-CUSTODY: pinned bytes and verbatim quotes", () => {
    const result = at("2026-11-30T00:00:00.000Z");
    expect(result.status).toBe("cited_terms");
    if (result.status !== "cited_terms") return;
    expect(result.sources.map(source => source.accession)).toEqual(["0001140361-26-040184", "0001140361-26-040176", "0001140361-26-040176"]);
    expect(plan.ownerCanonical).toBe(false);
    expect(allocation.ownerCanonical).toBe(false);
    for (const { owner } of allocation.functions) expect(() => readFileSync(join(__dirname, "../..", owner))).not.toThrow();
    for (const { test } of plan.cases) expect(() => readFileSync(join(__dirname, "../..", test.split(" ")[0]!))).not.toThrow();
    evidence.custody = { sources: result.sources };
  });

  it("P-TAMPER: altered bytes, quote or canonical claim stay a typed hold", () => {
    const tampered = at("2026-11-30T00:00:00.000Z", { read: source => Buffer.concat([read(source), Buffer.from(" ")]) });
    expect(tampered).toMatchObject({ status: "evidence_hold", kind: "public_citation_unverified" });
    const priced = structuredClone(terms);
    priced.indication.citations[0]!.quote = priced.indication.citations[0]!.quote.replace("$11.00", "$12.00");
    const misquoted = at("2026-11-30T00:00:00.000Z", { terms: priced });
    expect(misquoted).toEqual({ status: "evidence_hold", kind: "public_citation_unverified", failures: [expect.stringMatching(/^quote_not_in_source:\d+:sc14d9$/)] });
    const canonical = at("2026-11-30T00:00:00.000Z", { issuerScope: { ...issuerScope, ownerCanonical: true as false } });
    expect(canonical).toMatchObject({ status: "evidence_hold", failures: ["public_inputs_must_not_claim_owner_canonical"] });
    const uncited = structuredClone(terms);
    uncited.agreements[0]!.endsAtEarliestOf = uncited.agreements[0]!.endsAtEarliestOf.filter(end => end.kind !== "fixed_time");
    expect(at("2026-06-15T19:00:00.000Z", { terms: uncited })).toMatchObject({ status: "evidence_hold", failures: ["agreement_without_outside_date:exclusivity-2026-06-11"] });
    evidence.tamper = { bytes: tampered, quote: misquoted, canonical };
  });

  it("holds detached structured terms even when every quoted sentence is genuine", () => {
    const checkedAt = "2026-09-08T19:00:00Z";
    const hold = { status: "evidence_hold", kind: "public_citation_unverified" };
    for (const mutate of [
      (t: PublicExclusivityTerms) => { t.indication.pricePerShareMinor = "1200"; },
      (t: PublicExclusivityTerms) => { t.indication.binding = true; },
      (t: PublicExclusivityTerms) => {
        // Party A and Transom made different proposals in the same filing.
        t.indication.pricePerShareMinor = "1230";
        t.indication.citations.push({ source: "sc14d9", quote: "for $12.30 per share in cash" });
        const adverse = t.agreements[0]!.endsAtEarliestOf.find(end => end.kind === "adverse_price_proposal")!;
        adverse.referencePricePerShareMinor = "1230";
      },
      (t: PublicExclusivityTerms) => { t.agreements[0]!.effective = "2026-06-01"; },
      (t: PublicExclusivityTerms) => { t.agreements[0]!.endsAtEarliestOf.pop(); },
      (t: PublicExclusivityTerms) => { t.agreements[1]!.source = "excl1"; },
      (t: PublicExclusivityTerms) => { t.agreements = []; },
      (t: PublicExclusivityTerms) => {
        const deadline = t.agreements[1]!.endsAtEarliestOf.find(end => end.kind === "fixed_time")!;
        // A requested extension was expressly refused in the SC 14D9.
        deadline.at = "2026-09-10T23:59:00-07:00";
      },
    ]) {
      const revised = structuredClone(terms);
      mutate(revised);
      expect(at(checkedAt, { terms: revised })).toMatchObject(hold);
    }
    for (const mutate of [
      (s: PublicIssuerScope) => { s.issuer.cik = "0000000001"; },
      (s: PublicIssuerScope) => { s.issuer.name = "Wrong issuer"; },
      (s: PublicIssuerScope) => { s.counterparty.citations = []; },
      (s: PublicIssuerScope) => { s.carveOut.kind = "any_business"; },
    ]) {
      const revised = structuredClone(issuerScope);
      mutate(revised);
      expect(at(checkedAt, { issuerScope: revised })).toMatchObject(hold);
    }
    expect(at(checkedAt, { sources: [...sources, sources[0]!] })).toMatchObject(hold);
    expect(at(checkedAt, { read: () => { throw new Error("unavailable"); } })).toMatchObject(hold);
  });

  it("P-WINDOWS: in force only inside the cited windows", () => {
    const cases = {
      beforeFirst: at("2026-06-10T19:00:00.000Z"),
      firstAsAmended: at("2026-07-15T19:00:00.000Z"),
      between: at("2026-08-01T19:00:00.000Z"),
      second: at("2026-08-30T19:00:00.000Z"),
      now: at("2026-11-30T00:00:00.000Z"),
    };
    expect(cases.beforeFirst).toMatchObject({ inForce: false, agreementId: null });
    expect(cases.firstAsAmended).toMatchObject({
      inForce: true, agreementId: "exclusivity-2026-06-11", endsNoLaterThan: "2026-07-18T06:59:00.000Z",
      earlierEndPossibleOn: ["definitive_agreement_executed", "adverse_price_proposal"],
    });
    expect(cases.between).toMatchObject({ inForce: false, agreementId: null });
    expect(cases.second).toMatchObject({
      inForce: true, agreementId: "exclusivity-2026-08-27", endsNoLaterThan: "2026-09-04T06:59:00.000Z",
      earlierEndPossibleOn: ["definitive_agreement_executed"],
    });
    expect(cases.now).toMatchObject({ inForce: false, agreementId: null, lastCitedEnd: "2026-09-04T06:59:00.000Z", governingLaw: "Delaware" });
    evidence.windows = cases;
  });

  it("P-SCOPE: issuer scope only from cited text", () => {
    const result = at("2026-11-30T00:00:00.000Z");
    expect(result).toMatchObject({
      ownerCanonical: false, executionAuthorityGranted: false,
      issuer: { name: "SoundThinking, Inc.", cik: "0001351636" },
      counterparty: "Transom Capital Group, LLC", carveOut: "sale_only_of_crimetracer_business",
    });
    expect(issuerScope.security).toMatchObject({ cusip: "82536T107" });
    const out = process.env.FINNOR_SOURCING_PUBLIC_EVIDENCE_DIR ?? join(tmpdir(), "finnor-sourcing-public-evidence");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "sourcing-public-evidence.json"), `${JSON.stringify({
      schema: "finnor.sourcing.public-evidence.v1", inputClass: "public_source_cited", ownerCanonical: false,
      rerun: "cd finnor-os && npx vitest run tests/integration/sourcing-public-inputs.test.ts",
      inputs: ["sources.json", "issuer-scope.json", "exclusivity-terms.json", "verification-plan.json", "functional-allocation.json"],
      observed: { ...evidence, scope: result },
    }, null, 2)}\n`);
  });
});
