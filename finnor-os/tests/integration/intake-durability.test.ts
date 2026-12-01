import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import { appendEmployeeConversationMessage, closePool, createEmployeeConversationThread, loadEmployeeConversationThread, receiveWork, tenants, transitionWork, users, withTenant, workAggregate } from "@finnor/db";
import { linkEmployeeConversationTurnToWork, persistEmployeeAssistantTurn } from "@finnor/orchestration";
import { POST as submitAction } from "../../apps/api/app/api/actions/route";
import { POST as startObjective } from "../../apps/api/app/api/objectives/route";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT = randomUUID();
const OWNER = randomUUID();

async function databaseAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); await client.end(); return true; } catch { return false; }
}

const post = (path: string, body: Record<string, unknown>) => new Request(`http://localhost${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-tenant-id": TENANT, "x-user-id": OWNER, "x-user-role": "owner" },
  body: JSON.stringify(body),
});

const contextForAnotherWork = () => ({ version: 1, capturedAt: new Date().toISOString(), source: "text", surface: { id: "work" }, activeWork: { workId: randomUUID() } });

const available = await databaseAvailable();

describe.skipIf(!available)("an instruction is durable before anything can reject it", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.AUTH_DEV_BYPASS = "1";
    await migrate(DB_URL);
    await withTenant(TENANT, db => db.insert(tenants).values({ id: TENANT, name: "Durable intake" }));
    await withTenant(TENANT, db => db.insert(users).values({ id: OWNER, tenantId: TENANT, role: "owner", email: `intake-${OWNER}@example.test` }));
  });

  afterAll(async () => { await closePool(); });

  for (const [path, handler, field] of [["/api/actions", submitAction, "instruction"], ["/api/objectives", startObjective, "objective"]] as const) {
    it(`${path} keeps the employee's words as recoverable Work when their context is rejected`, async () => {
      const words = `Durable intake ${randomUUID()}`;
      const response = await handler(post(path, { [field]: words, channel: "text", activeContext: contextForAnotherWork() }));
      const body = await response.json() as { workId?: string; recoverable?: boolean };
      expect(response.ok, JSON.stringify(body)).toBe(false);
      expect(body).toMatchObject({ recoverable: true });
      const aggregate = await workAggregate(TENANT, body.workId!);
      expect(aggregate?.work).toMatchObject({ status: "failed" });
      expect((aggregate?.inputs as Array<{ instructionText: string }>).map(input => input.instructionText)).toEqual([words]);
    });
  }

  it("retains the latest recoverable Work in an Investigation through replay and a delayed reply", async () => {
    const owner = { tenantId: TENANT, ownerEmployeeId: OWNER };
    const thread = await createEmployeeConversationThread(owner);
    const scope = { ...owner, threadId: thread.id };
    const append = async (instruction: string) => {
      const work = await receiveWork({ tenantId: TENANT, userId: OWNER, instruction, channel: "text" });
      const input = {
        ...scope, role: "user" as const, channel: "text" as const, originalText: instruction,
        workId: work.workId, workInputId: work.workInputId, instructionId: work.instructionId,
        idempotencyKey: `user:${work.instructionId}`,
      };
      const { message } = await appendEmployeeConversationMessage(input);
      return { work, input, message };
    };
    const earlier = await append("Coordinate the earlier review until approval");
    const latest = await append("Coordinate the latest review until approval");
    await transitionWork(TENANT, latest.work.workId, "failed", "intake_pre_orchestration_failed", { recoverable: true }, {
      expectedWorkInputId: latest.work.workInputId, expectedStatus: "received",
    });

    await expect(loadEmployeeConversationThread(scope)).resolves.toMatchObject({ thread: { activeWorkId: latest.work.workId } });
    await expect(appendEmployeeConversationMessage(earlier.input)).resolves.toMatchObject({ duplicate: true, message: { id: earlier.message.id } });
    await expect(loadEmployeeConversationThread(scope)).resolves.toMatchObject({ thread: { activeWorkId: latest.work.workId } });
    await linkEmployeeConversationTurnToWork({
      tenantId: TENANT, employeeId: OWNER, threadId: thread.id, userMessageId: earlier.message.id,
      workId: earlier.work.workId, workInputId: earlier.work.workInputId,
    });
    await expect(loadEmployeeConversationThread(scope)).resolves.toMatchObject({ thread: { activeWorkId: latest.work.workId } });
    await persistEmployeeAssistantTurn({
      tenantId: TENANT, employeeId: OWNER, threadId: thread.id, instructionId: earlier.work.instructionId,
      workId: earlier.work.workId, workInputId: earlier.work.workInputId, channel: "text",
      text: "Update for the earlier review.", outcomeRefs: [],
    });

    const reloaded = await loadEmployeeConversationThread(scope);
    expect(reloaded?.thread.activeWorkId).toBe(latest.work.workId);
    expect(reloaded?.messages.map(message => [message.role, message.workId])).toEqual([
      ["user", earlier.work.workId], ["user", latest.work.workId], ["assistant", earlier.work.workId],
    ]);
  });
});
