import type { Pool, PoolClient } from "pg";

export interface ExecutionAuth {
  readonly auth: { readonly tenantId: string; readonly userId: string };
}

export class ExecutionRejected extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export function requireExecution(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new ExecutionRejected(reason);
}

export const key = (...parts: string[]): string => JSON.stringify(parts);
export const units = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

// Install with the migration/owner role. Grant only DML to the dedicated broker role.
export const executionStoreDDL = `
  CREATE TABLE IF NOT EXISTS finnor_os.execution_broker_tenants (
    tenant_id text PRIMARY KEY
  );
  CREATE TABLE IF NOT EXISTS finnor_os.execution_broker_records (
    tenant_id text NOT NULL REFERENCES finnor_os.execution_broker_tenants,
    namespace text NOT NULL,
    key text NOT NULL,
    body jsonb NOT NULL,
    PRIMARY KEY (tenant_id, namespace, key)
  );
`;

export class ExecutionTransaction {
  constructor(readonly client: PoolClient, readonly tenantId: string) {}

  async get<T>(namespace: string, id: string): Promise<T | undefined> {
    const result = await this.client.query<{ body: T }>(
      "SELECT body FROM finnor_os.execution_broker_records WHERE tenant_id=$1 AND namespace=$2 AND key=$3",
      [this.tenantId, namespace, id]);
    return result.rows[0]?.body;
  }

  async list<T>(namespace: string): Promise<readonly [string, T][]> {
    const result = await this.client.query<{ key: string; body: T }>(
      'SELECT key, body FROM finnor_os.execution_broker_records WHERE tenant_id=$1 AND namespace=$2 ORDER BY key COLLATE "C"',
      [this.tenantId, namespace]);
    return result.rows.map(row => [row.key, row.body]);
  }

  async put<T>(namespace: string, id: string, body: T): Promise<void> {
    await this.client.query(
      `INSERT INTO finnor_os.execution_broker_records (tenant_id, namespace, key, body) VALUES ($1,$2,$3,$4)
       ON CONFLICT (tenant_id, namespace, key) DO UPDATE SET body=excluded.body`,
      [this.tenantId, namespace, id, JSON.stringify(body)]);
  }
}

export class PostgresExecutionStore {
  constructor(private readonly pool: Pool) {}

  async inspect<T>(context: ExecutionAuth, run: (tx: ExecutionTransaction) => Promise<T>): Promise<T> {
    const tenant = context.auth.tenantId;
    requireExecution(tenant && context.auth.userId, "AUTH_CONTEXT_REQUIRED");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await run(new ExecutionTransaction(client, tenant));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async transact<T>(context: ExecutionAuth, run: (tx: ExecutionTransaction) => Promise<T>): Promise<T> {
    const tenant = context.auth.tenantId;
    requireExecution(tenant && context.auth.userId, "AUTH_CONTEXT_REQUIRED");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL synchronous_commit = on");
      await client.query("INSERT INTO finnor_os.execution_broker_tenants VALUES ($1) ON CONFLICT DO NOTHING", [tenant]);
      await client.query("SELECT 1 FROM finnor_os.execution_broker_tenants WHERE tenant_id=$1 FOR UPDATE", [tenant]);
      const result = await run(new ExecutionTransaction(client, tenant));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
