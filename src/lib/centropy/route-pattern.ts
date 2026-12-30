const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_SEGMENT = /^[a-zA-Z0-9_-]{1,160}$/

interface Match<T> { order: number; value: T }
interface RouteNode<T> {
  literals?: Map<string, RouteNode<T>>
  ref?: RouteNode<T>
  uuid?: RouteNode<T>
  match?: Match<T>
}

// A literal, a reference and a UUID may all match the same segment. Preserve
// catalogue precedence across those branches, even if a later path is more specific.
function lookup<T>(node: RouteNode<T>, segments: string[], depth: number): Match<T> | undefined {
  if (depth === segments.length) return node.match
  const part = segments[depth]
  const literal = node.literals?.get(part)
  let best = literal && lookup(literal, segments, depth + 1)
  if (node.ref) {
    const ref = lookup(node.ref, segments, depth + 1)
    if (ref && (!best || ref.order < best.order)) best = ref
  }
  if (node.uuid && UUID.test(part)) {
    const uuid = lookup(node.uuid, segments, depth + 1)
    if (uuid && (!best || uuid.order < best.order)) best = uuid
  }
  return best
}

/** Index only generated patterns. Never store incoming identifiers or credentials. */
export class ProductRouteIndex<T> {
  private readonly roots = new Map<string, RouteNode<T>>()
  private order = 0

  add(method: string, pattern: string, value: T) {
    let node: RouteNode<T> = this.roots.get(method) ?? {}
    this.roots.set(method, node)
    for (const part of pattern.split("/")) {
      if (part.startsWith(":")) {
        const kind = part === ":ref" || part === ":actionType" || part === ":key" ? "ref" : "uuid"
        node = node[kind] ??= {}
      } else {
        const children: Map<string, RouteNode<T>> = node.literals ??= new Map()
        node = children.get(part) ?? {}
        children.set(part, node)
      }
    }
    node.match ??= { order: this.order++, value }
  }

  resolve(method: string, segments: string[]): T | null {
    if (segments.length === 0 || segments.length > 8) return null
    const root = this.roots.get(method)
    if (!root) return null
    for (const part of segments) if (!part || !SAFE_SEGMENT.test(part)) return null
    return lookup(root, segments, 0)?.value ?? null
  }
}
