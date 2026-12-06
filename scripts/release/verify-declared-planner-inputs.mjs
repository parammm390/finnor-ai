import { createHash } from "node:crypto"
import { readFileSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repository = fileURLToPath(new URL("../..", import.meta.url))
const manifestPath = "packages/orchestration/src/capabilities/planner-replay-manifest.json"
const maxSourceBytes = 16 * 1024 * 1024

function inside(root, path) {
  const name = relative(root, path)
  return name && !isAbsolute(name) && name !== ".." && !name.startsWith(".." + sep)
}

// A mismatch is decisive. Matching the recorded bytes still requires the
// TypeScript owner to resolve the complete source graph in the existing gate.
export function verifyDeclaredPlannerInputs(checkout = repository) {
  const root = realpathSync(resolve(checkout, "finnor-os"))
  const manifest = realpathSync(resolve(root, manifestPath))
  const manifestStat = statSync(manifest)
  if (!inside(root, manifest) || !manifestStat.isFile() || manifestStat.size > 262_144) throw new Error("Invalid planner replay manifest file")
  const { schema, sources } = JSON.parse(readFileSync(manifest, "utf8"))
  if (schema !== "finnor.planner-replay-source-manifest.v1" || !Array.isArray(sources) || !sources.length || sources.length > 1024) {
    throw new Error("Invalid planner replay source inventory")
  }
  const files = new Set()
  let totalBytes = 0
  for (const source of sources) {
    const { file, bytes, sha256 } = source
    if (typeof file !== "string" || !file || isAbsolute(file) || file.split("/").some(part => ["", ".", "..", "node_modules"].includes(part))
      || files.has(file) || !Number.isSafeInteger(bytes) || bytes < 0 || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error("Invalid planner replay source entry")
    }
    files.add(file)
    totalBytes += bytes
    if (totalBytes > maxSourceBytes) throw new Error("Planner replay source inventory exceeds its size limit")
    const path = realpathSync(resolve(root, file))
    const stat = statSync(path)
    if (!inside(root, path) || !stat.isFile() || stat.size !== bytes
      || createHash("sha256").update(readFileSync(path)).digest("hex") !== sha256) {
      throw new Error(`Planner replay source changed: ${file}. Regenerate the canonical planner manifest.`)
    }
  }
  return { files: files.size, bytes: totalBytes }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(JSON.stringify(verifyDeclaredPlannerInputs()))
}
