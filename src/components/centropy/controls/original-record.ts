import type { FieldSchema } from "./StructuredFields"

export async function readOriginal(file: File, schema: FieldSchema, fixed: Record<string, unknown>, limit = 2 * 1024 * 1024) {
  if (!file.size || file.size > limit) throw new Error("Choose a nonempty record within the size limit of " + limit.toLocaleString() + " bytes.")
  let input: unknown
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()), (key, value) => {
      if (["__proto__", "constructor", "prototype"].includes(key) ||
          typeof value === "number" && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))) throw new Error()
      return value
    })
  } catch { throw new Error("Use an unmodified UTF-8 JSON record with supported fields and exact numbers.") }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected one record.")
  const record = input as Record<string, unknown>
  if ((schema.required ?? []).some(key => !Object.hasOwn(record, key)) ||
      Object.keys(record).some(key => !Object.hasOwn(schema.properties ?? {}, key))) {
    throw new Error("This file does not match the selected operation. Check the required fields · " + schema.required?.join(", "))
  }
  for (const [key, value] of Object.entries(fixed)) {
    const actual = record[key]
    if (typeof value === "object" && value !== null) {
      if (typeof actual === "object" && actual !== null && Object.entries(value).every(([k, v]) =>
          Object.hasOwn(actual, k) && (actual as Record<string, unknown>)[k] === v)) continue
    } else if (actual === value) continue
    throw new Error("The supplied record belongs to a different scope.")
  }
  return record
}
