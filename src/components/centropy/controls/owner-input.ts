import type { FieldSchema } from "./StructuredFields"

// Review guards for the shapes supplied by the owner. Authority, currentness,
// signatures and domain invariants remain with the issuing service.
export function inputProblem(schema: FieldSchema, value: unknown, path = "Record"): string | null {
  if (value === undefined) return path + " is required."
  if (schema.const !== undefined && value !== schema.const || schema.enum && !schema.enum.includes(value))
    return path + " needs one of the recorded choices."
  const variants = schema.oneOf ?? schema.anyOf
  if (variants && !variants.some(item => inputProblem(item, value, path) === null))
    return path + " does not match the required format."
  if (schema.type === "object" || schema.properties) {
    if (value === null || Array.isArray(value) || typeof value !== "object") return path + " needs a record."
    const record = value as Record<string, unknown>
    for (const key of schema.required ?? []) if (!Object.hasOwn(record, key)) return path + " · " + key + " is required."
    for (const [key, field] of Object.entries(record)) {
      const child = Object.hasOwn(schema.properties ?? {}, key) ? schema.properties?.[key] : schema.additionalProperties
      if (child === false) return path + " has an unexpected field · " + key
      if (child && typeof child === "object") {
        const problem = inputProblem(child, field, path + " · " + key)
        if (problem) return problem
      }
    }
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return path + " needs a list."
    if (schema.minItems && value.length < schema.minItems) return path + " requires at least " + schema.minItems + " entries."
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return path + " exceeds the maximum number of entries."
    if (schema.items) for (const [index, item] of value.entries()) {
      const problem = inputProblem(schema.items, item, path + " · " + (index + 1))
      if (problem) return problem
    }
  }
  if (schema.type === "boolean" && typeof value !== "boolean" || schema.type === "null" && value !== null)
    return path + " has the wrong type."
  if (schema.type === "integer" || schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value) || schema.type === "integer" && !Number.isSafeInteger(value) ||
        schema.minimum !== undefined && value < schema.minimum || schema.maximum !== undefined && value > schema.maximum ||
        schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) return path + " needs a number within the allowed range."
  }
  if (schema.type === "string") {
    if (typeof value !== "string" || schema.minLength !== undefined && value.length < schema.minLength ||
        schema.maxLength !== undefined && value.length > schema.maxLength ||
        schema.format === "date-time" && !Number.isFinite(Date.parse(value)) ||
        schema.pattern && !new RegExp(schema.pattern).test(value)) return path + " does not match the required format."
  }
  return null
}
