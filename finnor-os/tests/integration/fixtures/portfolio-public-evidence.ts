import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const archive = "https://www.sec.gov/Archives/edgar/data/1498710";
const directory = join(__dirname, "../../artifact-corpus/sec/spirit-2024");
const sources = [
  { form: "8-K", path: "000149871024000142/save-20240326.htm", retrievedAt: "2026-11-30T09:36:29Z",
    sha256: "4f043759012b0c894dc79fa888deb8acc0879b5d762e73fa74f54854e6509807" },
  { form: "8-K Exhibit 99.1", path: "000149871024000151/investorupdate240415.htm", retrievedAt: "2026-11-30T09:36:29Z",
    sha256: "ac215d93cc84e95a5a4ecc93276bc2984abf6b9b53adc13f26f400212e396164" },
  { form: "10-Q", path: "000149871024000162/save-20240331.htm", retrievedAt: "2026-11-30T09:36:30Z",
    sha256: "2d12c50c0f313e723fac0b962e18478ee784c9a4e2bbc8a369325b62612fd759" },
  { form: "10-K", path: "000149871025000008/save-20241231.htm", retrievedAt: "2026-11-30T09:36:30Z",
    sha256: "72164c5b26093bb456020ebef342897ebb968a8c29975019e56975d74b008a0f" },
] as const;

const facts = [
  { source: 2, anchor: "f-332", context: "c-68", metric: "credits_agreed", value: "30.6" },
  { source: 2, anchor: "f-333", duplicate: "f-334", context: "c-68", metric: "credits_recognized", value: "17.8" },
  { source: 2, anchor: "f-335", context: "c-69", metric: "expense_offset", value: "1.6" },
  { source: 2, anchor: "f-336", context: "c-68", metric: "asset_basis_reduction", value: "16.2" },
  { source: 3, anchor: "f-550", context: "c-89", metric: "credits_recognized", value: "150.6" },
  { source: 3, anchor: "f-551", context: "c-89", metric: "asset_basis_reduction", value: "122.2" },
  { source: 3, anchor: "f-552", context: "c-89", metric: "expense_offset", value: "28.4" },
  { source: 3, anchor: "f-553", context: "c-89", metric: "lower_depreciation", value: "11.4" },
] as const;

export async function readPortfolioPublicEvidence(read = (file: string) => readFile(join(directory, file))) {
  const pinned = sources.map(({ path, ...source }) => ({ ...source, url: `${archive}/${path}`, file: `${path.split("/").at(-1)}.gz` }));
  const documents = await Promise.all(pinned.map(async ({ file, sha256 }) => {
    let bytes: Buffer;
    try { bytes = gunzipSync(await read(file)); }
    catch { return { status: "original_filing_unavailable", file } as const; }
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) return { status: "original_filing_digest_mismatch", file } as const;
    return { status: "pinned", html: bytes.toString("utf8") } as const;
  }));
  const gaps = [
    "owner_canonical_contract_not_established",
    "synthetic_rebate_applicability_not_established",
    "settlement_timing_not_established",
    "disruption_net_economics_not_established",
    "controller_recognized_net_profit_not_established",
    "causal_counterfactual_not_established",
    "finnor_attribution_not_established",
  ] as const;
  const inputs = { inputClass: "public_source_cited", ownerCanonical: false, issuerCik: "0001498710",
    sources: pinned, gaps } as const;
  const failures = documents.flatMap(doc => doc.status === "pinned" ? [] : [doc]);
  if (failures.length) return { ...inputs, status: "evidence_hold", failures } as const;
  const html = documents.map(doc => doc.status === "pinned" ? doc.html : "");
  const guidance = [
    { source: 0, quote: "expected to be between $150 million and $200 million", kind: "estimated_liquidity_impact" },
    { source: 1, quote: "recognize approximately $38 million of credits for AOG aircraft", kind: "previous_q1_expense_estimate" },
    { source: 1, quote: "recognize approximately $1.6 million of credits related to AOG aircraft", kind: "revised_q1_expense_estimate" },
  ] as const;
  const claims = facts.map(fact => {
    const { source, anchor, context, value, metric } = fact;
    const periodEnd = source === 2 ? "2024-03-31" : "2024-12-31";
    const filing = html[source]!;
    const contextBody = filing.match(new RegExp(`<xbrli:context id="${context}">(.*?)</xbrli:context>`, "s"))?.[1] ?? "";
    const tag = (id: string) => filing.match(new RegExp(`<ix:nonFraction ([^>]+) id="${id}">([0-9.]+)</ix:nonFraction>`));
    const primary = tag(anchor);
    const duplicate = "duplicate" in fact ? tag(fact.duplicate) : primary;
    if (!primary || primary[1] !== duplicate?.[1] || primary[2] !== duplicate?.[2] || primary[2] !== value
        || ![`contextRef="${context}"`, 'unitRef="usd"', 'scale="6"', 'decimals="-5"'].every(part => primary[1]!.includes(part))
        || !filing.includes('<xbrli:unit id="usd"><xbrli:measure>iso4217:USD</xbrli:measure></xbrli:unit>')
        || ![">0001498710</xbrli:identifier>", ">save:PW1100GTFEngineMember</xbrldi:explicitMember>",
          "<xbrli:startDate>2024-01-01</xbrli:startDate>", `<xbrli:endDate>${periodEnd}</xbrli:endDate>`].every(part => contextBody.includes(part))) return null;
    return { url: pinned[source]!.url, anchor, ...("duplicate" in fact ? { duplicateAnchor: fact.duplicate } : {}),
      context, metric, periodEnd, currency: "USD", millions: value };
  });
  if (claims.some(claim => !claim) || guidance.some(({ source, quote }) => !html[source]!.includes(quote))) {
    return { ...inputs, status: "evidence_hold", failures: [{ status: "original_filing_citation_unverified" }] } as const;
  }
  return { ...inputs, status: "cited_disclosures", claims,
    guidance: guidance.map(({ source, ...claim }) => ({ ...claim, url: pinned[source]!.url })) } as const;
}
