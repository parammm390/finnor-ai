// Real PostgreSQL counterexamples to mixed recovery points, lossy JSON backups,
// unchecked foreign keys, identity reuse and an interrupted replacement restore.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dumpAllTables, restoreAllTables, verifyDatabaseDump, verifyRestoredDatabase } from "../../packages/db/backup";

const schema = `CREATE SCHEMA finnor_os;
  CREATE TABLE finnor_os.a_parent(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, revision int NOT NULL,
    observed_at timestamptz NOT NULL, exact_number numeric NOT NULL, payload jsonb NOT NULL,
    bytes bytea NOT NULL,tags text[] NOT NULL,doubled int GENERATED ALWAYS AS (revision*2) STORED);
  ALTER SEQUENCE finnor_os.a_parent_id_seq CACHE 5;
  CREATE FUNCTION finnor_os.restore_pause(value int) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN
    PERFORM pg_advisory_xact_lock(938521); RETURN value>0; END $$;
  CREATE TABLE finnor_os.z_child(id bigint PRIMARY KEY,parent_id bigint NOT NULL REFERENCES finnor_os.a_parent(id),
    revision int NOT NULL CHECK(finnor_os.restore_pause(revision)));
  INSERT INTO finnor_os.a_parent(revision,observed_at,exact_number,payload,bytes,tags)
    VALUES(1,'2026-12-05 12:34:56.123456+00',12345678901234567890.123456789,
      '{"n":9007199254740993,"nested":[1,2]}','\\x00ff09',ARRAY['a,b','quote"value',NULL]);
  INSERT INTO finnor_os.z_child VALUES(1,1,1);`;

describe("consistent recovery data (disposable PostgreSQL)", () => {
  let directory: string;
  let postgres: EmbeddedPostgres;
  let source: pg.Client;
  let target: pg.Client;
  let sourceUrl: string;
  let targetUrl: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "finnor-recovery-snapshot-"));
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") { server.close(); reject(new Error("No disposable port")); return; }
        server.close(() => resolve(address.port));
      });
    });
    postgres = new EmbeddedPostgres({ databaseDir: join(directory,"data"), user: "finnor", password: "fixture-recovery", port,
      persistent: true, postgresFlags:["-c","unix_socket_directories="], onLog: () => {}, onError: () => {} });
    await postgres.initialise(); await postgres.start();
    await postgres.createDatabase("source"); await postgres.createDatabase("target");
    sourceUrl = `postgres://finnor:fixture-recovery@127.0.0.1:${port}/source`;
    targetUrl = `postgres://finnor:fixture-recovery@127.0.0.1:${port}/target`;
    source = new pg.Client({connectionString:sourceUrl}); target = new pg.Client({connectionString:targetUrl});
    await source.connect(); await target.connect();
    await source.query(schema); await target.query(schema);
  },60_000);

  afterAll(async () => {
    await source?.end(); await target?.end();
    if (postgres) {
      // embedded-postgres stop() waits for an 'exit' event even after start()
      // failed and the child already exited. Preserve exact fixture custody.
      const owned = postgres as unknown as { process?: { exitCode: number | null; signalCode: string | null } };
      if (owned.process && (owned.process.exitCode !== null || owned.process.signalCode !== null)) owned.process=undefined;
      await postgres.stop();
    }
    if (directory) await rm(directory,{recursive:true,force:true});
  },30_000);

  it("persists exact microseconds, numeric/JSON integers, bytea, arrays and generated values and preserves reserved identities", async () => {
    const dump = JSON.parse(JSON.stringify(await dumpAllTables(sourceUrl)));
    verifyDatabaseDump(dump);
    expect(dump.tables.a_parent[0]).toMatchObject({observed_at:"2026-12-05 12:34:56.123456+00",
      exact_number:"12345678901234567890.123456789",bytes:"\\x00ff09",doubled:"2"});
    expect(dump.tables.a_parent[0].payload).toContain("9007199254740993");
    expect(dump.sequences.a_parent_id_seq).toEqual({lastValue:"5",isCalled:true});
    const restored = await restoreAllTables(targetUrl,dump);
    expect(restored).toMatchObject({verification:"exact",restoredRows:2,verifiedForeignKeys:1});
    expect(await verifyRestoredDatabase(targetUrl,dump)).toEqual({verifiedTables:2,verifiedRows:2,verifiedForeignKeys:1,verifiedSequences:1});
    // Match the dump's UTC representation without relying on the server's local time zone.
    await target.query("SET TIME ZONE 'UTC'");
    const independent = await target.query("SELECT observed_at::text,exact_number::text,payload->>'n' AS n,encode(bytes,'hex') AS bytes,tags,doubled FROM finnor_os.a_parent");
    expect(independent.rows[0]).toEqual({observed_at:"2026-12-05 12:34:56.123456+00",exact_number:"12345678901234567890.123456789",
      n:"9007199254740993",bytes:"00ff09",tags:["a,b",'quote"value',null],doubled:2});
    expect((await target.query("SELECT nextval('finnor_os.a_parent_id_seq')::text AS value")).rows[0].value).toBe("6");
  });

  it("holds one revision across a writer commit and excludes an insertion into a previously empty result", async () => {
    const dump = await dumpAllTables(sourceUrl,{onSnapshot:async (snapshot) => {
      expect((await snapshot.query("SHOW transaction_read_only")).rows[0].transaction_read_only).toBe("on");
      await source.query("BEGIN; UPDATE finnor_os.a_parent SET revision=2; UPDATE finnor_os.z_child SET revision=2; INSERT INTO finnor_os.z_child VALUES(2,1,2); COMMIT");
    }});
    expect(dump.tables.a_parent![0]!.revision).toBe("1");
    expect(dump.tables.z_child).toEqual([{id:"1",parent_id:"1",revision:"1"}]);
    expect((await source.query("SELECT revision FROM finnor_os.a_parent")).rows[0].revision).toBe(2);
    expect((await source.query("SELECT count(*)::int AS n FROM finnor_os.z_child")).rows[0].n).toBe(2);
    await restoreAllTables(targetUrl,dump);
    expect((await target.query("SELECT revision FROM finnor_os.a_parent")).rows[0].revision).toBe(1);
    expect((await target.query("SELECT count(*)::int AS n FROM finnor_os.z_child")).rows[0].n).toBe(1);
  });

  it("rejects a corrupted persisted value before changing the target", async () => {
    const dump = await dumpAllTables(sourceUrl);
    dump.tables.a_parent![0]!.revision = "999";
    await expect(restoreAllTables(targetUrl,dump)).rejects.toThrow("Backup table checksum mismatch");
    expect((await target.query("SELECT revision FROM finnor_os.a_parent")).rows[0].revision).toBe(1);
  });

  it("rejects an orphan even when its backup checksums are valid, and rolls back the whole replacement", async () => {
    await source.query("BEGIN; SET LOCAL session_replication_role=replica; INSERT INTO finnor_os.z_child VALUES(3,999,1); COMMIT");
    const dump = await dumpAllTables(sourceUrl);
    await source.query("DELETE FROM finnor_os.z_child WHERE id=3");
    verifyDatabaseDump(dump);
    await expect(restoreAllTables(targetUrl,dump)).rejects.toThrow("Restored foreign key violation");
    expect((await target.query("SELECT revision FROM finnor_os.a_parent")).rows[0].revision).toBe(1);
    expect((await target.query("SELECT id::text FROM finnor_os.z_child")).rows).toEqual([{id:"1"}]);
  });

  it("rolls back tables when the restore backend is killed after an earlier table was inserted", async () => {
    const dump = await dumpAllTables(sourceUrl);
    await target.query("SELECT pg_advisory_lock(938521)");
    const restore = restoreAllTables(targetUrl,dump).then(() => ({ok:true,error:""}),error => ({ok:false,error:String(error)}));
    let backend: number | undefined;
    try {
      const deadline = Date.now()+10_000;
      while (Date.now()<deadline) {
        const waiting = await target.query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
          AND application_name='finnor-recovery-restore' AND wait_event='advisory' AND query LIKE 'INSERT INTO finnor_os."z_child"%'`);
        backend = waiting.rows[0]?.pid;
        if (backend) break;
        await new Promise(resolve => setTimeout(resolve,10));
      }
      expect(backend).toBeTypeOf("number");
      await target.query("SELECT pg_terminate_backend($1)",[backend]);
      const outcome = await restore;
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain("terminating connection");
    } finally {
      await target.query("SELECT pg_advisory_unlock(938521)");
      await restore;
    }
    expect((await target.query("SELECT revision FROM finnor_os.a_parent")).rows[0].revision).toBe(1);
    expect((await target.query("SELECT id::text FROM finnor_os.z_child")).rows).toEqual([{id:"1"}]);
    await restoreAllTables(targetUrl,dump);
    expect((await target.query("SELECT revision FROM finnor_os.a_parent")).rows[0].revision).toBe(2);
  },30_000);

  it("fails instead of accepting an RLS-filtered partial backup", async () => {
    await source.query("CREATE ROLE partial_backup LOGIN PASSWORD 'fixture-partial'; GRANT USAGE ON SCHEMA finnor_os TO partial_backup; GRANT SELECT ON ALL TABLES IN SCHEMA finnor_os TO partial_backup; ALTER TABLE finnor_os.a_parent ENABLE ROW LEVEL SECURITY; CREATE POLICY no_rows ON finnor_os.a_parent USING(false)");
    const restricted = new URL(sourceUrl); restricted.username="partial_backup"; restricted.password="fixture-partial";
    await expect(dumpAllTables(restricted.toString())).rejects.toThrow("row-level security");
  });
});
