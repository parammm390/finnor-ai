// Only offer a preview. Submitting a chat message never sends its text to a public provider.
export function publicSearchPreview(text: string) {
  const query = text.trim()
  if (query.length > 400 || !/^(?:please\s+)?(?:search (?:the )?(?:web|internet)|web search|look up online|search online|research (?:on )?the (?:public )?web)\b/i.test(query)) return null
  if (/\b(?:my|our|this deal|workspace|attachment|attached|uploaded|internal|confidential|private|email|send|schedule|monitor|every day|delegate|publish|approve|purchase|update|delete|run|execute)\b/i.test(query)) return null
  return query
}
