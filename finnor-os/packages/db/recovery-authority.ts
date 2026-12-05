/** Replacement-stack ownership lives OUTSIDE the application database. Restoring
 * this schema together with finnor_os would recreate the split-brain defect.
 *
 * An epoch stops new admissions. A durable job reservation, not the epoch check
 * alone, prevents a paused old process and a replacement from dispatching the
 * same job. Reservations never expire into permission to dispatch. An old process
 * may finish an already admitted job; its result requires readback in the new
 * stack. This is deliberately not a distributed exactly-once claim.
 */
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import type { ExactDatabaseDump } from "./backup.js";

export interface RecoveryOwner {
  databaseUrl: string;
  domainId: string;
  stackId: string;
  /** Decimal string: PostgreSQL bigint epochs must not pass through JS Number. */
  epoch: string;
}

export class RecoveryOwnershipError extends Error {
  constructor(readonly code: "RECOVERY_OWNER_REVOKED" | "RECOVERY_DISPATCH_RESERVED" | "RECOVERY_PAYLOAD_CONFLICT" | "RECOVERY_WORK_RECONCILIATION_REQUIRED" | "RECOVERY_AUTHORITY_UNAVAILABLE", message: string = code) {
    super(message);
    this.name = "RecoveryOwnershipError";
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  throw new Error("Recovery evidence must be finite JSON data");
}

export function recoveryDigest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function validateOwner(owner: RecoveryOwner): void {
  if (!owner.databaseUrl || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(owner.domainId)
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(owner.stackId)
    || !/^[1-9][0-9]*$/.test(owner.epoch) || BigInt(owner.epoch) > 9_223_372_036_854_775_807n) {
    throw new Error("Incomplete or invalid replacement-stack authority configuration");
  }
}

export function recoveryOwnerFromEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): RecoveryOwner | null {
  const values = [env.FINNOR_RECOVERY_AUTHORITY_DATABASE_URL, env.FINNOR_RECOVERY_DOMAIN_ID,
    env.FINNOR_RECOVERY_STACK_ID, env.FINNOR_RECOVERY_EPOCH];
  if (values.every((value) => value === undefined) && env.FINNOR_RECOVERY_FENCE_REQUIRED !== "1") return null;
  const owner: RecoveryOwner = {
    databaseUrl: values[0] ?? "", domainId: values[1] ?? "", stackId: values[2] ?? "", epoch: values[3] ?? "",
  };
  validateOwner(owner);
  if (env.DATABASE_URL) {
    const app = new URL(env.DATABASE_URL), authority = new URL(owner.databaseUrl);
    if (app.hostname === authority.hostname && (app.port || "5432") === (authority.port || "5432")
      && app.pathname === authority.pathname) {
      throw new Error("Recovery authority must use a separate, non-restored database");
    }
  }
  return owner;
}

async function connect(databaseUrl: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000, application_name: "finnor-recovery-authority" });
  // An authority outage rejects its query and can also emit an idle connection
  // error while cleanup drains. Preserve the fail-closed rejection, not an
  // unrelated unhandled EventEmitter crash.
  client.on("error", () => undefined);
  try { await client.connect(); return client; }
  catch { await client.end().catch(() => undefined); throw new RecoveryOwnershipError("RECOVERY_AUTHORITY_UNAVAILABLE"); }
}

/** Administrative operation. Runtime workers must have no CREATE/owner-update
 * permission. Provision this once in an independently protected database. */
export async function initializeRecoveryAuthority(databaseUrl: string): Promise<void> {
  const client = await connect(databaseUrl);
  try {
    const appSchema = await client.query("SELECT 1 FROM pg_namespace WHERE nspname='finnor_os'");
    if (appSchema.rowCount) throw new Error("Refusing to place recovery authority in an application database");
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS finnor_recovery_authority;
      CREATE TABLE IF NOT EXISTS finnor_recovery_authority.owners (
        domain_id text PRIMARY KEY, stack_id text NOT NULL, epoch bigint NOT NULL CHECK(epoch>0),
        activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        traffic_enabled boolean NOT NULL DEFAULT false, readiness_digest text
      );
      CREATE TABLE IF NOT EXISTS finnor_recovery_authority.runtime_roles (
        role_name text PRIMARY KEY, domain_id text NOT NULL REFERENCES finnor_recovery_authority.owners(domain_id),
        stack_id text NOT NULL, epoch bigint NOT NULL
      );
      CREATE TABLE IF NOT EXISTS finnor_recovery_authority.job_guards (
        domain_id text NOT NULL REFERENCES finnor_recovery_authority.owners(domain_id),
        job_id uuid NOT NULL, payload_digest text NOT NULL, first_epoch bigint NOT NULL,
        current_token uuid NOT NULL, PRIMARY KEY(domain_id,job_id)
      );
      CREATE TABLE IF NOT EXISTS finnor_recovery_authority.work_guards (
        domain_id text NOT NULL REFERENCES finnor_recovery_authority.owners(domain_id),
        tenant_id uuid NOT NULL, work_id uuid NOT NULL, first_epoch bigint NOT NULL,
        PRIMARY KEY(domain_id,tenant_id,work_id)
      );
      CREATE TABLE IF NOT EXISTS finnor_recovery_authority.work_continuations (
        domain_id text NOT NULL, tenant_id uuid NOT NULL, work_id uuid NOT NULL,
        epoch bigint NOT NULL, dump_sha256 text NOT NULL, proof jsonb NOT NULL,
        verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(domain_id,tenant_id,work_id,epoch),
        FOREIGN KEY(domain_id,tenant_id,work_id) REFERENCES finnor_recovery_authority.work_guards(domain_id,tenant_id,work_id)
      );
      CREATE TABLE IF NOT EXISTS finnor_recovery_authority.dispatches (
        token uuid PRIMARY KEY, domain_id text NOT NULL, job_id uuid NOT NULL,
        tenant_id uuid, job_type text NOT NULL, workload_class text NOT NULL,
        delivery_id uuid NOT NULL, stack_id text NOT NULL, epoch bigint NOT NULL,
        payload_digest text NOT NULL, job_envelope jsonb NOT NULL,
        state text NOT NULL CHECK(state IN('admitted','completed','unknown','retryable')),
        admitted_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
        FOREIGN KEY(domain_id,job_id) REFERENCES finnor_recovery_authority.job_guards(domain_id,job_id)
      );
      CREATE TABLE IF NOT EXISTS finnor_recovery_authority.observations (
        id uuid PRIMARY KEY, domain_id text NOT NULL, job_id uuid NOT NULL,
        observing_stack_id text NOT NULL, observing_epoch bigint NOT NULL,
        disposition text NOT NULL CHECK(disposition IN('observed_complete','observed_absent','unknown')),
        evidence jsonb NOT NULL, evidence_digest text NOT NULL,
        observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        FOREIGN KEY(domain_id,job_id) REFERENCES finnor_recovery_authority.job_guards(domain_id,job_id)
      );
      CREATE TABLE IF NOT EXISTS finnor_recovery_authority.effect_guards (
        domain_id text NOT NULL REFERENCES finnor_recovery_authority.owners(domain_id),
        operation_key_digest text NOT NULL, binding_digest text NOT NULL,
        first_epoch bigint NOT NULL, stack_id text NOT NULL, operation_id uuid NOT NULL,
        PRIMARY KEY(domain_id,operation_key_digest)
      );
      CREATE TABLE IF NOT EXISTS finnor_recovery_authority.effect_dispatches (
        domain_id text NOT NULL, invocation_id uuid NOT NULL, operation_key_digest text NOT NULL,
        epoch bigint NOT NULL, stack_id text NOT NULL, metadata jsonb NOT NULL,
        admitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(domain_id,invocation_id),
        FOREIGN KEY(domain_id,operation_key_digest) REFERENCES finnor_recovery_authority.effect_guards(domain_id,operation_key_digest)
      );
      REVOKE ALL ON SCHEMA finnor_recovery_authority FROM PUBLIC;
      REVOKE ALL ON ALL TABLES IN SCHEMA finnor_recovery_authority FROM PUBLIC;
    `);
    // The login role is bound administratively to one immutable stack/epoch. It
    // cannot mint an epoch, delete history, or supply a successor identity in SQL.
    // The security-definer predicate can see that binding; runtime roles cannot.
    await client.query(`CREATE OR REPLACE FUNCTION finnor_recovery_authority.runtime_matches(
      requested_domain text, requested_stack text, requested_epoch bigint, require_current boolean)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
        SELECT EXISTS(SELECT 1 FROM finnor_recovery_authority.runtime_roles r
          JOIN finnor_recovery_authority.owners o ON o.domain_id=r.domain_id
          WHERE r.role_name=session_user AND r.domain_id=requested_domain
            AND (requested_stack IS NULL OR r.stack_id=requested_stack)
            AND (requested_epoch IS NULL OR r.epoch=requested_epoch)
            AND (NOT require_current OR (o.stack_id=r.stack_id AND o.epoch=r.epoch)))
      $fn$;
      REVOKE ALL ON FUNCTION finnor_recovery_authority.runtime_matches(text,text,bigint,boolean) FROM PUBLIC;`);
    const match = (domain = "domain_id", stack = "NULL", epoch = "NULL", current = false) =>
      `finnor_recovery_authority.runtime_matches(${domain},${stack},${epoch},${current})`;
    const policies: Array<[string, string, string, string | null]> = [
      ["owners", "SELECT", match(), null],
      // SELECT FOR SHARE needs an UPDATE privilege. The granted column and
      // WITH CHECK(false) permit locking but prohibit changing the owner row.
      ["owners", "UPDATE", match("domain_id", "stack_id", "epoch", true), "false"],
      ["job_guards", "SELECT", match(), null],
      ["job_guards", "INSERT", "", match("domain_id", "NULL", "first_epoch", true)],
      ["job_guards", "UPDATE", match("domain_id", "NULL", "first_epoch", true), match("domain_id", "NULL", "first_epoch", true)],
      ["work_guards", "SELECT", match(), null],
      ["work_guards", "INSERT", "", match("domain_id", "NULL", "first_epoch", true)],
      ["work_continuations", "SELECT", match(), null],
      ["dispatches", "SELECT", match(), null],
      ["dispatches", "INSERT", "", match("domain_id", "stack_id", "epoch", true)],
      ["dispatches", "UPDATE", match("domain_id", "stack_id", "epoch"), match("domain_id", "stack_id", "epoch")],
      ["observations", "SELECT", match(), null],
      ["observations", "INSERT", "", match("domain_id", "observing_stack_id", "observing_epoch", true)],
      ["effect_guards", "SELECT", match(), null],
      ["effect_guards", "INSERT", "", match("domain_id", "stack_id", "first_epoch", true)],
      ["effect_dispatches", "SELECT", match(), null],
      ["effect_dispatches", "INSERT", "", match("domain_id", "stack_id", "epoch", true)],
    ];
    for (const [table, command, using, check] of policies) {
      const policy = `recovery_runtime_${command.toLowerCase()}`;
      await client.query(`ALTER TABLE finnor_recovery_authority.${table} ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS ${policy} ON finnor_recovery_authority.${table};
        CREATE POLICY ${policy} ON finnor_recovery_authority.${table} FOR ${command}
        ${using ? `USING(${using})` : ""} ${check !== null ? `WITH CHECK(${check})` : ""}`);
    }
  } finally { await client.end(); }
}

/** Administrative provisioning. The returned URL is a credential: send it only
 * through ensureSecretsLoaded's managed-secret path, never a backup or report.
 * Runtime roles have neither ownership nor epoch/history deletion privileges. */
export async function provisionRecoveryWorkerRole(adminDatabaseUrl: string, owner: Omit<RecoveryOwner, "databaseUrl">,
  roleName: string, password: string): Promise<RecoveryOwner> {
  validateOwner({ ...owner, databaseUrl: adminDatabaseUrl });
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(roleName) || password.length < 20 || password.includes("\0")) {
    throw new Error("Recovery runtime needs a dedicated role and a strong managed credential");
  }
  const client = await connect(adminDatabaseUrl);
  try {
    await client.query("BEGIN");
    // Different recovery domains still GRANT against the same schema, function
    // and table ACL catalog rows. Their owner-row locks do not serialize those
    // updates: PostgreSQL can reject a concurrent GRANT with XX000 instead of
    // waiting. Serialize only administrative provisioning across this authority
    // database, before taking its domain lock. The transaction-scoped lock and
    // every CREATE ROLE/binding/GRANT are released or rolled back together.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('finnor_recovery_authority'),hashtext('runtime-role-acl-v1'))");
    await lockOwner(client, { ...owner, databaseUrl: adminDatabaseUrl });
    const quoted = await client.query<{password:string}>("SELECT quote_literal($1::text) AS password", [password]);
    await client.query(`CREATE ROLE "${roleName}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD ${quoted.rows[0]!.password}`);
    await client.query(`INSERT INTO finnor_recovery_authority.runtime_roles(role_name,domain_id,stack_id,epoch)
      VALUES($1,$2,$3,$4)`, [roleName, owner.domainId, owner.stackId, owner.epoch]);
    await client.query(`GRANT USAGE ON SCHEMA finnor_recovery_authority TO "${roleName}";
      GRANT EXECUTE ON FUNCTION finnor_recovery_authority.runtime_matches(text,text,bigint,boolean) TO "${roleName}";
      GRANT SELECT ON finnor_recovery_authority.owners,finnor_recovery_authority.job_guards,
        finnor_recovery_authority.work_guards,finnor_recovery_authority.dispatches,
        finnor_recovery_authority.work_continuations,
        finnor_recovery_authority.observations,finnor_recovery_authority.effect_guards,
        finnor_recovery_authority.effect_dispatches TO "${roleName}";
      GRANT UPDATE(traffic_enabled) ON finnor_recovery_authority.owners TO "${roleName}";
      GRANT INSERT ON finnor_recovery_authority.job_guards,finnor_recovery_authority.work_guards,
        finnor_recovery_authority.dispatches,finnor_recovery_authority.observations,
        finnor_recovery_authority.effect_guards,finnor_recovery_authority.effect_dispatches TO "${roleName}";
      GRANT UPDATE(current_token) ON finnor_recovery_authority.job_guards TO "${roleName}";
      GRANT UPDATE(state,finished_at) ON finnor_recovery_authority.dispatches TO "${roleName}";`);
    await client.query("COMMIT");
    const url = new URL(adminDatabaseUrl); url.username = roleName; url.password = password;
    return { ...owner, databaseUrl: url.toString() };
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { await client.end(); }
}

/** CAS takeover. A loss declaration cannot silently overwrite another takeover.
 * The original worker gets no authority to activate or advance this row. */
export async function activateRecoveryOwner(databaseUrl: string, domainId: string, stackId: string,
  expectedEpoch: string | null): Promise<RecoveryOwner> {
  const nextEpoch = expectedEpoch === null ? "1" : String(BigInt(expectedEpoch) + 1n);
  const owner = { databaseUrl, domainId, stackId, epoch: nextEpoch };
  validateOwner(owner);
  const client = await connect(databaseUrl);
  try {
    await client.query("BEGIN");
    const changed = expectedEpoch === null
      ? await client.query(`INSERT INTO finnor_recovery_authority.owners(domain_id,stack_id,epoch)
          VALUES($1,$2,1) ON CONFLICT DO NOTHING RETURNING epoch`, [domainId, stackId])
      : await client.query(`UPDATE finnor_recovery_authority.owners SET stack_id=$2,epoch=$3,
          activated_at=clock_timestamp(),traffic_enabled=false,readiness_digest=NULL
          WHERE domain_id=$1 AND epoch=$4 RETURNING epoch`, [domainId, stackId, nextEpoch, expectedEpoch]);
    if (changed.rowCount !== 1) throw new RecoveryOwnershipError("RECOVERY_OWNER_REVOKED", "Recovery takeover expected a different epoch");
    await client.query(`UPDATE finnor_recovery_authority.dispatches SET state='unknown'
      WHERE domain_id=$1 AND epoch<$2 AND state IN('admitted','retryable')`, [domainId, nextEpoch]);
    await client.query("COMMIT");
    return owner;
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { await client.end(); }
}

async function lockOwner(client: pg.Client, owner: RecoveryOwner): Promise<void> {
  validateOwner(owner);
  // Shared row lock permits unrelated admissions concurrently; takeover's UPDATE
  // waits until each reservation commits before publishing the next epoch.
  const result = await client.query(`SELECT 1 FROM finnor_recovery_authority.owners
    WHERE domain_id=$1 AND stack_id=$2 AND epoch=$3 FOR SHARE`, [owner.domainId, owner.stackId, owner.epoch]);
  if (result.rowCount !== 1) throw new RecoveryOwnershipError("RECOVERY_OWNER_REVOKED");
}

export async function assertRecoveryOwner(owner: RecoveryOwner): Promise<void> {
  validateOwner(owner);
  const client = await connect(owner.databaseUrl);
  try { await lockOwner(client, owner); }
  finally { await client.end(); }
}

export interface RecoveryDispatchInput {
  jobId: string; tenantId: string | null; jobType: string; workloadClass: string;
  deliveryId: string; protocolVersion: number; payload: Record<string, unknown>;
  /** Required for native queue admissions: payload::text from the same database
   * claim that supplied payload. PostgreSQL JSONB numbers can exceed JS Number
   * precision, so reserializing the parsed object is not an exact binding.
   * Optional only for compatibility with non-native synthetic callers; their
   * historical reservations cannot authorize a restored Work continuation. */
  exactPayloadJson?: string;
  /** Resolved through canonical tenant-scoped records, never a new Work identity
   * invented solely for a recovery attempt. */
  workIds?: string[];
  /** Exact accepted-at, run-at and any native obligation deadline text. */
  schedule?: Record<string, unknown>;
}
export interface RecoveryDispatchReservation { owner: RecoveryOwner; jobId: string; token: string }

export async function reserveRecoveryDispatch(owner: RecoveryOwner, input: RecoveryDispatchInput): Promise<RecoveryDispatchReservation> {
  if (input.exactPayloadJson !== undefined) {
    try {
      if (typeof input.exactPayloadJson !== "string"
        || recoveryDigest(JSON.parse(input.exactPayloadJson)) !== recoveryDigest(input.payload)) {
        throw new Error("Parsed payload does not match its exact database representation");
      }
    } catch {
      throw new RecoveryOwnershipError("RECOVERY_PAYLOAD_CONFLICT");
    }
  }
  const digest = recoveryDigest({ jobId: input.jobId, tenantId: input.tenantId,
    jobType: input.jobType, workloadClass: input.workloadClass, protocolVersion: input.protocolVersion,
    payload: input.payload, workIds: [...new Set(input.workIds ?? [])].sort(),
    ...(input.exactPayloadJson === undefined ? {} : { exactPayloadJson: input.exactPayloadJson }) });
  const token = randomUUID();
  const client = await connect(owner.databaseUrl);
  try {
    await client.query("BEGIN");
    await lockOwner(client, owner);
    await reserveWorkScopes(client, owner, input.tenantId, input.workIds ?? []);
    const inserted = await client.query(`INSERT INTO finnor_recovery_authority.job_guards
      (domain_id,job_id,payload_digest,first_epoch,current_token) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT DO NOTHING RETURNING job_id`, [owner.domainId, input.jobId, digest, owner.epoch, token]);
    if (inserted.rowCount !== 1) {
      const existing = await client.query<{payload_digest:string; first_epoch:string; state:string; stack_id:string; epoch:string}>(`
        SELECT g.payload_digest,g.first_epoch::text,d.state,d.stack_id,d.epoch::text
        FROM finnor_recovery_authority.job_guards g
        JOIN finnor_recovery_authority.dispatches d ON d.token=g.current_token
        WHERE g.domain_id=$1 AND g.job_id=$2`, [owner.domainId, input.jobId]);
      const row = existing.rows[0];
      if (row?.payload_digest !== digest) throw new RecoveryOwnershipError("RECOVERY_PAYLOAD_CONFLICT");
      // Preserve existing safe retry semantics only inside the SAME surviving
      // application timeline, after its failure was durably recorded. A copied
      // database cannot establish that fact about a prior epoch.
      if (row.first_epoch !== owner.epoch || row.epoch !== owner.epoch || row.stack_id !== owner.stackId || row.state !== "retryable") {
        throw new RecoveryOwnershipError("RECOVERY_DISPATCH_RESERVED");
      }
      // Old-epoch guards are deliberately not updatable by the new runtime
      // role. Read their immutable binding before acquiring an update lock, or
      // RLS would hide them and misreport a payload conflict. For a same-epoch
      // retry, lock first and then re-read its current delivery in a fresh SQL
      // snapshot so two retries cannot both reuse the same retryable state.
      const locked = await client.query<{current_token:string}>(`SELECT current_token
        FROM finnor_recovery_authority.job_guards WHERE domain_id=$1 AND job_id=$2 FOR UPDATE`,
      [owner.domainId, input.jobId]);
      const current = locked.rows[0] && await client.query<{state:string}>(`SELECT state
        FROM finnor_recovery_authority.dispatches WHERE token=$1`, [locked.rows[0].current_token]);
      if (current?.rows[0]?.state !== "retryable") throw new RecoveryOwnershipError("RECOVERY_DISPATCH_RESERVED");
      await client.query(`UPDATE finnor_recovery_authority.job_guards SET current_token=$3
        WHERE domain_id=$1 AND job_id=$2`, [owner.domainId, input.jobId, token]);
    }
    await client.query(`INSERT INTO finnor_recovery_authority.dispatches
      (token,domain_id,job_id,tenant_id,job_type,workload_class,delivery_id,stack_id,epoch,payload_digest,job_envelope,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'admitted')`,
    [token, owner.domainId, input.jobId, input.tenantId, input.jobType, input.workloadClass,
      input.deliveryId, owner.stackId, owner.epoch, digest, JSON.stringify(input)]);
    await client.query("COMMIT");
    return { owner, jobId: input.jobId, token };
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { await client.end(); }
}

async function reserveWorkScopes(client: pg.Client, owner: RecoveryOwner, tenantId: string | null, workIds: string[]): Promise<void> {
  if (workIds.length && !tenantId) throw new Error("Recovery Work scope requires tenant identity");
  for (const workId of [...new Set(workIds)].sort()) {
    const result = await client.query(`INSERT INTO finnor_recovery_authority.work_guards(domain_id,tenant_id,work_id,first_epoch)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING work_id`, [owner.domainId, tenantId, workId, owner.epoch]);
    if (result.rowCount === 0) {
      const prior = await client.query<{first_epoch:string}>(`SELECT first_epoch::text FROM finnor_recovery_authority.work_guards
        WHERE domain_id=$1 AND tenant_id=$2 AND work_id=$3`, [owner.domainId, tenantId, workId]);
      if (prior.rows[0]?.first_epoch !== owner.epoch) {
        const certified = await client.query(`SELECT 1 FROM finnor_recovery_authority.work_continuations
          WHERE domain_id=$1 AND tenant_id=$2 AND work_id=$3 AND epoch=$4`,
        [owner.domainId, tenantId, workId, owner.epoch]);
        if (certified.rowCount !== 1) throw new RecoveryOwnershipError("RECOVERY_WORK_RECONCILIATION_REQUIRED");
      }
    }
  }
}

/** Narrow administrative continuation from a verified exact cut. It neither
 * releases old job/effect keys nor treats an operator assertion or absent
 * provider readback as completion. Run with workers and ingress still closed.
 * trustedDumpSha256 comes from the independently protected bundle manifest. */
export async function authorizeRecoveredWorkContinuations(owner: RecoveryOwner, replacementDatabaseUrl: string,
  dump: ExactDatabaseDump, trustedDumpSha256: string,
  works: ReadonlyArray<{tenantId:string;workId:string}>): Promise<{dumpSha256:string;authorizedWorks:number}> {
  const { verifyDatabaseDump, verifyRestoredDatabase } = await import("./backup.js");
  verifyDatabaseDump(dump);
  if (dump.sha256 !== trustedDumpSha256 || !/^[a-f0-9]{64}$/.test(trustedDumpSha256)) {
    throw new Error("Recovery continuation must match the protected recovery-point digest");
  }
  const client = await connect(owner.databaseUrl);
  try {
    await client.query("BEGIN");
    const ownerRow = await client.query<{traffic_enabled:boolean}>(`SELECT traffic_enabled
      FROM finnor_recovery_authority.owners WHERE domain_id=$1 AND stack_id=$2 AND epoch=$3 FOR UPDATE`,
    [owner.domainId, owner.stackId, owner.epoch]);
    if (ownerRow.rowCount !== 1) throw new RecoveryOwnershipError("RECOVERY_OWNER_REVOKED");
    if (ownerRow.rows[0]!.traffic_enabled) throw new Error("Verify recovery continuations before opening traffic");
    // Holding the owner row excludes every new job/effect admission and takeover
    // during the exact restored-state check and continuation certification.
    await verifyRestoredDatabase(replacementDatabaseUrl, dump);
    let authorizedWorks = 0;
    const unique = new Map(works.map((work) => [`${work.tenantId}:${work.workId}`, work]));
    for (const work of [...unique.values()].sort((a, b) => `${a.tenantId}:${a.workId}`.localeCompare(`${b.tenantId}:${b.workId}`))) {
      if (!(dump.tables.works ?? []).some((row) => row.id === work.workId && row.tenant_id === work.tenantId)) {
        throw new Error("Recovery Work is absent from the exact restored point");
      }
      const admissions = await client.query<{job_id:string;delivery_id:string;state:string;epoch:string;job_envelope:RecoveryDispatchInput}>(`
        SELECT job_id,delivery_id,state,epoch::text,job_envelope FROM finnor_recovery_authority.dispatches
        WHERE domain_id=$1 AND tenant_id=$2 AND job_envelope->'workIds' ? $3 ORDER BY admitted_at,token`,
      [owner.domainId, work.tenantId, work.workId]);
      const effects = await client.query<{epoch:string;metadata:RecoveryEffectInput}>(`SELECT epoch::text,metadata
        FROM finnor_recovery_authority.effect_dispatches WHERE domain_id=$1
          AND metadata->>'tenantId'=$2 AND metadata->>'workId'=$3 ORDER BY admitted_at,invocation_id`,
      [owner.domainId, work.tenantId, work.workId]);
      if (!admissions.rowCount && !effects.rowCount) throw new Error("Recovery continuation has no protected prior Work admission");
      for (const admission of admissions.rows) {
        const job = (dump.tables.jobs ?? []).find((row) => row.id === admission.job_id && row.tenant_id === work.tenantId);
        const delivery = (dump.tables.job_delivery_attempts ?? []).find((row) => row.id === admission.delivery_id
          && row.job_id === admission.job_id && row.tenant_id === work.tenantId);
        const envelope = admission.job_envelope;
        if (BigInt(admission.epoch) >= BigInt(owner.epoch) || admission.state !== "completed"
          || !job || job.status !== "completed" || !job.completed_at
          || !delivery || delivery.outcome !== "completed" || !delivery.finished_at
          || job.type !== envelope.jobType || job.protocol_version !== String(envelope.protocolVersion)
          || job.workload_class !== envelope.workloadClass || !job.payload
          || typeof envelope.exactPayloadJson !== "string" || job.payload !== envelope.exactPayloadJson) {
          throw new Error("Recovery Work has an incomplete, uncertain, or post-cut job delivery");
        }
      }
      for (const effect of effects.rows) {
        const metadata = effect.metadata;
        const operation = (dump.tables.external_operations ?? []).find((row) => row.id === metadata.operationId && row.tenant_id === work.tenantId);
        const attempt = (dump.tables.provider_operation_attempts ?? []).find((row) => row.id === metadata.attemptId
          && row.external_operation_id === metadata.operationId && row.tenant_id === work.tenantId);
        const invocation = (dump.tables.provider_invocations ?? []).find((row) => row.id === metadata.invocationId
          && row.provider_operation_attempt_id === metadata.attemptId && row.tenant_id === work.tenantId);
        if (BigInt(effect.epoch) >= BigInt(owner.epoch) || !operation || !attempt || !invocation
          || operation.status !== "succeeded" || operation.verification_status !== "verified"
          || !operation.external_observed_at || !operation.observation
          || invocation.outcome !== "provider_acknowledged" || !invocation.provider_acknowledged_at
          || operation.owner_type !== metadata.ownerType || operation.owner_key !== metadata.ownerKey
          || operation.operation_key !== metadata.operationKey || operation.request_hash !== metadata.requestHash
          || operation.provider !== metadata.provider || operation.integration_id !== metadata.integrationId
          || operation.target_key !== metadata.targetKey) {
          throw new Error("Recovery Work has an effect absent from the cut or lacking independent verification");
        }
      }
      const certified = await client.query(`INSERT INTO finnor_recovery_authority.work_continuations
        (domain_id,tenant_id,work_id,epoch,dump_sha256,proof) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT DO NOTHING RETURNING work_id`, [owner.domainId, work.tenantId, work.workId, owner.epoch, dump.sha256,
        JSON.stringify({ jobDeliveries: admissions.rows.map((row) => row.delivery_id),
          providerInvocations: effects.rows.map((row) => row.metadata.invocationId),
          snapshot: dump.recoveryPoint.snapshot, capturedAt: dump.recoveryPoint.capturedAt })]);
      if (certified.rowCount !== 1) {
        const previous = await client.query<{dump_sha256:string}>(`SELECT dump_sha256 FROM finnor_recovery_authority.work_continuations
          WHERE domain_id=$1 AND tenant_id=$2 AND work_id=$3 AND epoch=$4`, [owner.domainId, work.tenantId, work.workId, owner.epoch]);
        if (previous.rows[0]?.dump_sha256 !== dump.sha256) throw new Error("Recovery Work already has a different certified recovery point");
      }
      authorizedWorks++;
    }
    await client.query("COMMIT");
    return { dumpSha256: dump.sha256, authorizedWorks };
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { await client.end(); }
}

export interface RecoveryEffectInput {
  tenantId: string; workId: string | null; ownerType: string; ownerKey: string; operationKey: string;
  operationId: string; invocationId: string; attemptId: string; requestHash: string;
  provider: string | null; integrationId: string | null; targetKey: string | null;
  providerIdempotencyKey: string | null; providerIdempotencyScope: string | null;
  providerIdempotencyExpiresAt: string | null;
}

/** Final provider boundary, under the existing logical-operation row lock and
 * after its current authority/retry checks. A new random job/attempt/operation id
 * cannot bypass an old semantic key or an unresolved Work ancestor. */
export async function reserveRecoveryEffect(owner: RecoveryOwner, input: RecoveryEffectInput): Promise<void> {
  const key = recoveryDigest({ tenantId: input.tenantId, ownerType: input.ownerType,
    ownerKey: input.ownerKey, operationKey: input.operationKey });
  const binding = recoveryDigest({ requestHash: input.requestHash, provider: input.provider,
    integrationId: input.integrationId, targetKey: input.targetKey });
  const client = await connect(owner.databaseUrl);
  try {
    await client.query("BEGIN");
    await lockOwner(client, owner);
    await reserveWorkScopes(client, owner, input.tenantId, input.workId ? [input.workId] : []);
    const inserted = await client.query(`INSERT INTO finnor_recovery_authority.effect_guards
      (domain_id,operation_key_digest,binding_digest,first_epoch,stack_id,operation_id)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING operation_key_digest`,
    [owner.domainId, key, binding, owner.epoch, owner.stackId, input.operationId]);
    if (inserted.rowCount === 0) {
      const prior = await client.query<{binding_digest:string; first_epoch:string; stack_id:string; operation_id:string}>(`
        SELECT binding_digest,first_epoch::text,stack_id,operation_id FROM finnor_recovery_authority.effect_guards
        WHERE domain_id=$1 AND operation_key_digest=$2`, [owner.domainId, key]);
      const row = prior.rows[0];
      if (row?.binding_digest !== binding) throw new RecoveryOwnershipError("RECOVERY_PAYLOAD_CONFLICT");
      if (row.first_epoch !== owner.epoch || row.stack_id !== owner.stackId || row.operation_id !== input.operationId) {
        throw new RecoveryOwnershipError("RECOVERY_DISPATCH_RESERVED");
      }
      // Repeated physical invocations in a surviving epoch still rely on the
      // canonical provider protocol's idempotency/absence checks. This authority
      // never independently authorizes a retry or refreshes a provider TTL.
    }
    const admission = await client.query(`INSERT INTO finnor_recovery_authority.effect_dispatches
      (domain_id,invocation_id,operation_key_digest,epoch,stack_id,metadata) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT DO NOTHING RETURNING invocation_id`,
    [owner.domainId, input.invocationId, key, owner.epoch, owner.stackId, JSON.stringify(input)]);
    if (admission.rowCount !== 1) throw new RecoveryOwnershipError("RECOVERY_DISPATCH_RESERVED");
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { await client.end(); }
}

export async function getRecoveryEffects(owner: RecoveryOwner): Promise<Record<string, unknown>[]> {
  await assertRecoveryOwner(owner);
  const client = await connect(owner.databaseUrl);
  try { return (await client.query(`SELECT * FROM finnor_recovery_authority.effect_dispatches
    WHERE domain_id=$1 ORDER BY admitted_at,invocation_id`, [owner.domainId])).rows; }
  finally { await client.end(); }
}

/** Call only AFTER the application outcome commits. Completion is a worker
 * acknowledgement, not independent verification. Old owners may append outcome
 * evidence, but can never create a retry permit after takeover. */
export async function finishRecoveryDispatch(reservation: RecoveryDispatchReservation,
  state: "completed" | "unknown" | "retryable"): Promise<void> {
  const { owner } = reservation, client = await connect(owner.databaseUrl);
  try {
    await client.query("BEGIN");
    if (state === "retryable") await lockOwner(client, owner);
    const updated = await client.query(`UPDATE finnor_recovery_authority.dispatches SET state=$5,finished_at=clock_timestamp()
      WHERE token=$1 AND domain_id=$2 AND job_id=$3 AND stack_id=$4 AND epoch=$6
        AND state IN('admitted','unknown') RETURNING token`,
    [reservation.token, owner.domainId, reservation.jobId, owner.stackId, state, owner.epoch]);
    if (updated.rowCount !== 1) throw new RecoveryOwnershipError("RECOVERY_DISPATCH_RESERVED");
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { await client.end(); }
}

export interface RecoveryReadback {
  disposition: "observed_complete" | "observed_absent" | "unknown";
  sourceSystem: string;
  sourceRef: string;
  /** Separately observed provider/owning-system facts. Never dispatch arguments
   * or the original worker acknowledgement presented as verification. */
  evidence: Record<string, unknown>;
}

export async function reconcileRecoveryDispatch(owner: RecoveryOwner, jobId: string,
  readback: () => Promise<RecoveryReadback>): Promise<{id:string; evidenceDigest:string; disposition:RecoveryReadback["disposition"]}> {
  await assertRecoveryOwner(owner);
  const observation = await readback();
  if (!["observed_complete", "observed_absent", "unknown"].includes(observation.disposition)
    || !observation.sourceSystem.trim() || !observation.sourceRef.trim()) throw new Error("Independent recovery readback needs its source identity");
  const evidenceDigest = recoveryDigest(observation), id = randomUUID();
  const client = await connect(owner.databaseUrl);
  try {
    await client.query("BEGIN");
    await lockOwner(client, owner);
    await client.query(`INSERT INTO finnor_recovery_authority.observations
      (id,domain_id,job_id,observing_stack_id,observing_epoch,disposition,evidence,evidence_digest)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, owner.domainId, jobId, owner.stackId, owner.epoch, observation.disposition, JSON.stringify(observation), evidenceDigest]);
    // Even an absent result cannot release the old admission: an old process may
    // still resume after this read. Provider-enforced idempotency or proven egress
    // revocation needs a separate exact continuation protocol.
    await client.query("COMMIT");
    return { id, evidenceDigest, disposition: observation.disposition };
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { await client.end(); }
}

export async function getRecoveryDispatches(owner: RecoveryOwner): Promise<Record<string, unknown>[]> {
  await assertRecoveryOwner(owner);
  const client = await connect(owner.databaseUrl);
  try {
    const result = await client.query(`SELECT d.*,COALESCE((SELECT jsonb_agg(o ORDER BY o.observed_at,o.id)
      FROM finnor_recovery_authority.observations o WHERE o.domain_id=d.domain_id AND o.job_id=d.job_id),'[]'::jsonb) AS observations
      FROM finnor_recovery_authority.dispatches d WHERE d.domain_id=$1 ORDER BY d.admitted_at,d.token`, [owner.domainId]);
    return result.rows;
  } finally { await client.end(); }
}

/** Administrative traffic switch. Caller must supply the digest of the complete
 * verification report; this switch is evidence storage, not a reverse proxy. */
export async function openRecoveryTraffic(owner: RecoveryOwner, readinessDigest: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(readinessDigest)) throw new Error("Traffic opening requires a verified readiness report digest");
  const client = await connect(owner.databaseUrl);
  try {
    const opened = await client.query(`UPDATE finnor_recovery_authority.owners SET traffic_enabled=true,readiness_digest=$4
      WHERE domain_id=$1 AND stack_id=$2 AND epoch=$3 RETURNING domain_id`, [owner.domainId, owner.stackId, owner.epoch, readinessDigest]);
    if (opened.rowCount !== 1) throw new RecoveryOwnershipError("RECOVERY_OWNER_REVOKED");
  } finally { await client.end(); }
}
