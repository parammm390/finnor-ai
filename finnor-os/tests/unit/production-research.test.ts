import { expect, it } from "vitest";
import { publicReferenceUrl } from "../../packages/orchestration/src/capabilities/public-browser";
import { closestSource } from "../../packages/orchestration/src/capabilities/source-relevance";
import { standaloneWebResearch, verifiedWebReceipt } from "../../packages/orchestration/src/research-completion";
import { defaultObjectiveSuccessCondition, parseObjectiveSuccessCondition } from "../../packages/orchestration/src/objective-success";

const question = "Search the web for why IANA reserves example.com and example.org. Read the official IANA page, give the answer in one sentence and cite the source URL.";
it("selects a source-backed completion check only for public reads", () => {
  expect(parseObjectiveSuccessCondition(defaultObjectiveSuccessCondition(question)).criteria.map(c => c.kind))
    .toEqual(["no_open_execution", "all_objective_effects_verified", "verified_public_search"]);
  for (const suffix of [" Email the answer to finance.", " Prepare a memo.", " Update the CRM.", " Monitor this daily.", " Schedule a call."])
    expect(standaloneWebResearch(question + suffix)).toBe(false);
});

it("rejects incomplete citations, failed results and unsafe links", () => {
  const citation = { provider: "parallel", url: "https://example.org/", title: "A", evidenceKind: "WEB", citationId: "a" };
  const output = { spokenSummary: "Answer", verification: { status: "partial", verified: 1 }, citations: [citation] };
  expect(verifiedWebReceipt({ status: "success", output })).toBe(true);
  expect(verifiedWebReceipt({ status: "failed", output })).toBe(false);
  // A matching count alone does not establish two independent sources.
  for (const second of [citation, { ...citation, url: "https://example.org/other" },
    { ...citation, citationId: "b", url: "https://EXAMPLE.org:443/#other" }]) {
    expect(verifiedWebReceipt({ status: "success", output: { ...output, verification: { status: "verified", verified: 2 },
      citations: [citation, second] } })).toBe(false);
  }
  for (const citations of [[], [citation, citation], [{ ...citation, url: "http://127.0.0.1/" }], [{ ...citation, url: "javascript:bad()" }], [{ ...citation, url: "https://secret@example.org/" }]])
    expect(verifiedWebReceipt({ status: "success", output: { ...output, citations } })).toBe(false);
});

it("limits Steel to approved HTTPS documents without tokens, alternate ports or credentials", () => {
  expect(publicReferenceUrl("https://www.iana.org/help/example-domains").hostname).toBe("www.iana.org");
  for (const url of ["http://example.com/", "https://example.com:8000/", "https://example.com.evil.invalid/",
    "https://user@example.com/", "https://example.com/login", "https://example.com/?token=a", "https://127.0.0.1/"])
    expect(() => publicReferenceUrl(url)).toThrow("PUBLIC_BROWSER_URL_DENIED");
});

it("compares vectors by angle and refuses zero or malformed vectors", () => {
  const unit = (a: number, b: number) => [a, b, ...Array<number>(1022).fill(0)];
  expect(closestSource([unit(1, 0), unit(4, 7), unit(1, 0)])).toBe(1);
  expect(() => closestSource([unit(1, 0), unit(0, 0)])).toThrow();
  expect(() => closestSource([unit(1, 0), [1]])).toThrow();
});
