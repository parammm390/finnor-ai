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

/** Materialize a fresh instance on first use, including reflection, mutation
 * and freeze. The proxy target owns its descriptors once initialized. */
export function lazyObject<T extends object>(create: () => T): T {
  const target = {} as T;
  let initialized = false;
  const hydrate = () => {
    if (!initialized) {
      const value = create();
      Object.setPrototypeOf(target, Object.getPrototypeOf(value));
      Object.defineProperties(target, Object.getOwnPropertyDescriptors(value));
      initialized = true;
    }
    return target;
  };
  return new Proxy(target, {
    get: (_target, key, receiver) => Reflect.get(hydrate(), key, receiver),
    set: (_target, key, value, receiver) => Reflect.set(hydrate(), key, value, receiver),
    has: (_target, key) => Reflect.has(hydrate(), key),
    ownKeys: () => Reflect.ownKeys(hydrate()),
    getOwnPropertyDescriptor: (_target, key) => Reflect.getOwnPropertyDescriptor(hydrate(), key),
    defineProperty: (_target, key, descriptor) => Reflect.defineProperty(hydrate(), key, descriptor),
    deleteProperty: (_target, key) => Reflect.deleteProperty(hydrate(), key),
    getPrototypeOf: () => Reflect.getPrototypeOf(hydrate()),
    setPrototypeOf: (_target, prototype) => Reflect.setPrototypeOf(hydrate(), prototype),
    isExtensible: () => Reflect.isExtensible(hydrate()),
    preventExtensions: () => Reflect.preventExtensions(hydrate()),
  });
}

function localModel(source: ReturnType<typeof compile>) {
  const local: Record<string, (typeof source.entries)[number][1]> = {};
  for (const [key, row] of source.entries) {
    // These containers used to belong to one drizzle() instance; preserve that
    // behavior, including callers that inspect, mutate, freeze or enumerate them.
    local[key] = { ...row, primaryKey: [...row.primaryKey], relations: {} };
  }
  return { fullSchema: schema, schema: local as Tables, tableNamesMap: { ...source.tableNamesMap } };
}

export function scopedSchemaDb<T extends NodePgClient>(client: T): NodePgDatabase<typeof schema> {
  const source = definition ??= compile();
  if (!source.ordinary) return drizzle(client, { schema });
  // SQL builders only need a dialect and session. Defer the per-table
  // dictionaries and all relational builders until a relational operation,
  // nested transaction or inspection actually uses them. Both views must
  // retain the exact same session and mutable, transaction-local metadata.
  const model = lazyObject(() => localModel(source));
  const dialect = new PgDialect();
  const session = new NodePgDriver(client, dialect).createSession(model);
  const db = new NodePgDatabase<typeof schema>(dialect, session, undefined);
  let relational: typeof db | undefined;
  const relations = () => relational ??= new NodePgDatabase<typeof schema>(dialect, session, model);
  Object.assign(db, {
    _: lazyObject(() => relations()._),
    query: lazyObject(() => relations().query),
    $client: client,
    $cache: undefined,
  });
  return db;
}
