import { ZodError } from "zod"

export function modelConfigurationMessage(value: unknown): string | null {
  if (typeof value !== "string") return null
  if (/^LLM_CONTEXT_(?:UNKNOWN_CAPACITY|INVALID_CAPACITY|INVALID_CONFIGURATION|INVALID_OUTPUT_RESERVE|OUTPUT_EXCEEDS_CONTEXT):/.test(value.trim())) {
    return "This model’s context limits need configuration. Choose another available model or ask your workspace admin to check the model settings."
  }
  return null
}

function looksLikeDump(message: string): boolean {
  const text = message.trim()
  if (!text) return true
  if (text.startsWith("[") || text.startsWith("{")) return true
  return false
}

/**
 * Message safe to show a person. Schema failures and raw payloads fall back to
 * the caller's plain sentence; deliberate messages from the API client are kept.
 */
export function userMessage(cause: unknown, fallback: string): string {
  if (!(cause instanceof Error)) return fallback
  if (cause instanceof ZodError || cause.name === "ZodError") return fallback
  if (looksLikeDump(cause.message)) return fallback
  return modelConfigurationMessage(cause.message) ?? cause.message
}
