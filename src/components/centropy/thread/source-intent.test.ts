import { describe, expect, it } from "vitest"
import { parseDealTurn } from "../../../../finnor-os/packages/shared-types/src/deal-turn"
import { previewSource } from "./source-intent"

describe("one composer", () => {
  it("recognizes the pasted Atlas question and a compound private deliverable", () => {
    expect(parseDealTurn("You\n08:35\nWhat is the closing readiness for Atlas Software acquisition?"))
      .toEqual({ intent: "closing_readiness", reference: "Atlas Software acquisition", formats: [] })
    expect(parseDealTurn("bbuild a memo and a ppt for me!! on the this deal", "closing"))
      .toEqual({ intent: "closing_readiness", formats: ["memo", "deck"] })
    expect(parseDealTurn("Prepare a closing memo and a PowerPoint for Atlas Software acquisition"))
      .toMatchObject({ reference: "Atlas Software acquisition", formats: ["memo", "deck"] })
    expect(parseDealTurn("Is Atlas Software acquisition ready to close?")?.reference).toBe("Atlas Software acquisition")
    expect(parseDealTurn("Show me the open diligence requests for this deal.")).toEqual({ intent: "open_requests", formats: [] })
  })
  it("keeps a readiness question and its private documents on one exact deal", () => {
    expect(parseDealTurn("What's blocking the close for O’Connor & Finch? Draft a Word memo and a deck."))
      .toEqual({ intent: "closing_readiness", reference: "O'Connor & Finch", formats: ["memo", "deck"] })
    expect(parseDealTurn("What would it take to close this deal? Please prepare a memo."))
      .toEqual({ intent: "closing_readiness", formats: ["memo"] })
    expect(parseDealTurn("Check closing readiness and prepare a memo and a deck."))
      .toEqual({ intent: "closing_readiness", formats: ["memo", "deck"] })
    for (const text of ["Recheck closing readiness", "What's left before closing?", "What do we still need to close?"])
      expect(parseDealTurn(text), text).toEqual({ intent: "closing_readiness", formats: [] })
  })
  it("keeps external actions and compound goals out of a private read", () => {
    for (const text of ["Create a memo and email it to the partners", "Approve the memo for this deal",
      "Can we close Orion? Draft a deck for Meridian.", "Show the risks and prepare a memo",
      "Is this deal ready to close? Draft a memo and wire the balance.", "Can we close? Draft a memo and create a task.",
      "Check closing readiness and prepare a deck and distribute it", "Can we close Orion? Draft a memo and prepare a bid.",
      "Prepare a memo for Atlas and then publish it", "Monitor closing readiness for Atlas",
      "Run python: print('memo')", "Prepare a memo and update the record", "Rewrite this memo for a CFO"]) {
      expect(parseDealTurn(text), text).toBeNull()
    }
  })
  it("never treats format, audience or an extra decision as a closing check", () => {
    for (const text of ["Prepare an investment committee memo and a PowerPoint for Atlas Software acquisition",
      "Write an IC deck", "Draft a committee memo", "Prepare an investment memo",
      "Draft a memo for Atlas with valuation and leverage", "Can we close? Draft a board deck.",
      "What is blocking this deal and how does it affect valuation?", "Show me the open risks for Atlas by owner",
      "Draft a closing memo for Delta including an investment recommendation"]) {
      expect(parseDealTurn(text, "closing"), text).toBeNull()
    }
    expect(parseDealTurn("Draft a memo")).toBeNull()
    expect(parseDealTurn("Draft a memo", "closing")).toEqual({ intent: "closing_readiness", formats: ["memo"] })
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
