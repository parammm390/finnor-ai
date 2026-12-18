import { createHash } from "node:crypto";
import { fail } from "./errors";

function encode(value: unknown, seen: WeakSet<object>, reusable?: WeakMap<object, string>): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("MODEL_SCHEMA_INVALID", "Canonical model numbers must be safe structural integers; financial values must be decimal strings");
    return String(value);
  }
  if (typeof value !== "object") fail("MODEL_SCHEMA_INVALID", "Canonical data contains an unsupported primitive", { type: typeof value });
  if (seen.has(value)) fail("MODEL_SCHEMA_INVALID", "Canonical data cannot contain cycles");
  const retained = reusable?.get(value);
  if (retained !== undefined) return retained;
  seen.add(value);
  const members: string[] = [];
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      members.push(index in value ? encode(value[index], seen, reusable) : "null");
    }
    seen.delete(value);
    const canonical = `[${members.join(",")}]`;
    if (reusable && Object.isFrozen(value)) reusable.set(value, canonical);
    return canonical;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  // The original normalizer passed through JSON.stringify, which writes
  // array-index keys in numeric order before the lexically sorted string keys.
  let boundary = 0;
  for (const key of keys) {
    const first = key.charCodeAt(0);
    if (first < 48 || first > 57) break;
    const index = Number(key) >>> 0;
    if (index === 0xffffffff || String(index) !== key) break;
    boundary += 1;
  }
  const ordered = boundary ? keys.slice(0, boundary).concat(keys.slice(boundary).sort()) : keys.sort();
  for (const key of ordered) {
    const child = record[key];
    if (child !== undefined) members.push(`${JSON.stringify(key)}:${encode(child, seen, reusable)}`);
  }
  seen.delete(value);
  const canonical = `{${members.join(",")}}`;
  if (reusable && Object.isFrozen(value)) reusable.set(value, canonical);
  return canonical;
}

export function canonicalSerialize(value: unknown): string {
  return encode(value, new WeakSet());
}

// The sweep owns all frozen fragments submitted here. They come from its
// sealed snapshot or frozen node results, which are immutable at every depth.
export function createSweepCanonicalSerializer(): typeof canonicalSerialize {
  const fragments = new WeakMap<object, string>();
  return (value) => encode(value, new WeakSet(), fragments);
}

export function hashCanonical(canonical: string): string {
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function semanticHash(value: unknown): string {
  return hashCanonical(canonicalSerialize(value));
}

export function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value as Readonly<T>;
}
