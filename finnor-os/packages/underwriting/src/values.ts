import { decimal } from "./decimal";
import { fail } from "./errors";
import { parseDateOnly } from "./periods";
import type { ModelValue, ScalarValue, ValueShape, ValueType } from "./types";

export function normalizeScalarValue(value: unknown, valueType: ValueType): ScalarValue {
  switch (valueType) {
    case "decimal": {
      const source = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
      if (typeof source !== "string") fail("TYPE_MISMATCH", "Decimal values must be strings or exact legacy integers");
      return decimal(source);
    }
    case "boolean":
      if (typeof value !== "boolean") fail("TYPE_MISMATCH", "Boolean value received a non-boolean");
      return value;
    case "date":
      if (typeof value !== "string") fail("TYPE_MISMATCH", "Date value received a non-string");
      parseDateOnly(value);
      return value;
    case "text":
      if (typeof value !== "string") fail("TYPE_MISMATCH", "Text value received a non-string");
      return value;
    default: {
      const exhaustive: never = valueType;
      return fail("TYPE_MISMATCH", "Unsupported value type", { valueType: exhaustive });
    }
  }
}

export function normalizeModelValue(input: { value: unknown; valueType: ValueType; shape: ValueShape }): ModelValue {
  if (input.shape === "scalar") return normalizeScalarValue(input.value, input.valueType);
  if (input.shape !== "series" || !input.value || typeof input.value !== "object" || Array.isArray(input.value)) {
    fail("TYPE_MISMATCH", "Series value received a scalar or unsupported shape");
  }
  return Object.fromEntries(Object.entries(input.value).map(([period, value]) => [period, normalizeScalarValue(value, input.valueType)]));
}
