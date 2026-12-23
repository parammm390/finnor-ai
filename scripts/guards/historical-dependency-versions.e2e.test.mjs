import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const locks = [
  ["package-lock.json", { vite: "8.1.6", glob: "14.0.6", minimatch: "11.0.8", "postcss-selector-parser": "7.1.8" }],
  ["finnor-os/package-lock.json", { vite: "8.2.4", hono: "4.13.26", "@hono/node-server": "2.1.6",
    "@modelcontextprotocol/sdk": "1.32.0", "ip-address": "10.7.4" }],
]
const shared = { "cross-spawn": "7.1.0", "@vitest/mocker": "4.1.12", "fast-uri": "3.1.9" }

function versionTriplet(version) {
  const parsed = /^(\d+)\.(\d+)\.(\d+)(?:-finnor\.\d+)?$/.exec(version)
  assert(parsed, "Expected a stable release or Finnor compatibility build, received " + version)
  return parsed.slice(1).map(Number)
}

function atLeast(version, floor) {
  const actual = versionTriplet(version)
  const minimum = versionTriplet(floor)
  const index = actual.findIndex((value, i) => value !== minimum[i])
  return index < 0 || actual[index] > minimum[index]
}

// Regression: 2830ba70 fff1ae08 7f9fa507 c2d880e7 9e8f9619 7813b779 ed51cd34
test("all locked direct, transitive and aliased copies retain the verified dependency fixes", () => {
  for (const [path, local] of locks) {
    const floors = { ...shared, ...local }
    const { packages } = JSON.parse(readFileSync(new URL("../../" + path, import.meta.url), "utf8"))
    for (const [location, dependency] of Object.entries(packages)) {
      if (!location.includes("node_modules/") || dependency.link) continue
      const requested = location.split("node_modules/").at(-1)
      // npm aliases retain the underlying package name in the resolved entry.
      const name = dependency.name === "@finnor/minimatch-compat" ? "minimatch" : dependency.name ?? requested
      const floor = Object.hasOwn(floors, name) ? floors[name] : undefined
      if (floor) assert(atLeast(dependency.version, floor),
        `${path} ${location} resolves to ${dependency.version}. Require ${floor} or later.`)
    }
  }
})
