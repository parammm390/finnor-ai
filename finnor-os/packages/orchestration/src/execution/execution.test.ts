import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import { Pool } from "pg";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  attenuateExecutionGrant, EmployeeAccountability, ExecutionBroker, type ExecutionBoundary,
  type DestinationProof, type ExecutionAuth, type ExecutionGrant, type ExecutionReader, type ExecutionRequest,
  type ExecutionWriter, type SagaContract, type WriteOperation, executionOperations, executionStoreDDL,
  PostgresEffectReader, PostgresExecutionStore, PostgresFencedWriter,
} from "./index";
import { key } from "./store";

const owner = "supervisor";
const adapter = "owned-record";
const account = "counterparty-1";
const actor = "provider-writer";
const signingKey = Buffer.alloc(32, 19);
const saga: SagaContract = { maxLossLimit: 10, remedyDeadline: 2_000, compensationPolicy: "automatic",
  cancelAction: { operation: "modify", action: "cancel", maxExposure: 3 },
  remedyAction: { operation: "modify", action: "reverse", maxExposure: 3 } };

let directory: string;
let postgres: EmbeddedPostgres;
let brokerPool: Pool, destinationPool: Pool, observerPool: Pool;
let store: PostgresExecutionStore, destination: PostgresExecutionStore;
let tenant = 0, clock = 100;
const clientClosures: Promise<void>[] = [];

function trackClientClosures(pool: Pool): Pool {
  pool.on("connect", client => {
    clientClosures.push(new Promise<void>(resolve => client.once("end", resolve)));
  });
  return pool;
}

function context(userId = "employee", tenantId = "test-" + tenant): ExecutionAuth {
  return { auth: { tenantId, userId } };
}

const boundary: ExecutionBoundary = {
  control: async (_tx, ctx) => ctx.auth.userId === owner,
  policyVersion: async tx => (await tx.get<string>("policy-fixture", "version")) ?? "v1",
  grant: async (tx, ctx, target) => target.startsWith("order:") && !await tx.get("access-revoked-fixture", ctx.auth.userId),
  effect: async (tx, ctx, envelope) => (await tx.get<string>("approval-fixture", envelope.requestDigest)) === ctx.auth.userId
    ? { poolId: "related-orders" } : undefined,
};

function assembly(reader?: ExecutionReader, writer?: ExecutionWriter) {
  const actualWriter = new PostgresFencedWriter(destination, adapter, { actorId: actor, accountId: account },
    async (tx, { target, action, payload }) => {
      const { rows: [row] } = await tx.client.query<{ sequence: string }>(
        "INSERT INTO applied (tenant, target, action, payload) VALUES ($1,$2,$3,$4) RETURNING sequence",
        [tx.tenantId, target, action, JSON.stringify(payload)]);
      return { proofId: "receipt:" + row!.sequence, destinationProof: "owning-record", version: "result-1" };
    }, () => clock);
  const actualReader = new PostgresEffectReader(new PostgresExecutionStore(observerPool), adapter, account, "observer");
  const broker = new ExecutionBroker(store, boundary, signingKey, () => clock);
  broker.registerAdapter(adapter, reader ?? actualReader, writer ?? actualWriter);
  return { broker, actualWriter, actualReader };
}

async function grant(broker: ExecutionBroker, ctx: ExecutionAuth, target: string,
  allowedOperations: ExecutionGrant["body"]["allowedOperations"] = ["modify", "observe"], maxExposure = 10) {
  return broker.issueGrant(ctx, target, { allowedOperations, expiresAt: 1_400, maxExposure });
}

async function make(broker: ExecutionBroker, ctx: ExecutionAuth, id: string, exposure = 6, target = "order:" + id,
  operation: WriteOperation = "modify", provided?: ExecutionGrant) {
  const cap = provided ?? await grant(broker, ctx, target);
  const epoch = await broker.acquireLease(ctx, cap, adapter, operation, 1_200);
  const request: ExecutionRequest = {
    idempotencyKey: id, actorId: actor, version: "result-1", target, adapterId: adapter, operation,
    action: "amend", deadline: 1_000, exposure, payload: { quantity: exposure }, saga,
    evidence: { expectedAccount: account, expectedActor: actor, expectedRequestId: id,
      expectedVersion: "result-1", expectedEpoch: epoch, expectedDestinationProof: "owning-record" },
  };
  await approve(ctx, request);
  return { request, cap };
}

async function approve(ctx: ExecutionAuth, request: ExecutionRequest) {
  const { envelopeFor } = await import("./outbox");
  const envelope = envelopeFor(ctx.auth.tenantId, ctx.auth.userId, request);
  await store.transact(ctx, tx => tx.put("approval-fixture", envelope.requestDigest, ctx.auth.userId));
}

async function qualify(broker: ExecutionBroker, limit = 10) {
  await broker.qualifyAdapter(context(owner), adapter, ["modify", "contact", "prepare", "commit", "pay"]);
  await broker.setExposureLimit(context(owner), "related-orders", limit);
}

async function writes() {
  const result = await destinationPool.query<{ action: string }>("SELECT action FROM applied WHERE tenant=$1 ORDER BY sequence",
    [context().auth.tenantId]);
  return result.rows.map(row => row.action);
}

beforeAll(async () => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  directory = await mkdtemp(join(tmpdir(), "execution-broker-test-"));
  postgres = new EmbeddedPostgres({ databaseDir: directory, port, user: "owner", password: "local-test",
    persistent: false, postgresFlags: ["-c", "unix_socket_directories=", "-c", "listen_addresses=127.0.0.1"], onLog() {} });
  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase("broker");
  await postgres.createDatabase("destination");
  const common = { host: "127.0.0.1", port, user: "owner", password: "local-test" };
  brokerPool = trackClientClosures(new Pool({ ...common, database: "broker" }));
  destinationPool = trackClientClosures(new Pool({ ...common, database: "destination" }));
  store = new PostgresExecutionStore(brokerPool);
  destination = new PostgresExecutionStore(destinationPool);
  await Promise.all([brokerPool, destinationPool].map(async pool => {
    await pool.query("CREATE SCHEMA finnor_os");
    await pool.query(executionStoreDDL);
  }));
  await destinationPool.query(`
    CREATE TABLE applied (sequence bigint GENERATED ALWAYS AS IDENTITY, tenant text, target text, action text, payload jsonb);
    CREATE ROLE effect_reader LOGIN PASSWORD 'local-reader';
    GRANT USAGE ON SCHEMA finnor_os TO effect_reader;
    GRANT SELECT ON finnor_os.execution_broker_records TO effect_reader;
  `);
  observerPool = trackClientClosures(new Pool({ ...common, database: "destination", user: "effect_reader", password: "local-reader" }));
}, 30_000);

afterAll(async () => {
  await Promise.all([brokerPool?.end(), destinationPool?.end(), observerPool?.end()]);
  await Promise.all(clientClosures);
  await postgres?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});

beforeEach(() => { tenant++; clock = 100; });

it.each(["revocation", "live access", "policy", "deadline", "lease"] as const)("blocks %s before send with no external write", async reason => {
  const { broker } = assembly();
  await qualify(broker);
  const employee = context();
  const { request, cap } = await make(broker, employee, "one");
  await broker.prepare(employee, cap, request);
  if (reason === "revocation") await broker.revokePrincipal(context(owner), employee.auth.userId);
  if (reason === "live access") await store.transact(context(owner), tx => tx.put("access-revoked-fixture", employee.auth.userId, true));
  if (reason === "policy") await store.transact(context(owner), tx => tx.put("policy-fixture", "version", "v2"));
  if (reason === "deadline") clock = request.deadline;
  if (reason === "lease") {
    const epoch = await broker.acquireLease(employee, cap, adapter, "modify", 1_200);
    expect(epoch).toBeGreaterThan(request.evidence.expectedEpoch);
  }
  expect(await broker.dispatch(employee, "one")).toEqual({ status: "BLOCKED_BEFORE_SEND", effectCredit: 0 });
  expect(await writes()).toEqual([]);
});

it("starts read-only, keeps operation scopes separate, and does not accept widened or forged grants", async () => {
  const { broker } = assembly();
  const employee = context();
  const { cap, request } = await make(broker, employee, "one");
  await expect(broker.prepare(employee, cap, request)).rejects.toThrow("ADAPTER_READ_ONLY");
  await qualify(broker);
  const prepareOnly = await grant(broker, employee, request.target, ["prepare"]);
  for (const op of executionOperations.filter(op => op !== "observe" && op !== "prepare"))
    await expect(broker.acquireLease(employee, prepareOnly, adapter, op, 1_200)).rejects.toThrow("OPERATION_NOT_GRANTED");
  await expect(broker.prepare(employee, prepareOnly, { ...request, payload: { goalSize: 1e15, confidence: 1 } }))
    .rejects.toThrow("OPERATION_NOT_GRANTED");
  await expect(broker.prepare(context("other"), cap, request)).rejects.toThrow("OPERATION_NOT_GRANTED");
  await expect(broker.prepare(context("employee", "other-tenant"), cap, request)).rejects.toThrow("OPERATION_NOT_GRANTED");
  expect(() => attenuateExecutionGrant(cap, { ...cap.body, allowedOperations: ["pay"] })).toThrow("GRANT_CANNOT_WIDEN");
  const narrowed = attenuateExecutionGrant(cap, { allowedOperations: ["observe"], maxExposure: 0, expiresAt: 300 });
  await expect(broker.prepare(employee, narrowed, request)).rejects.toThrow("OPERATION_NOT_GRANTED");
  await expect(broker.prepare(employee, { ...narrowed, caveats: [] }, request)).rejects.toThrow("INVALID_GRANT");
  await expect(broker.prepare(employee, cap, { ...request, exposure: 5 })).rejects.toThrow("BUSINESS_EFFECT_NOT_AUTHORIZED");
  expect(await writes()).toEqual([]);
});

it("preserves identity, holds a lost reply across restart, and credits exactly one owning write", async () => {
  const employee = context();
  const { actualWriter } = assembly();
  let lostReply: Promise<void> | undefined;
  const { broker } = assembly(undefined, { send(envelope) {
    lostReply = actualWriter.send(envelope).then(() => { throw new Error("reply lost after owning commit"); });
    return lostReply;
  } });
  await qualify(broker);
  const { request, cap } = await make(broker, employee, "one");
  const ready = await broker.prepare(employee, cap, request);
  expect(ready.status).toBe("READY");
  expect((await broker.prepare(employee, cap, { ...request, payload: { quantity: 6 } })).envelope).toEqual(ready.envelope);
  await expect(broker.prepare(employee, cap, { ...request, version: "different" })).rejects.toThrow("REQUEST_ID_UNAVAILABLE");
  expect(await broker.dispatch(employee, "one")).toEqual({ status: "AMBIGUOUS_HOLD", effectCredit: 0 });
  await expect(lostReply).rejects.toThrow("reply lost after owning commit");
  const { broker: restarted } = assembly();
  const competing = await make(restarted, employee, "competing", 5);
  await expect(restarted.prepare(employee, competing.cap, competing.request)).rejects.toThrow("EXPOSURE_LIMIT");
  expect(await restarted.dispatch(employee, "one")).toMatchObject({ status: "AMBIGUOUS_HOLD" });
  const recovered = await restarted.reconcile(employee, cap, "one");
  expect(recovered).toMatchObject({ status: "CONFIRMED", effectCredit: 1, envelope: ready.envelope });
  expect(await restarted.dispatch(employee, "one")).toMatchObject({ status: "CONFIRMED" });
  expect(await restarted.reconcile(employee, cap, "one")).toEqual(recovered);
  expect(await writes()).toEqual(["amend"]);
  await expect(restarted.prepare(employee, competing.cap, competing.request)).rejects.toThrow("EXPOSURE_LIMIT");
});

it("keeps exposure held through unknown observations and refuses a blind replay", async () => {
  const { broker } = assembly(undefined, { async send() { throw new Error("network path unknown"); } });
  await qualify(broker);
  const employee = context();
  const { request, cap } = await make(broker, employee, "one", 7);
  await broker.prepare(employee, cap, request);
  await broker.dispatch(employee, "one");
  const { broker: restarted } = assembly();
  expect(await restarted.reconcile(employee, cap, "one")).toMatchObject({ status: "AMBIGUOUS_HOLD", effectCredit: 0 });
  expect(await restarted.dispatch(employee, "one")).toMatchObject({ status: "AMBIGUOUS_HOLD" });
  await expect(restarted.cancelBeforeSend(employee, cap, "one")).rejects.toThrow("CANCELLATION_REQUIRES_RECONCILIATION");
  const competing = await make(restarted, employee, "competing", 4);
  await expect(restarted.prepare(employee, competing.cap, competing.request)).rejects.toThrow("EXPOSURE_LIMIT");
  expect(await writes()).toEqual([]);
});

it("releases held exposure only after the independent destination seals final absence", async () => {
  const { actualWriter } = assembly();
  const { broker } = assembly(undefined, { async send() { throw new Error("send outcome unknown"); } });
  await qualify(broker);
  const employee = context();
  const { request, cap } = await make(broker, employee, "one", 7);
  const ready = await broker.prepare(employee, cap, request);
  await broker.dispatch(employee, "one");
  await expect(actualWriter.sealExpiredAbsence(ready.envelope, "sealed")).rejects.toThrow("DESTINATION_REQUEST_STILL_LIVE");
  expect(await broker.reconcile(employee, cap, "one")).toMatchObject({ status: "AMBIGUOUS_HOLD" });
  clock = request.deadline;
  await actualWriter.sealExpiredAbsence(ready.envelope, "sealed");
  await expect(actualWriter.send(ready.envelope)).rejects.toThrow("DESTINATION_REQUEST_CONFLICT");
  expect(await broker.reconcile(employee, cap, "one")).toMatchObject({ status: "NOT_APPLIED", effectCredit: 0, proof: { proofId: "sealed" } });
  expect(await broker.dispatch(employee, "one")).toMatchObject({ status: "NOT_APPLIED" });
  const next = await make(broker, employee, "new-effect", 5);
  const extendedRequest = { ...next.request, deadline: 1_100 };
  await approve(employee, extendedRequest);
  expect(await broker.prepare(employee, next.cap, extendedRequest)).toMatchObject({ status: "READY" });
  expect(await writes()).toEqual([]);
});

it.each(["actorId", "accountId", "requestId", "version", "epoch", "requestDigest", "destinationProof"] as const)(
  "credits zero when independent destination evidence disagrees on %s", async field => {
    const employee = context();
    const { actualWriter, actualReader } = assembly();
    let dispatched: Promise<void> | undefined;
    const { broker } = assembly(undefined, { send(envelope) { return dispatched = actualWriter.send(envelope); } });
    await qualify(broker);
    const { request, cap } = await make(broker, employee, "one");
    const ready = await broker.prepare(employee, cap, request);
    await broker.dispatch(employee, "one");
    await dispatched;
    const source = await actualReader.read(ready.envelope);
    expect(source.kind).toBe("PRESENT");
    if (source.kind !== "PRESENT") throw new Error("no destination receipt");
    const proof: DestinationProof = { ...source.proof, [field]: field === "epoch" ? 999 : "other" };
    await destination.transact(employee, tx => tx.put("destination-receipt", key(key(adapter, account, request.target), "one"),
      { observation: { kind: "PRESENT", proof } }));
    expect(await broker.reconcile(employee, cap, "one")).toMatchObject({ status: "UNCREDITED_MISMATCH", effectCredit: 0 });
    const competing = await make(broker, employee, "competing", 5);
    await expect(broker.prepare(employee, competing.cap, competing.request)).rejects.toThrow("EXPOSURE_LIMIT");
  });

it("rejects a stale epoch independently at the destination after a restored writer presents a different identity", async () => {
  const { broker, actualWriter } = assembly();
  const employee = context();
  await qualify(broker);
  const first = await make(broker, employee, "one", 1);
  const current = await make(broker, employee, "two", 1, first.request.target);
  const admitted = await broker.prepare(employee, current.cap, current.request);
  await actualWriter.send(admitted.envelope);
  const { envelopeFor } = await import("./outbox");
  await expect(actualWriter.send(envelopeFor(employee.auth.tenantId, employee.auth.userId, first.request)))
    .rejects.toThrow("DESTINATION_STALE_FENCE");
  expect(await writes()).toEqual(["amend"]);
});

it("serializes concurrent reservations across different correlated orders and connections", async () => {
  const { broker } = assembly();
  const { broker: other } = assembly();
  await qualify(broker, 10);
  const employee = context();
  const one = await make(broker, employee, "one");
  const two = await make(other, employee, "two");
  const attempts = await Promise.allSettled([broker.prepare(employee, one.cap, one.request), other.prepare(employee, two.cap, two.request)]);
  expect(attempts.map(attempt => attempt.status).sort()).toEqual(["fulfilled", "rejected"]);
  const rejected = attempts.find(attempt => attempt.status === "rejected");
  expect(rejected?.reason.message).toBe("EXPOSURE_LIMIT");
  const admitted = attempts.find(attempt => attempt.status === "fulfilled");
  if (!admitted) throw new Error("expected reservation winner");
  const [winner, loser] = admitted.value.envelope.request.idempotencyKey === "one" ? [one, two] : [two, one];
  await broker.cancelBeforeSend(employee, winner.cap, winner.request.idempotencyKey);
  expect(await other.prepare(employee, loser.cap, loser.request)).toMatchObject({ status: "READY" });
});

it("executes only the bound compensation through the same independent broker gates", async () => {
  const employee = context();
  const { actualWriter } = assembly();
  let delivery: Promise<void> | undefined;
  const { broker } = assembly(undefined, { send(envelope) { return delivery = actualWriter.send(envelope); } });
  await qualify(broker);
  const one = await make(broker, employee, "one");
  await broker.prepare(employee, one.cap, one.request);
  const over = { ...one.request, idempotencyKey: "bad-loss", evidence: { ...one.request.evidence,
    expectedRequestId: "bad-loss" }, saga: { ...saga, maxLossLimit: 5 } };
  await expect(broker.prepare(employee, one.cap, over)).rejects.toThrow("SAGA_LOSS_LIMIT");
  await broker.dispatch(employee, "one");
  await delivery;
  const original = await broker.reconcile(employee, one.cap, "one");
  const id = ExecutionBroker.compensationId(original.envelope, "remedy");
  const base = await make(broker, employee, id, 3, one.request.target);
  const remedy = { ...base.request, action: "reverse", saga: { ...saga, cancelAction: null, remedyAction: null, maxLossLimit: 3 } };
  await expect(broker.prepareCompensation(employee, one.cap, "one", "remedy", { ...remedy, exposure: 4 }))
    .rejects.toThrow("COMPENSATION_OUT_OF_CONTRACT");
  await expect(broker.prepareCompensation(employee, one.cap, "one", "remedy", remedy))
    .rejects.toThrow("BUSINESS_EFFECT_NOT_AUTHORIZED");
  await approve(employee, remedy);
  await broker.prepareCompensation(employee, one.cap, "one", "remedy", remedy);
  await broker.dispatch(employee, id);
  await delivery;
  expect(await broker.reconcile(employee, one.cap, id)).toMatchObject({ status: "CONFIRMED", effectCredit: 1, remedyOf: "one" });
  expect(await writes()).toEqual(["amend", "reverse"]);
});

it.each(["declined", "departed"] as const)("invalidates active operation scopes and transfers only scoped promises after %s", async reason => {
  const { broker } = assembly();
  const employee = context();
  const replacement = context("new-employee");
  await qualify(broker);
  const held = await make(broker, employee, "one", 4);
  await broker.prepare(employee, held.cap, held.request);
  const assignments = new EmployeeAccountability(store, {
    supervise: async (_tx, ctx) => ctx.auth.userId === owner,
    candidates: async () => ["unauthorized", employee.auth.userId, replacement.auth.userId],
    eligible: async (_tx, id, brief) => id !== "unauthorized" && !(id === replacement.auth.userId && brief.scopeRef === "no-replacement"),
    verifyEvidence: async (_tx, ctx, _brief, _assignee, revision, evidence) =>
      ctx.auth.userId === evidence.actorId && evidence.proofRef === "evidence:" + revision + ":" + evidence.phase,
  }, () => clock);
  const scoped = { obligationId: "one", scopeRef: "shared", instruction: "Reconcile order", deadline: 1_000 };
  const original = { ...scoped, priorAssigneeContext: "private" };
  await assignments.assign(context(owner), original, employee.auth.userId);
  await assignments.assign(context(owner), { ...scoped, obligationId: "blocked", scopeRef: "no-replacement" }, employee.auth.userId);
  await assignments.assign(context(owner), { ...scoped, obligationId: "unrelated" }, "unrelated");
  await expect(assignments.record(employee, "one", 1, "accepted", "evidence:accepted")).rejects.toThrow("ASSIGNMENT_TRANSITION_DENIED");
  await assignments.record(context(owner), "one", 1, "delivered", "evidence:1:delivered");
  clock += 10;
  expect(await assignments.workFor(employee)).toContainEqual({ brief: scoped, revision: 1, phase: "delivered" });
  if (reason === "declined") await assignments.decline(employee, "one", 1);
  else await assignments.depart(context(owner), employee.auth.userId);
  expect(await assignments.workFor(employee)).toEqual([]);
  expect(await assignments.workFor(replacement)).toEqual([{ brief: scoped, revision: 2, phase: "assigned" }]);
  expect(await assignments.workFor(context("unrelated"))).toMatchObject([{ revision: 1, phase: "assigned" }]);
  expect(await broker.dispatch(employee, "one")).toMatchObject({ status: "BLOCKED_BEFORE_SEND" });
  expect(await writes()).toEqual([]);
  await expect(assignments.record(employee, "one", 1, "acknowledged", "old-evidence")).rejects.toThrow("ASSIGNMENT_UNAVAILABLE");
  // The prior delivery evidence is preserved; new assignments require new proofs.
  await expect(assignments.record(context(owner), "one", 2, "delivered", "evidence:1:delivered")).rejects.toThrow("ASSIGNMENT_PROOF_REJECTED");
  await assignments.record(context(owner), "one", 2, "delivered", "evidence:2:delivered");
  await assignments.record(replacement, "one", 2, "acknowledged", "evidence:2:acknowledged");
  await assignments.record(replacement, "one", 2, "accepted", "evidence:2:accepted");
  expect(await assignments.workFor(replacement)).toEqual([{ brief: scoped, revision: 2, phase: "accepted" }]);
  for (const phase of ["delivered", "acknowledged", "accepted", "completed", "verified"] as const) {
    const by = phase === "delivered" || phase === "verified" ? context(owner) : context("unrelated");
    await assignments.record(by, "unrelated", 1, phase, "evidence:1:" + phase);
    expect(await assignments.workFor(context("unrelated"))).toMatchObject([{ revision: 1, phase }]);
  }
});

it("attenuation cannot increase operations, cumulative bounds, or expiry (property)", async () => {
  const { broker } = assembly();
  const root = await grant(broker, context(), "order:one", ["observe", "modify"], 10);
  await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.constantFrom(...executionOperations), { minLength: 1 }),
    fc.integer({ min: 0, max: 15 }), fc.integer({ min: 1_395, max: 1_405 }), async (allowedOperations, maxExposure, expiresAt) => {
      const scope = { allowedOperations, maxExposure, expiresAt };
      if (allowedOperations.some(operation => operation !== "observe" && operation !== "modify")
        || maxExposure > 10 || expiresAt > 1_400) {
        expect(() => attenuateExecutionGrant(root, scope)).toThrow("GRANT_CANNOT_WIDEN");
      } else {
        const attenuated = attenuateExecutionGrant(root, scope);
        expect(attenuated.caveats).toEqual([scope]);
      }
    }), { seed: 28, numRuns: 200 });
});
