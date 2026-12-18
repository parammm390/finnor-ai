import { createHash } from "node:crypto";
import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import fc from "fast-check";
import { expect, it } from "vitest";

async function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("port unavailable"));
      server.close(() => resolve(address.port));
    });
  });
}

// Regression: d50b8a54
it("verifies arbitrary canonical hashes for the restricted app role without extension schema access", async () => {
  const directory = await mkdtemp(join(tmpdir(), "finnor-digest-projection-"));
  const port = await freePort();
  const postgres = new EmbeddedPostgres({
    databaseDir: directory,
    user: "finnor",
    password: "finnor",
    port,
    persistent: false,
    onLog: () => undefined,
    postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories="],
  });
  let owner: pg.Client | undefined;
  let app: pg.Client | undefined;
  try {
    await postgres.initialise();
    await postgres.start();
    await postgres.createDatabase("digest_test");
    owner = new pg.Client({ connectionString: `postgres://finnor:finnor@127.0.0.1:${port}/digest_test` });
    await owner.connect();
    await owner.query("CREATE ROLE finnor_app LOGIN PASSWORD 'finnor_app' NOSUPERUSER NOBYPASSRLS");
    await owner.query("CREATE SCHEMA extensions");
    await owner.query("CREATE EXTENSION pgcrypto WITH SCHEMA extensions");
    await owner.query(await readFile(new URL("../../packages/db/migrations/0109b_pgcrypto_digest_compatibility.sql", import.meta.url), "utf8"));

    app = new pg.Client({ connectionString: `postgres://finnor_app:finnor_app@127.0.0.1:${port}/digest_test` });
    await app.connect();
    const digest = "SELECT encode(public.digest($1::bytea,$2::text),'hex') AS hash";
    await expect(app.query(digest, [Buffer.from("canonical"), "sha256"])).rejects.toMatchObject({ code: "42501" });

    await owner.query(await readFile(new URL("../../packages/db/migrations/0141_restricted_digest_projection_access.sql", import.meta.url), "utf8"));
    const seed = 141;
    const samples = [Buffer.alloc(0), Buffer.from("canonical"),
      ...fc.sample(fc.uint8Array({ maxLength: 1024 }), { numRuns: 36, seed }).map(bytes => Buffer.from(bytes))];
    const results = [];
    for (const bytes of samples) for (const algorithm of ["sha256", "sha384", "sha512"]) {
      const verified = await app.query<{ hash: string }>(digest, [bytes, algorithm]);
      const expected = createHash(algorithm).update(bytes).digest("hex");
      results.push({ bytes: bytes.toString("hex"), algorithm, expected, observed: verified.rows[0]?.hash });
      expect(verified.rows[0]?.hash).toBe(expected);
    }
    const privileges = await owner.query<{ extensions_usage: boolean; definer: boolean }>(
      "SELECT has_schema_privilege('finnor_app','extensions','USAGE') AS extensions_usage, " +
      "(SELECT prosecdef FROM pg_proc WHERE oid='public.digest(bytea,text)'::regprocedure) AS definer",
    );
    expect(privileges.rows[0]).toEqual({ extensions_usage: false, definer: true });
    const root = process.env.FINNOR_HISTORICAL_PROPERTY_EVIDENCE_DIR ?? tmpdir();
    await mkdir(root, { recursive: true });
    const evidence = await mkdtemp(join(root, "finnor-digest-property-"));
    await writeFile(join(evidence, "results.json"), JSON.stringify({ seed, results, privileges: privileges.rows[0],
      rerun: "cd finnor-os && npx vitest run tests/integration/restricted-digest-projection.test.ts" }, null, 2) + "\n");
  } finally {
    await app?.end().catch(() => undefined);
    await owner?.end().catch(() => undefined);
    await postgres.stop().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
