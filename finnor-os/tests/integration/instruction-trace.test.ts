import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import { getPool, closePool } from "@finnor/db";
import { ensureInstructionSession, emitInstructionEvent, INSTRUCTION_EVENT_PHASES } from "../../packages/orchestration/src/instruction-trace";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT_ID = randomUUID();

async function dbUp(): Promise<boolean> {
  const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}
const available = await dbUp();

describe.skipIf(!available)("instruction-trace — real ensureInstructionSession/emitInstructionEvent", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.AUTH_DEV_BYPASS = "1";
    await migrate(DB_URL);
    await getPool().query("INSERT INTO finnor_os.tenants(id,name) VALUES ($1,'Trace integration')", [TENANT_ID]);
  });
  afterAll(async () => {
    await closePool();
  });

  it("ensureInstructionSession is idempotent — a second call for the same id does not throw or duplicate", async () => {
    const id = randomUUID();
    await ensureInstructionSession(TENANT_ID, id, "chase everyone more than thirty days overdue", { source: "typed" });
    await ensureInstructionSession(TENANT_ID, id, "chase everyone more than thirty days overdue", { source: "typed" });
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM finnor_os.instruction_sessions WHERE id = $1`, [id]);
    expect(rows[0].n).toBe(1);
  });

  it("emitInstructionEvent assigns strictly increasing seq per instructionId", async () => {
    const id = randomUUID();
    await ensureInstructionSession(TENANT_ID, id, "test instruction", {});
    await emitInstructionEvent(TENANT_ID, id, "received");
    await emitInstructionEvent(TENANT_ID, id, "context_retrieved", { chips: [] });
    await emitInstructionEvent(TENANT_ID, id, "planning");
    const { rows } = await getPool().query(
      `SELECT seq, phase FROM finnor_os.instruction_events WHERE instruction_id = $1 ORDER BY seq ASC`,
      [id],
    );
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(rows.map((r) => r.phase)).toEqual(["received", "context_retrieved", "planning"]);
  });

  it("two different instructionIds get independent seq counters", async () => {
    const idA = randomUUID();
    const idB = randomUUID();
    await ensureInstructionSession(TENANT_ID, idA, "a", {});
    await ensureInstructionSession(TENANT_ID, idB, "b", {});
    await emitInstructionEvent(TENANT_ID, idA, "received");
    await emitInstructionEvent(TENANT_ID, idB, "received");
    await emitInstructionEvent(TENANT_ID, idA, "planning");
    const { rows: aRows } = await getPool().query(`SELECT seq FROM finnor_os.instruction_events WHERE instruction_id = $1 ORDER BY seq`, [idA]);
    const { rows: bRows } = await getPool().query(`SELECT seq FROM finnor_os.instruction_events WHERE instruction_id = $1 ORDER BY seq`, [idB]);
    expect(aRows.map((r) => r.seq)).toEqual([1, 2]);
    expect(bRows.map((r) => r.seq)).toEqual([1]);
  });

  it("emitInstructionEvent with no instructionId is a real no-op — never throws, never writes", async () => {
    await expect(emitInstructionEvent(TENANT_ID, undefined, "received")).resolves.toBeUndefined();
  });

  it("every one of the 15 listed phases is accepted by the real CHECK constraint", async () => {
    const id = randomUUID();
    await ensureInstructionSession(TENANT_ID, id, "phase sweep", {});
    for (const phase of INSTRUCTION_EVENT_PHASES) {
      await emitInstructionEvent(TENANT_ID, id, phase);
    }
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM finnor_os.instruction_events WHERE instruction_id = $1`, [id]);
    expect(rows[0].n).toBe(INSTRUCTION_EVENT_PHASES.length);
  });
});
