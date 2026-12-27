// These controls change what is visible within a selection. All other query
// parameters remain part of the record, replay and pending action identity.
const viewKeys = ["pane", "section", "workFilter", "brainTab", "brainGroup", "deskTab", "settings", "tool"] as const
type ViewKey = typeof viewKeys[number]
type ViewChange = Partial<Record<ViewKey, string | null>>

export function selectionQuery(search: Pick<URLSearchParams, "toString">): string {
  const query = new URLSearchParams(search.toString())
  for (const key of viewKeys) query.delete(key)
  return query.toString()
}

export function viewChoice<const T extends string>(
  search: Pick<URLSearchParams, "getAll">, key: ViewKey, choices: readonly T[], fallback: NoInfer<T>,
): T {
  const values = search.getAll(key)
  return values.length === 1 ? choices.find(choice => choice === values[0]) ?? fallback : fallback
}

export function viewUrl(href: string, changes: ViewChange): URL {
  const url = new URL(href)
  for (const key of viewKeys) {
    const value = changes[key]
    if (value === null) url.searchParams.delete(key)
    else if (value !== undefined) url.searchParams.set(key, value)
  }
  return url
}

export function changeView(changes: ViewChange, history: "push" | "replace" = "push") {
  const url = viewUrl(window.location.href, changes)
  if (url.href === window.location.href) return
  if (history === "replace") window.history.replaceState(null, "", url.href)
  else window.history.pushState(null, "", url.href)
}

export const settingsAreas = ["preferences", "connections", "microsoft", "workforce", "operating-profile", "committee-configuration", "autonomy"] as const
export type SettingsArea = typeof settingsAreas[number]
