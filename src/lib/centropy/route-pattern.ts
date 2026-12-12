const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_SEGMENT = /^[a-zA-Z0-9_-]{1,160}$/

export function matchesProductRoutePattern(pattern: string, segments: string[]): boolean {
  const parts = pattern.split("/")
  if (parts.length !== segments.length) return false
  return parts.every((part, index) => {
    const segment = segments[index]
    if (!segment || !SAFE_SEGMENT.test(segment)) return false
    if (!part.startsWith(":")) return part === segment
    return part === ":ref" || part === ":actionType" || part === ":key" ? true : UUID.test(segment)
  })
}
