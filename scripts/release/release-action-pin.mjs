import { readFileSync } from "node:fs"

const toolchainPath = new URL("../../infra/deployment/release-toolchain.json", import.meta.url)

export function requireReleaseActionPin(workflow, name, toolchain = JSON.parse(readFileSync(toolchainPath, "utf8"))) {
  const pins = toolchain.actions.filter(({ uses }) => uses === name)
  if (pins.length !== 1 || !/^[0-9a-f]{40}$/.test(pins[0].sha)) {
    throw new Error(`release toolchain must declare one full commit SHA for ${name}`)
  }
  const expected = `${name}@${pins[0].sha}`
  const references = [...workflow.matchAll(/^[ \t]*(?:-[ \t]+)?uses:[ \t]*([^\r\n]*)/gm)]
    .map(match => ({
      index: match.index,
      ref: match[1].split(/[ \t]+#/, 1)[0].trim().replace(/^(["'])(.*)\1$/, "$2"),
    }))
    .filter(({ ref }) => ref.split("@", 1)[0].toLowerCase() === name)
  if (!references.length || references.some(({ ref }) => ref !== expected)) {
    throw new Error(`every production workflow reference to ${name} must use ${expected}`)
  }
  return references[0].index
}
