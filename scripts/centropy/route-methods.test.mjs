import assert from "node:assert/strict"
import test from "node:test"
import ts from "typescript"
import { routeMethods } from "./route-methods.mjs"

test("the capability generator reads method exports from syntax", () => {
  const methods = routeMethods(ts, "fixture/route.ts", `
    import { put } from "./owner"
    // export function DELETE() {}
    const example = "export const DELETE = () => undefined"
    export default function DELETE() {}
    export type { DELETE } from "./types"
    export declare function DELETE(): void
    export async function GET() {}
    export const ignored = 0, PATCH = () => undefined
    const submit = () => undefined
    export {
      submit as POST,
      put as PUT,
      type Remove as DELETE,
    }
    export function OPTIONS() {}
  `)
  assert.deepEqual([...methods].sort(), ["GET", "PATCH", "POST", "PUT"])
})

test("explicit forwarded route methods retain their public names", () => {
  const methods = routeMethods(ts, "fixture/route.ts", 'export { read as GET } from "./owner"')
  assert.deepEqual([...methods], ["GET"])
})

test("destructured route exports use binding names, including renamed bindings", () => {
  const methods = routeMethods(ts, "fixture/route.ts", "export const { GET, remove: DELETE, PUT: unused } = handlers")
  assert.deepEqual([...methods], ["GET", "DELETE"])
})

test("a wildcard value re-export requires explicit capability ownership", () => {
  assert.throws(() => routeMethods(ts, "fixture/route.ts", 'export * from "./owner"'), /explicitly name route exports/)
})
