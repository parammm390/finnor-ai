import EmbeddedPostgres from "embedded-postgres";
import { execFileSync } from "node:child_process";
import { mkdtemp, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import pg from "pg";
import { migrate } from "../../../packages/db/migrate";
import { seed } from "../../../packages/db/seed";

export async function startDatabase() {
  const directory = await mkdtemp(join(tmpdir(), "canvas-cut-pg-"));
  const port = await new Promise<number>((resolve, reject) => {
    const listener = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const address = listener.address();
      listener.close(() => address && typeof address !== "string" ? resolve(address.port) : reject(Error("No loopback port")));
    });
  });
  const logs: string[] = [];
  let running = false;
  const database = new EmbeddedPostgres({
    databaseDir: directory, user: "canvas_test", password: "disposable", port, persistent: true,
    postgresFlags: ["-c", "unix_socket_directories=", "-c", "listen_addresses=127.0.0.1"],
    onLog: line => logs.push(line),
  });
  const url = `postgres://canvas_test:disposable@127.0.0.1:${port}/canvas_test`;
  const appUrl = url.replace("canvas_test:disposable@", "finnor_app:finnor_app@");
  process.env.FINNOR_TEST_MANAGED_EXTENSIONS = "omit";
  const admin = new pg.Client({ connectionString: url });
  try {
    await database.initialise();
    await appendFile(join(directory, "postgresql.conf"), "\ntrack_commit_timestamp=on\nshared_buffers=64MB\nmax_connections=18\n");
    await database.start().catch(() => { throw new Error(logs.slice(-5).join("\n")); });
    running = true;
    await database.createDatabase("canvas_test");
    await migrate(url);
    await seed(url);
    await admin.connect();
    return {
      url, appUrl, admin,
      seedCase: () => {
        const email = "canvas-reviewer@test.invalid";
        const output = execFileSync(process.execPath, ["--import", "tsx", "scripts/seed-phase9-e2e.ts"], {
          cwd: new URL("../../../", import.meta.url), encoding: "utf8",
          env: { ...process.env, DATABASE_URL: url, TEST_OWNER_EMAIL: email, PHASE9_IC_VOTING_FIXTURE: "1" },
        });
        const data = output.trim().split("\n").map(line => {
          try { return JSON.parse(line); } catch { return null; }
        }).find(value => value?.status === "seeded");
        if (!data) throw Error("Phase 9 owner fixture failed to seed");
        return { ...data, email } as { tenantId: string; ownerId: string; dealId: string; investmentCaseId: string; workId: string; underwritingRunId: string; icCaseId: string; email: string; };
      },
      close: async () => {
        await admin.end();
        await database.stop();
        await rm(directory, { recursive: true });
      },
    };
  } catch (error) {
    await admin.end().catch(() => {});
    if (running) await database.stop().catch(() => {});
    await rm(directory, { recursive: true }).catch(() => {});
    throw error;
  }
}
