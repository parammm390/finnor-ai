// Static SQL schema compilation only. Never retain a client, session, ORM,
// query builder, row, result, authority, principal, transaction or Work here.
import { createTableRelationsHelpers, extractTablesRelationalConfig, type ExtractTablesWithRelations } from "drizzle-orm";
import { NodePgDatabase, NodePgDriver, drizzle, type NodePgClient } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import * as schema from "./schema";

type Tables = ExtractTablesWithRelations<typeof schema>;
function compile() {
  // The authoritative schema module is a static per-build import. Each entry's
  // columns and the full schema already have module lifetime in stock Drizzle.
  const { tables, tableNamesMap } = extractTablesRelationalConfig(schema, createTableRelationsHelpers);
  const entries = Object.entries(tables);
  // If a future schema defines user relation callbacks, the unmodified factory
  // reconstructs their objects. We don't assume they are immutable or cloneable.
  return { entries, tableNamesMap, ordinary: entries.every(([, row]) => Object.keys(row.relations).length === 0) };
}
let definition: ReturnType<typeof compile> | undefined;
export function scopedSchemaDb<T extends NodePgClient>(client: T): NodePgDatabase<typeof schema> {
  const source = definition ??= compile();
  if (!source.ordinary) return drizzle(client, { schema });
  const local: Record<string, (typeof source.entries)[number][1]> = {};
  for (const [key, row] of source.entries) {
    // These containers used to belong to one drizzle() instance; preserve that
    // behavior, including callers that inspect, mutate, freeze or enumerate them.
    local[key] = { ...row, primaryKey: [...row.primaryKey], relations: {} };
  }
  const model = { fullSchema: schema, schema: local as Tables, tableNamesMap: { ...source.tableNamesMap } };
  const dialect = new PgDialect();
  const session = new NodePgDriver(client, dialect).createSession(model);
  const db = new NodePgDatabase<typeof schema>(dialect, session, model);
  // Match the installed node-postgres driver's default (no result cache).
  Object.assign(db, { $client: client, $cache: undefined });
  return db;
}
