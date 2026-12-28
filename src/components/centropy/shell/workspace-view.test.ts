import { describe, expect, it } from "vitest"
import { selectionQuery, viewChoice, viewUrl } from "./workspace-view"

describe("workspace navigation", () => {
  const original = "https://example.test/centropy?selectedWorkId=a&reviewActionId=b&icBasisRunId=c&root=%7B%7D&q=x&q=y#decision"
  it("preserves the selected record, repeated keys, hash and draft scope across view changes", () => {
    const next = viewUrl(original, { pane: "canvas", section: "risk:13" })
    expect(next.hash).toBe("#decision")
    expect(next.searchParams.get("section")).toBe("risk:13")
    expect(selectionQuery(next.searchParams)).toBe(new URL(original).searchParams.toString())
    expect(viewUrl(next.href, { pane: null, section: null }).href).toBe(original)
  })
  it("keeps unrecognized keys in scope and rejects unsupported views", () => {
    const params = new URLSearchParams("otherId=12&brainTab=delete&workFilter=active&pane=canvas&pane=thread")
    expect(selectionQuery(params)).toBe("otherId=12")
    expect(viewChoice(params, "brainTab", ["overview", "history"], "overview")).toBe("overview")
    expect(viewChoice(params, "pane", ["canvas", "thread"], "thread")).toBe("thread")
  })
})
