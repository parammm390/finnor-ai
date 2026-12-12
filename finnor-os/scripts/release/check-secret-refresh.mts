// End-to-end SDK, local deterministic provider. No inherited ambient AWS credentials.
import assert from "node:assert/strict"
import { ensureSecretsLoaded, secretProviderStatus } from "../../packages/security/src/secrets"
import { localManagedSecrets } from "../v2/local-managed-secrets.mjs"

const keys = ["ROTATION_TEST_A", "ROTATION_TEST_B"] as const
const read = () => keys.map(k => process.env[k])
const refresh = async (a: string, b: string, denied = false) => {
  const service = await localManagedSecrets({ ROTATION_TEST_A: a, ROTATION_TEST_B: b }, {
    denyNames: denied ? ["ROTATION_TEST_B"] : [],
  })
  try {
    Object.assign(process.env, service.environment, { SECRET_REFRESH_MS: "0" })
    const results = await Promise.allSettled([ensureSecretsLoaded(), ensureSecretsLoaded()])
    assert(results.every(r => r.status === (denied ? "rejected" : "fulfilled")))
    assert.equal(secretProviderStatus().loaded, !denied)
    assert.deepEqual(service.observed, denied ? keys.slice(0, 1) : keys)
    assert.deepEqual(service.refused, denied ? keys.slice(1) : [])
  } finally { await service.close() }
}
await refresh("old-a", "old-b")
assert.deepEqual(read(), ["old-a", "old-b"])
await refresh("new-a", "new-b", true)
assert.deepEqual(read(), ["old-a", "old-b"], "denied rotation changed a live credential")
await refresh("new-a", "new-b")
assert.deepEqual(read(), ["new-a", "new-b"])
console.log("Managed secret refresh rejected partial delivery and recovered with one complete set")
