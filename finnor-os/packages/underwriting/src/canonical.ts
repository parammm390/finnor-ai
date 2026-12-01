import { createHash } from "node:crypto";
import { fail } from "./errors";

function normalized(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("MODEL_SCHEMA_INVALID", "Canonical model numbers must be safe structural integers; financial values must be decimal strings");
    return value;
  }
  if (typeof value === "object") {
    if (seen.has(value)) fail("MODEL_SCHEMA_INVALID", "Canonical data cannot contain cycles");
    seen.add(value);
    const output = Array.isArray(value) ? value.map((item) => normalized(item, seen))
      : Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .filter(([, item]) => item !== undefined).map(([key, item]) => [key, normalized(item, seen)]));
    seen.delete(value);
    return output;
  }
  fail("MODEL_SCHEMA_INVALID", "Canonical data contains an unsupported primitive", { type: typeof value });
}

export function canonicalSerialize(value: unknown): string {
  return JSON.stringify(normalized(value, new WeakSet()));
}

export function semanticHash(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalSerialize(value)).digest("hex")}`;
}

export function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value as Readonly<T>;
}
