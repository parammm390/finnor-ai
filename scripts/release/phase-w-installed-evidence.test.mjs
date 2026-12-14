import { test } from "node:test"
import assert from "node:assert/strict"
import { generateKeyPairSync, sign, createHash } from "node:crypto"
import { verifyInstalledEvidence } from "./phase-w-installed-evidence.mjs"

const digest = value => createHash("sha256").update(value).digest("hex")
const roles = ["installation", "evaluation", "release"]
const map = (keys, f) => Object.fromEntries(keys.map(k => [k, f(k)]))
const keys = map(roles, () => generateKeyPairSync("ed25519"))
function fixture(change = () => {}) {
  const identity = { sha: "a".repeat(40), tree: "b".repeat(40), contractDigest: digest("contract") }
  const runtime = { imageDigest: digest("image"), installationDigest: digest("site"), admissionDigest: digest("admission") }
  const policy = { schema: "finnor.w.trust.v1", ...runtime, keys: map(roles,
    r => keys[r].publicKey.export({ type: "spki", format: "der" }).toString("base64")) }
  const statement = { schema: "finnor.w.installed.v1", profile: "PHASE_W_FULL_PRD",
    repository: "parammm390/finnor-ai", ...identity, ...runtime, issuedAt: 100, expiresAt: 120,
    proofs: map(["W1", "W2", "W3", "W4", "W5", "W049", "W050", "W051", "W052", "W053", "field",
      "comparison", "economics", "independentReadback", "recovery"],
    id => ({ status: "PASS", receiptDigest: digest(id), observedAt: 90 })) }
  change(statement)
  const signatures = map(roles, r => sign(null, Buffer.from("finnor.w.installed.v1\0" + r + "\0" +
    JSON.stringify(statement)), keys[r].privateKey).toString("base64"))
  return { ...identity, now: 110, policy: JSON.stringify(policy), envelope: JSON.stringify({ statement, signatures }) }
}
test("distinct signed roles and installed readbacks establish only the evidence result", () => {
  const result = verifyInstalledEvidence(fixture())
  assert.equal(result.receiptCount, 15)
  assert.equal(result.authorizedToDeploy, false)
})
test("even correctly signed stale, incomplete or wrongly bound statements fail closed", () => {
  for (const mutation of [
    s => { s.sha = "c".repeat(40) }, s => { s.tree = "a".repeat(40) }, s => { s.profile = "NativeControlledDEV" },
    s => { s.imageDigest = digest("other") }, s => { s.contractDigest = digest("old") },
    s => { s.admissionDigest = digest("revoked") }, s => { s.installationDigest = digest("sibling") },
    s => { s.proofs = {} }, s => { delete s.proofs.W5 }, s => { s.expiresAt = 110 }, s => { s.issuedAt = 115 },
    s => { s.proofs.field.status = "SKIPPED" }, s => { s.proofs.W1 = s.proofs.W3 },
    s => { s.proofs.economics.observedAt = 111 }, s => { s.proofs.comparison.receiptDigest = "" },
  ]) assert.throws(() => verifyInstalledEvidence(fixture(mutation)))
})
test("empty, duplicate, untrusted or altered evidence never yields a receipt", () => {
  const good = fixture()
  const trust = JSON.parse(good.policy)
  trust.keys.release = trust.keys.evaluation
  for (const patch of [{ envelope: "" }, { policy: "" }, { policy: JSON.stringify(trust) },
    { envelope: good.envelope.replace('{"statement"', '{"statement":{},"statement"') },
    { envelope: good.envelope.replace('"expiresAt":120', '"expiresAt":130') }]) {
    assert.throws(() => verifyInstalledEvidence({ ...good, ...patch }))
  }
})
