import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { finished } from "node:stream/promises";
import { resolve } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import pg from "pg";
import { dumpAllTables, restoreAllTables, type DatabaseDump } from "../packages/db/backup";
import {
  publishWorkEventSegment, readWorkEventLocators, readVerifiedWorkEventSegment,
  rehydrateWorkEventHistory, selectWorkEventSegment, storeWorkEventSegment,
} from "../packages/db/work-history-admin";

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} to the disposable proof database or fixture value`);
  return value;
}

async function withClient<T>(name: string, run: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: setting(name) });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const record = `jsonb_build_array(id,tenant_id,work_id,seq,event_type,from_status,to_status,payload,created_at::text)::text`;
type AuditEvent = { id: string; tenant_id: string; work_id: string; seq: number; at: string; record: string; payload: string };

async function hotHistory(client: pg.Client) {
  await client.query("SET DateStyle = 'ISO, YMD'; SET TimeZone = 'UTC'");
  const { rows } = await client.query<AuditEvent>(`SELECT id,tenant_id,work_id,seq,created_at::text AS at,
    ${record} AS record,payload::text AS payload FROM finnor_os.work_events ORDER BY id`);
  return rows;
}

async function primaryBytes(client: pg.Client) {
  const { rows } = await client.query<{ name: string; total: string; indexes: string }>(`
    SELECT relname AS name, pg_total_relation_size(c.oid)::text AS total, pg_indexes_size(c.oid)::text AS indexes
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='finnor_os' AND c.relname IN ('work_events','work_event_archive_manifest','work_event_archive_bounds')
    ORDER BY name`);
  return rows;
}

async function reconcile(output: string) {
  return withClient("WORK_HISTORY_BASE_URL", async base => withClient("WORK_HISTORY_ADMIN_URL", async primary =>
    withClient("WORK_HISTORY_ARCHIVE_READER", async archive => {
      const expected = await hotHistory(base);
      const hot = await hotHistory(primary);
      const locators = await readWorkEventLocators(primary);
      const ids = locators.map(row => row.id);
      await archive.query("SET DateStyle = 'ISO, YMD'; SET TimeZone = 'UTC'");
      const { rows: cold } = await archive.query<AuditEvent>(`SELECT id,tenant_id,work_id,seq,created_at::text AS at,
        ${record} AS record,payload::text AS payload FROM finnor_work_history.events WHERE segment_id=ANY($1::uuid[]) ORDER BY id`, [ids]);
      const actual = new Map([...hot, ...cold].map(row => [row.id, row]));
      const hotIds = new Set(hot.map(row => row.id));
      assert.equal(actual.size, hot.length + cold.length, "one copy per retained event");
      assert.equal(actual.size, expected.length, "same retained identity set");
      const ledger = createWriteStream(resolve(output, "history-ledger.csv"), { mode: 0o600 });
      const field = (value: string | number) => `"${String(value).replaceAll('"', '""')}"`;
      const historyHash = createHash("sha256");
      try {
        ledger.write("id,tenant_id,work_id,sequence,created_at,tier,canonical_sha256,observed_sha256,payload_sha256\n");
        for (const row of expected) {
          const observed = actual.get(row.id);
          assert.equal(observed?.record, row.record, `canonical PostgreSQL event ${row.id}`);
          historyHash.update(row.record).update("\n");
          ledger.write([row.id, row.tenant_id, row.work_id, row.seq, row.at, hotIds.has(row.id) ? "hot" : "archive",
            digest(row.record), digest(observed!.record), digest(row.payload)].map(field).join(",") + "\n");
        }
      } finally {
        ledger.end();
        await finished(ledger);
      }
      const baseRelations = await primaryBytes(base);
      const tierRelations = await primaryBytes(primary);
      const sum = (rows: typeof baseRelations) => rows.reduce((total, row) => total + Number(row.total), 0);
      const { rows: [archiveSize] } = await archive.query<{ bytes: string }>(`SELECT
        sum(pg_total_relation_size(c.oid))::text AS bytes
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='finnor_work_history' AND c.relname IN ('segments','events')`);
      const receipt = {
        rows: expected.length, hot: hot.length, archived: cold.length, segments: locators.length,
        historySha256: historyHash.digest("hex"), baseRelations, tierRelations, baselineBytes: sum(baseRelations),
        primaryBytes: sum(tierRelations), archiveBytes: Number(archiveSize?.bytes), ratio: sum(baseRelations) / sum(tierRelations),
      };
      await writeFile(resolve(output, "history-reconciliation.json"), JSON.stringify(receipt, null, 2) + "\n");
      console.log(JSON.stringify(receipt));
    })));
}

const [action, directory] = process.argv.slice(2);
if (!action || !directory) throw new Error("Usage: tsx scripts/work-history-proof.mts {seal|ledger|backup|restore|rehydrate} <evidence directory>");
await mkdir(directory, { recursive: true });

if (action === "seal") {
  await withClient("WORK_HISTORY_ADMIN_URL", async primary => withClient("WORK_HISTORY_ARCHIVE_WRITER", async writer =>
    withClient("WORK_HISTORY_ARCHIVE_READER", async verifier => {
      const cutoff = setting("WORK_HISTORY_BEFORE");
      const tenant = setting("WORK_HISTORY_TENANT_ID");
      let rows = 0;
      let segments = 0;
      while (true) {
        const segment = await selectWorkEventSegment(primary, tenant, cutoff);
        if (!segment) break;
        await storeWorkEventSegment(writer, segment);
        if (await publishWorkEventSegment(primary, verifier, segment)) {
          rows += segment.records.length;
          segments++;
        } else {
          throw new Error("Another sealer published the segment. Resume from the new hot boundary.");
        }
      }
      console.log(JSON.stringify({ tenant, segments, rows }));
    })));
} else if (action === "ledger") {
  await reconcile(directory);
} else if (action === "backup") {
  const dump = await dumpAllTables(setting("WORK_HISTORY_ADMIN_URL"), setting("WORK_HISTORY_ARCHIVE_READER"));
  const exact = Buffer.from(JSON.stringify(dump));
  const gzip = gzipSync(exact);
  await writeFile(resolve(directory, "populated-backup.json.gz"), gzip, { mode: 0o600 });
  console.log(JSON.stringify({ serializedBytes: exact.length, gzipBytes: gzip.length, backupSha256: digest(exact.toString()) }));
} else if (action === "restore") {
  const dump = JSON.parse(gunzipSync(await readFile(resolve(directory, "populated-backup.json.gz"))).toString()) as DatabaseDump;
  const started = performance.now();
  const result = await restoreAllTables(setting("WORK_HISTORY_ADMIN_URL"), dump, setting("WORK_HISTORY_ARCHIVE_WRITER"));
  console.log(JSON.stringify({ ...result, milliseconds: performance.now() - started }));
} else if (action === "rehydrate") {
  await withClient("WORK_HISTORY_ADMIN_URL", async primary => withClient("WORK_HISTORY_ARCHIVE_READER", async archive => {
    const tenant = setting("WORK_HISTORY_TENANT_ID");
    for (const locator of await readWorkEventLocators(primary, tenant)) await readVerifiedWorkEventSegment(archive, locator);
    const started = performance.now();
    const rows = await rehydrateWorkEventHistory(primary, archive, tenant);
    console.log(JSON.stringify({ tenant, rows, milliseconds: performance.now() - started }));
  }));
} else {
  throw new Error(`Unknown Work history proof action ${action}`);
}
