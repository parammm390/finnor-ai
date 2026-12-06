// Share the exact classifier between intake, the no-model reply and compaction.
export function standaloneGreetingLocale(instruction: string): "en" | "es" | "pt" | null {
  const value = instruction.trim().replace(/\s+/g, " ").normalize("NFC");
  if (value.length > 500) return null;
  if (/^(?:h(?:ol|oll)a{1,6})[!.?,\s]*$/i.test(value)) return "es";
  if (/^ol[aá][!.?,\s]*$/i.test(value)) return "pt";
  if (/^(?:hi|hello|hey|hiya|yo|good\s+(?:morning|afternoon|evening))[!.?,\s]*$/i.test(value)) return "en";
  return null;
}
