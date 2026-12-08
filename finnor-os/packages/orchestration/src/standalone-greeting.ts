// Share the exact classifier between intake, the no-model reply and compaction.
export function standaloneGreetingLocale(instruction: string): "en" | "es" | "pt" | null {
  const value = instruction.trim().replace(/\s+/g, " ").normalize("NFC");
  if (value.length > 500) return null;
  if (/^(?:h(?:ol|oll)a{1,6})[!.?,\s]*$/i.test(value)) return "es";
  if (/^ol[aá][!.?,\s]*$/i.test(value)) return "pt";
  if (/^(?:hi|hello|h{1,4}e{1,3}y{1,6}a{0,8}|hiya|yo|good\s+(?:morning|afternoon|evening))[!.?,\s]*$/i.test(value)) return "en";
  return null;
}

export function standaloneGreetingReply(instruction: string): string | null {
  const locale = standaloneGreetingLocale(instruction);
  if (!locale) return null;
  return {
    en: "Hi! How can I help?",
    es: "¡Hola! ¿En qué puedo ayudarte?",
    pt: "Olá! Como posso ajudar?",
  }[locale];
}
