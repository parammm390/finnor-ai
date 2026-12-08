export class InvalidPlannerOutputError extends Error {
  readonly code = "INVALID_PLANNER_OUTPUT";

  constructor() {
    super("The model did not return a valid JSON plan.");
    this.name = "InvalidPlannerOutputError";
  }
}

export async function readPlannerJson(complete: (retry: boolean) => Promise<string>): Promise<unknown> {
  const raw = await complete(false);
  try {
    return parseModelJson(raw);
  } catch {
    const replacement = await complete(true);
    try {
      return parseModelJson(replacement);
    } catch {
      throw new InvalidPlannerOutputError();
    }
  }
}

/** Bedrock Converse can return a fenced object even when the caller asks for JSON.
 * Accept one object only; the downstream domain schema remains authoritative. */
export function parseModelJson(raw: string): unknown {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned);
  } catch (originalError) {
    const start = cleaned.indexOf("{");
    if (start < 0) throw originalError;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let index = start; index < cleaned.length; index += 1) {
      const character = cleaned[index]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === "{") depth += 1;
      else if (character === "}") {
        depth -= 1;
        if (depth === 0) { end = index; break; }
      }
    }
    if (end < 0) throw originalError;
    const suffix = cleaned.slice(end + 1).replace(/^\s*```/, "").trim();
    if (/^[{[]/.test(suffix)) throw new Error("Model returned more than one JSON value");
    return JSON.parse(cleaned.slice(start, end + 1));
  }
}
