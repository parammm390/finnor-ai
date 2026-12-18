import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"

const requireFromRoot = createRequire(import.meta.url)
const callable = requireFromRoot("minimatch")
const modern = createRequire(requireFromRoot.resolve("minimatch"))("minimatch-modern")
const matchers = [callable, callable.minimatch, modern.minimatch]

describe("toolchain file discovery", () => {
  // Regression: 9e57ea06 ed51cd34
  it("legacy and named glob APIs discover the same intended files for every depth, extension and dotfile setting", () => {
    for (const directories of [[], ["src"], ["src", "nested"], [".cache"], ["src", ".cache", "nested"]]) {
      for (const name of ["work", ".work"]) for (const extension of ["ts", "TS", "tsx", "js", "mjs"]) {
        const path = [...directories, name + "." + extension].join("/")
        const hidden = name.startsWith(".") || directories.some(part => part.startsWith("."))
        for (const dot of [false, true]) for (const nocase of [false, true]) {
          const matchesExtension = (nocase ? extension.toLowerCase() : extension) === "ts"
          const target = matchesExtension && (dot || !hidden)
          for (const match of matchers) {
            expect(match(path, "**/*.ts", { dot, nocase }), path).toBe(target)
            expect(match(path, "*.ts", { dot, nocase }), path).toBe(target && directories.length === 0)
          }
        }
      }
    }
  })
})
