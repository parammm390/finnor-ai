// Public, signed receipt digests only. Trust anchors and the expected runtime
// identity come from protected release configuration, never from the source tree.
import { createHash, createPublicKey, verify } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

const fail = () => { throw new Error("PHASE_W_RELEASE_BLOCKED") }
const must = value => { if (!value) fail() }
const hash = value => createHash("sha256").update(value).digest("hex")
const exact = (value, fields) => {
  must(value && typeof value === "object" && !Array.isArray(value))
  must(JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...fields].sort()))
}
const hex = (value, size = 64) => typeof value === "string" && value.length === size &&
  /^[a-f0-9]+$/.test(value) && !/^0+$/.test(value)
const decode = (text, limit) => {
  must(typeof text === "string" && text.length && Buffer.byteLength(text) <= limit)
  const data = JSON.parse(text)
  // Compact encoding makes duplicate keys, whitespace variants and multiple
  // interpretations of a signed preimage invalid.
  must(JSON.stringify(data) === text)
  return data
}
const binary = (value, length) => {
  must(typeof value === "string")
  const bytes = Buffer.from(value, "base64")
  must(bytes.length === length && bytes.toString("base64") === value)
  return bytes
}
const roles = ["installation", "evaluation", "release"]
const proofs = ["W1", "W2", "W3", "W4", "W5", "W049", "W050", "W051", "W052", "W053",
  "field", "comparison", "economics", "independentReadback", "recovery"]

export function verifyInstalledEvidence({ envelope, policy, sha, tree, contractDigest, now }) {
  const trust = decode(policy, 4096)
  exact(trust, ["schema", "keys", "imageDigest", "installationDigest", "admissionDigest"])
  must(trust.schema === "finnor.w.trust.v1")
  exact(trust.keys, roles)
  const data = decode(envelope, 32768)
  exact(data, ["statement", "signatures"])
  exact(data.signatures, roles)
  const record = data.statement
  exact(record, ["schema", "profile", "repository", "sha", "tree", "contractDigest", "imageDigest",
    "installationDigest", "admissionDigest", "issuedAt", "expiresAt", "proofs"])
  must(record.schema === "finnor.w.installed.v1" && record.profile === "PHASE_W_FULL_PRD")
  must(record.repository === "parammm390/finnor-ai")
  must(hex(sha, 40) && record.sha === sha && hex(tree, 40) && record.tree === tree)
  must(hex(contractDigest) && record.contractDigest === contractDigest)
  for (const name of ["imageDigest", "installationDigest", "admissionDigest"]) {
    must(hex(trust[name]) && record[name] === trust[name])
  }
  must([now, record.issuedAt, record.expiresAt].every(Number.isSafeInteger))
  must(record.issuedAt > 0 && record.issuedAt <= now && now < record.expiresAt)
  exact(record.proofs, proofs)
  const seen = new Set()
  for (const id of proofs) {
    const receipt = record.proofs[id]
    exact(receipt, ["status", "receiptDigest", "observedAt"])
    must(receipt.status === "PASS" && hex(receipt.receiptDigest) && !seen.has(receipt.receiptDigest))
    must(Number.isSafeInteger(receipt.observedAt) && receipt.observedAt > 0 && receipt.observedAt <= record.issuedAt)
    seen.add(receipt.receiptDigest)
  }
  const encoded = JSON.stringify(record)
  const signers = new Set()
  for (const role of roles) {
    const der = binary(trust.keys[role], 44)
    const key = createPublicKey({ key: der, type: "spki", format: "der" })
    must(key.asymmetricKeyType === "ed25519" && key.export({ type: "spki", format: "der" }).equals(der))
    must(!signers.has(hash(der)))
    signers.add(hash(der))
    must(verify(null, Buffer.from("finnor.w.installed.v1\0" + role + "\0" + encoded), key,
      binary(data.signatures[role], 64)))
  }
  return { status: "INSTALLED_ATTESTATIONS_VERIFIED", sha, tree, imageDigest: record.imageDigest,
    statementDigest: hash(encoded), receiptCount: seen.size, authorizedToDeploy: false }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const git = (...args) => execFileSync("git", args, { encoding: "utf8", timeout: 10000 }).trim()
    const sha = git("rev-parse", "HEAD")
    must(sha === process.env.GITHUB_SHA && sha === process.env.CANDIDATE_SHA)
    must(process.env.GITHUB_REPOSITORY === "parammm390/finnor-ai" && process.env.GITHUB_REF === "refs/heads/main")
    must(!git("status", "--porcelain", "--untracked-files=all"))
    console.log(JSON.stringify(verifyInstalledEvidence({
      sha, tree: git("rev-parse", "HEAD^{tree}"), now: Date.now(),
      contractDigest: hash(readFileSync("infra/deployment/production.contract.json")),
      policy: process.env.PHASE_W_TRUST, envelope: process.env.PHASE_W_EVIDENCE,
    })))
  } catch {
    console.error("PHASE_W_RELEASE_BLOCKED: missing or invalid installed evidence")
    process.exitCode = 1
  }
}
