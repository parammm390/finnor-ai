/** Exercise the real disk and bundled upgrade owners only on owned loopback databases. */
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import pg from "pg"
import { MANTLE_MODELS } from "../../packages/tools/src/mantle-models"
import { migrate } from "../../packages/db/migrate"
import { MIGRATIONS } from "../../packages/db/migrations-bundle"
import { CURRENT_MIGRATION_HEAD } from "../../packages/db/migration-head"
import { disposablePostgres } from "../recovery/disposable-postgres.mjs"

const root = await mkdtemp(join(tmpdir(), "work-upgrade-"))
const cluster = await disposablePostgres(root, "upgrade")
const joinHead = "postz_zzzzzzzzzzzzzzz_0227_combined_work_wakes.sql"
const joinIndex = MIGRATIONS.findIndex(({ name }) => name === joinHead)
assert(joinIndex >= 0)
const commercialIndex = MIGRATIONS.findIndex(({ name }) => name === "postz_zzzzzzzzzzzzzzzzz_0229_commercial_financing.sql")
assert(commercialIndex > joinIndex)
const packetIndex = MIGRATIONS.findIndex(({ name }) => name === "postz_zzzzzzzzzzzzzzzzzz_0230_ic_artifact_packets.sql")
assert.equal(packetIndex, commercialIndex + 1)
const subset = (suffix: RegExp) => MIGRATIONS.slice(0, joinIndex).filter(({ name }) =>
  !/^postz_z+_022[3-6]_/.test(name) || suffix.test(name))
const controls = {
  fresh: [],
  pre_mantle: MIGRATIONS.filter(({ name }) => name !== "0231_mantle_route_capacity.sql"),
  populated: subset(/_0223_/),
  workflow: subset(/_0224_ready_/),
  watch: subset(/_0224_document_|_022[56]_/),
  pre_commercial: MIGRATIONS.slice(0, commercialIndex),
  pre_packets: MIGRATIONS.slice(0, packetIndex),
}
Object.assign(process.env, { NODE_ENV: "test", FINNOR_TEST_MANAGED_EXTENSIONS: "omit" })
try {
  await cluster.start()
  for (const [profile, previous] of Object.entries(controls)) {
    await cluster.createDatabase(profile)
    const url = cluster.url(profile)
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      const history = async () => (await client.query(
        "SELECT name, applied_at::text, source_sha256 FROM finnor_os._migrations ORDER BY name COLLATE \"C\"")).rows
      const prior = new Map()
      const job = async () => (await client.query("SELECT * FROM finnor_os.jobs WHERE idempotency_key='upgrade-sentinel'")).rows
      let original
      if (previous.length) {
        assert.equal((await migrate(url, previous)).length, previous.length)
        await client.query("INSERT INTO finnor_os.jobs(type,payload,idempotency_key,protocol_version,max_attempts) VALUES('release_probe','{}','upgrade-sentinel',1,1)")
        original = await job()
        assert.equal(original.length, 1)
        for (const row of await history()) prior.set(row.name, row)
      }
      const applied = await migrate(url, profile === "workflow" ? MIGRATIONS : undefined)
      assert(prior.has(joinHead) || applied.includes(joinHead))
      assert.deepEqual(applied, MIGRATIONS.map(m => m.name).filter(name => !prior.has(name)))
      const installed = await history()
      assert.equal(installed.at(-1).name, CURRENT_MIGRATION_HEAD)
      assert.equal(installed.filter(row => row.name.includes("_0224_")).length, 2)
      for (const row of installed) if (prior.has(row.name)) assert.deepEqual(row, prior.get(row.name))
      if (original) assert.deepEqual(await job(), original)
      const policies = new Set((await client.query(
        "SELECT resource_key FROM finnor_os.compute_resource_policies WHERE enabled"
      )).rows.map(row => row.resource_key))
      for (const [alias, model] of Object.entries(MANTLE_MODELS)) {
        for (const key of [`model-provider:${alias}`, `model:${alias}:${model}`]) {
          assert(policies.has(key), `${profile} lacks compute policy ${key}`)
        }
      }
      assert.deepEqual(await migrate(url, MIGRATIONS), [])
      assert.deepEqual(await migrate(url), [])
      assert.deepEqual(await history(), installed)
      const corrupted = MIGRATIONS.map(m => m.name.includes("_0224_ready_") ? { ...m, sql: m.sql + " " } : m)
      await assert.rejects(migrate(url, corrupted), /different source checksum/)
      await client.query("LISTEN finnor_ready_objective_jobs")
      const notice = once(client, "notification", { signal: AbortSignal.timeout(2000) })
      await client.query(`WITH fixture AS (INSERT INTO finnor_os.tenants(name) VALUES ('wake test') RETURNING id)
        INSERT INTO finnor_os.jobs(type,payload,tenant_id,idempotency_key)
        SELECT 'observe_external_effect',jsonb_build_object('tenantId',id),id,'wake-observation' FROM fixture`)
      const [message] = await notice
      assert.equal(message.channel, "finnor_ready_objective_jobs")
      assert.equal(message.payload ?? "", "")
      console.log(JSON.stringify({ profile, prior: prior.size, applied: applied.length, installed: installed.length, repeat: 0, hint: "empty", checksumMismatch: "refused" }))
    } finally { await client.end() }
  }
} finally {
  await cluster.stop()
  await rm(root, { recursive: true, force: true })
}
