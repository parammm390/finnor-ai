import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { StructuredFields, type FieldSchema } from "./StructuredFields"

function restore(choices: FieldSchema[], field: unknown) {
  const schema: FieldSchema = { type: "object", properties: { field: { anyOf: choices } } }
  return renderToStaticMarkup(<StructuredFields schema={schema} value={{ field }} set={() => {}} />)
}

it("restores explicit null without opening an empty resource reference", () => {
  const markup = restore([{ type: "object", properties: { version: { type: "string" } } }, { type: "null" }], null)
  expect(markup).toContain('selected="">No value')
  expect(markup).not.toContain("field.value.version")
})

it("restores zero and nonzero minor units in the integer field", () => {
  for (const amount of [0, 3200]) {
    const markup = restore([{ type: "integer", minimum: 0 }, { type: "null" }], amount)
    expect(markup).toContain('selected="">integer')
    expect(markup).toContain('type="number"')
    expect(markup).toContain(`value="${amount}"`)
  }
})

it("shows only the saved operand when alternatives have no constant tag", () => {
  const choices = ["reg", "input", "const"].map(key => ({
    type: "object", additionalProperties: false, properties: { [key]: { type: "string" } },
  }))
  const markup = restore(choices, { input: "4" })
  expect(markup).toContain('selected="">input')
  expect(markup).toContain("field.value.input")
  expect(markup).not.toContain("field.value.reg")
  expect(markup).not.toContain("field.value.const")
})

it("keeps character ranges and literal punctuation valid in HTML patterns", () => {
  const schema: FieldSchema = { type: "object", properties: { account: { type: "string", pattern: "^[A-Za-z0-9_:/.-]{1,64}$" } } }
  const markup = renderToStaticMarkup(<StructuredFields schema={schema} value={{}} set={() => {}} />)
  const pattern = markup.match(/pattern="([^"]+)"/)?.[1]
  expect(pattern).toBeDefined()
  const account = new RegExp(pattern!, "v")
  expect(account.test("ledger/US-1")).toBe(true)
  expect(account.test("ledger US")).toBe(false)
})
