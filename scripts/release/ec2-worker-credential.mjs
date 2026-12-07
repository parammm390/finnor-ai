import { createHmac, createHash, pbkdf2Sync, randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import { assertProductionDatabaseTarget, verifyRestrictedApplicationRole } from "../../finnor-os/packages/db/production-database-admission.mjs"
import { pgConnectionConfig } from "../../finnor-os/packages/db/postgres-connection.mjs"
import { authorizeProductionMutation } from "./production-mutation-guard.mjs"
import { loadContract } from "./release-policy.mjs"

const require = createRequire(new URL("../../finnor-os/package.json", import.meta.url))
const { Client } = require("pg")
const { SecretsManagerClient, CreateSecretCommand, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager")
const name = "finnor/prod/worker-database-url"
const region = "us-east-1"
const { topology, release } = loadContract()
const database = topology.database

function verifier(password) {
  const salt = randomBytes(16)
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256")
  const key = label => createHmac("sha256", salted).update(label).digest()
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${createHash("sha256").update(key("Client Key")).digest("base64")}:${key("Server Key").toString("base64")}`
}

const connect = url => new Client({ ...pgConnectionConfig(url), connectionTimeoutMillis: 8000, query_timeout: 8000 })
const sm = new SecretsManagerClient({ region, maxAttempts: 1 })
let owner
let phase = "authorize the protected production migration"
try {
  await authorizeProductionMutation("database-migrate")
  phase = "read migration credential"
  const { SecretString } = await sm.send(new GetSecretValueCommand({ SecretId: "finnor/prod/migrations-database-url" }))
  const target = assertProductionDatabaseTarget(SecretString, database, "owner")
  owner = connect(SecretString)
  phase = "verify applied migration and ledger ACL"
  await owner.connect()
  const { rows: [proof] } = await owner.query(`
    SELECT (SELECT max(name COLLATE "C") FROM finnor_os._migrations) AS head,
      count(*) = 2 AND bool_and(
        has_table_privilege(oid,'finnor_os._migrations','SELECT')
        AND NOT has_table_privilege(oid,'finnor_os._migrations','INSERT,UPDATE,DELETE,TRUNCATE')
        AND NOT has_any_column_privilege(oid,'finnor_os._migrations','INSERT,UPDATE')
        AND NOT has_schema_privilege(oid,'finnor_os','CREATE')
        AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
      ) AS restricted
    FROM pg_roles WHERE rolname IN ('finnor_app','finnor_worker')`)
  if (proof.head !== release.requiredMigrationHead || proof.restricted !== true) throw Error("proof")

  phase = "read or create canonical worker secret"
  let workerUrl
  let created = false
  try {
    const result = await sm.send(new GetSecretValueCommand({ SecretId: name }))
    workerUrl = new URL(result.SecretString)
  } catch (error) {
    if (error.name !== "ResourceNotFoundException") throw error
    workerUrl = new URL(`postgresql://${target.host}:5432/postgres?sslmode=verify-full`)
    workerUrl.username = `finnor_worker.${target.projectRef}`
    workerUrl.password = randomBytes(36).toString("base64url")
    await sm.send(new CreateSecretCommand({ Name: name, SecretString: workerUrl.toString() }))
    created = true
  }
  assertProductionDatabaseTarget(workerUrl.toString(), database, "worker")
  if (workerUrl.search !== "?sslmode=verify-full") throw Error("TLS profile")
  const proveLogin = async () => {
    const worker = connect(workerUrl.toString())
    try {
      await worker.connect()
      await verifyRestrictedApplicationRole(worker, database, "worker")
      const { rows } = await worker.query('SELECT max(name COLLATE "C") AS head FROM finnor_os._migrations')
      if (rows[0]?.head !== release.requiredMigrationHead) throw Error("worker ledger")
    } finally { await worker.end().catch(() => undefined) }
  }
  phase = "verify worker login and runtime reads"
  if (!created) {
    try { await proveLogin() } catch (error) {
      if (error.code !== "28P01") throw error
      created = true
    }
  }
  if (created) {
    phase = "set worker login to the managed credential"
    await authorizeProductionMutation("database-migrate")
    await owner.query(`ALTER ROLE finnor_worker LOGIN PASSWORD '${verifier(decodeURIComponent(workerUrl.password))}'`)
    phase = "verify worker login after provisioning"
    await proveLogin()
  }
  console.log("EC2 worker credential and read-only migration-ledger access verified")
} catch (error) {
  const code = String(error.code ?? error.name ?? "Error").replace(/[^\w-]/g, "")
  console.error(`EC2 worker credential failed during ${phase} (${code})`)
  process.exitCode = 1
} finally {
  await owner?.end().catch(() => undefined)
  sm.destroy()
}
