export function standaloneGreetingLocale(instruction: string): "en" | "es" | "pt" | null {
  const value = instruction.trim().replace(/\s+/g, " ").normalize("NFC");
  if (value.length > 500) return null;
  if (/^(?:h(?:ol|oll)a{1,6})[!.?,\s]*$/i.test(value)) return "es";
  if (/^ol[aá][!.?,\s]*$/i.test(value)) return "pt";
  if (/^(?:h+i+y*|h+e+l+o+[a-z]?|h{1,4}e{1,3}y{1,6}a{0,8}|h+e+y+[ay]*|h+i+y+a+|y+o+|howdy|sup|good\s+(?:morning|afternoon|evening))(?:[,\s]+(?:there|team|all|everyone|centropy|finnor))?[!.?,\s]*$/i.test(value)) return "en";
  return null;
}

export function legacyGreetingReply(instruction: string): string | null {
  const locale = standaloneGreetingLocale(instruction);
  if (!locale) return null;
  return {
    en: "Hi! How can I help?",
    es: "¡Hola! ¿En qué puedo ayudarte?",
    pt: "Olá! Como posso ajudar?",
  }[locale];
}
