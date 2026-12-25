import { describe, expect, it } from "vitest"
import { parseDealTurn } from "../../../../finnor-os/packages/shared-types/src/deal-turn"
import { previewSource } from "./source-intent"

describe("one composer", () => {
  it("recognizes the pasted Atlas question and a compound private deliverable", () => {
    expect(parseDealTurn("You\n08:35\nWhat is the closing readiness for Atlas Software acquisition?"))
      .toEqual({ intent: "closing_readiness", reference: "Atlas Software acquisition", formats: [] })
    expect(parseDealTurn("bbuild a memo and a ppt for me!! on the this deal"))
      .toEqual({ intent: "closing_readiness", formats: ["memo", "deck"] })
    expect(parseDealTurn("Prepare an investment committee memo and a PowerPoint for Atlas Software acquisition"))
      .toMatchObject({ reference: "Atlas Software acquisition", formats: ["memo", "deck"] })
    expect(parseDealTurn("Is Atlas Software acquisition ready to close?")?.reference).toBe("Atlas Software acquisition")
    expect(parseDealTurn("Show me the open diligence requests for this deal.")).toEqual({ intent: "open_requests", formats: [] })
  })
  it("keeps external actions and compound goals out of a private read", () => {
    for (const text of ["Create a memo and email it to the partners", "Approve the memo for this deal",
      "Prepare a memo for Atlas and then publish it", "Monitor closing readiness for Atlas",
      "Run python: print('memo')", "Prepare a memo and update the record", "Rewrite this memo for a CFO"]) {
      expect(parseDealTurn(text), text).toBeNull()
    }
  })
  it("previews only the fields the user specifies", () => {
    expect(previewSource("Read https://www.iana.org/help/example-domains")).toMatchObject({ tool: "browser", input: "https://www.iana.org/help/example-domains" })
    expect(previewSource("Run Python: print(37*12-19)")).toMatchObject({ tool: "python", input: "print(37*12-19)" })
    expect(previewSource("```python\nprint(7)\n```")).toMatchObject({ tool: "python", input: "print(7)" })
    expect(previewSource("According to the PDF, what is ARR?")).toMatchObject({ tool: "pdf", input: "what is ARR?" })
    expect(previewSource("Search the web for central bank rates")?.tool).toBe("search")
    for (const text of ["read http://localhost/", "Read https://example.org/page?private=x", "https://user@example.org",
      "Ask the model what to do", "Search the web using our private workspace", "open https://example.org and email it"]) {
      expect(previewSource(text), text).toBeNull()
    }
  })
})
