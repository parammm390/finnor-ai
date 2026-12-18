import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))
const replayFile = "finnor-os/packages/orchestration/src/capabilities/planner-replay-manifest.json"
const uniformFile = "finnor-os/packages/private-equity/src/uniform-algorithms/source-manifest.generated.ts"
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")

// Regression: 34f23c31 bc67c026 0b884c81 4121bf37 ff8deced 5c66981c d4773df7 050d513a 673f547d 72b6657b 57229960 a6c6c8d7 9e32dc7a 67497ef0 3e6442f9
test("every recorded source matches its bytes and the planner pins the final emitted manifest", () => {
  const planner = JSON.parse(readFileSync(join(root, replayFile), "utf8"))
  const emitted = readFileSync(join(root, uniformFile), "utf8")
  const uniform = JSON.parse(emitted.slice(emitted.indexOf("export default ") + "export default ".length, emitted.lastIndexOf(" as const;")))
  assert.equal(uniform.schema, "finnor.y5.emitted-source.v1")
  assert.equal(planner.schema, "finnor.planner-replay-source-manifest.v1")
  const files = new Set()
  for (const { path, sha256: digest } of uniform.files) {
    assert(!files.has(path), path)
    files.add(path)
    assert.equal(sha256(readFileSync(join(root, path))), digest, path)
  }
  assert(files.has("docs/centropy/capability-coverage.json"))
  assert(!files.has(uniformFile) && !files.has(replayFile), "emitted sources must have a finite hash order")
  const canonical = uniform.files.map(({ path, sha256 }) => ({ path, sha256 }))
  assert.equal(sha256(JSON.stringify(canonical)), uniform.sourceDigest)
  const plannerPaths = new Set()
  for (const { file, bytes, sha256: digest } of planner.sources) {
    assert(!plannerPaths.has(file), file)
    plannerPaths.add(file)
    const content = readFileSync(join(root, "finnor-os", file))
    assert.equal(content.length, bytes, file)
    assert.equal(sha256(content), digest, file)
  }
  for (const file of planner.roots) assert(plannerPaths.has(file), file)
  assert(plannerPaths.has(uniformFile.slice("finnor-os/".length)))
})
