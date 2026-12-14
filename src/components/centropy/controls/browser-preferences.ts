import { useEffect, useState } from "react"
import { z } from "zod"

const Settings = z.object({
  text: z.enum(["standard", "large", "larger"]),
  width: z.enum(["focused", "wide"]),
  motion: z.enum(["system", "reduced"]),
  send: z.enum(["enter", "modified"]),
})
export type BrowserPreferences = z.infer<typeof Settings>
export const defaults: BrowserPreferences = { text: "standard", width: "focused", motion: "system", send: "enter" }
const key = "centropy:reading-preferences:v1"

// Cosmetic and keyboard choices only. No login, source, or permission data.
export function useBrowserPreferences() {
  const [value, setValue] = useState(defaults)
  const [persisted, setPersisted] = useState(true)
  useEffect(() => {
    try {
      const saved = Settings.safeParse(JSON.parse(localStorage.getItem(key) ?? "null"))
      if (saved.success) setValue(saved.data)
    } catch { /* Defaults remain usable with storage disabled. */ }
  }, [])
  function update(next: BrowserPreferences) {
    setValue(next)
    try { localStorage.setItem(key, JSON.stringify(next)); setPersisted(true) }
    catch { setPersisted(false) }
  }
  return { value, update, persisted }
}
export type BrowserSettings = ReturnType<typeof useBrowserPreferences>
