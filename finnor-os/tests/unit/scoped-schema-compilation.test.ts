import { describe, it, expect } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import * as schema from "../../packages/db/schema";
import { scopedSchemaDb } from "../../packages/db/scoped-schema";
import { transactionClient, transactionDb } from "../../packages/db";

describe("scoped schema compilation", () => {
  it("keeps relational and ordinary builders on their original session after delayed use", async () => {
    const calls: string[][] = [[], []];
    const databases = calls.map(log => transactionDb({
      query: async (q: { text: string }) => { log.push(q.text); return { rows: [] }; },
    } as unknown as pg.PoolClient));
    const a = databases[0]!, b = databases[1]!;
    const ordinary = a.select({ id: schema.users.id }).from(schema.users);
    const relational = b.query.users.findFirst();
    Object.freeze(a);
    Object.freeze(a.query);
    Object.freeze(b._.schema);
    await ordinary;
    await relational;
    expect(calls[0]).toEqual([ordinary.toSQL().sql]);
    expect(calls[1]).toEqual([relational.toSQL().sql]);
    expect(a._.session).not.toBe(b._.session);
    expect(a.query.users).not.toBe(b.query.users);
    expect(a.query.users.findFirst().toSQL()).toEqual(relational.toSQL());
    expect(Object.isFrozen(b.query)).toBe(false);
    expect(Object.isFrozen(a._.schema)).toBe(false);
  });

  it("preserves canonical full descriptors and relational SQL on separate clients", async () => {
    const calls: string[][]=[[],[]];
    const clients=calls.map(log=>({query:async(q:{text:string}|string)=>{log.push(typeof q==="string"?q:q.text);return {rows:[]};}} as unknown as pg.PoolClient));
    const stock=drizzle(clients[0]!,{schema}), fast=scopedSchemaDb(clients[1]!);
    expect(Object.keys(fast.query)).toEqual(Object.keys(stock.query));
    expect(Object.keys(fast._.schema!)).toEqual(Object.keys(stock._.schema!));
    expect(fast._.tableNamesMap).toEqual(stock._.tableNamesMap);
    for(const key of Object.keys(stock._.schema!) as (keyof NonNullable<typeof stock._.schema>)[]) {
      const a=stock._.schema![key], b=fast._.schema![key];
      expect(b.tsName).toBe(a.tsName);expect(b.dbName).toBe(a.dbName);
      expect(b.columns).toBe(a.columns);expect(b.primaryKey).toEqual(a.primaryKey);expect(b.relations).toEqual(a.relations);
    }
    expect(fast.query.users.findFirst().toSQL()).toEqual(stock.query.users.findFirst().toSQL());
    const bindings=clients.map(transactionDb);
    for(const [i,db] of bindings.entries()) {
      expect(transactionClient(db)).toBe(clients[i]);
      expect(Reflect.ownKeys(db)).toEqual(Reflect.ownKeys(stock));
      Object.freeze(db);
      await db.select({id:schema.users.id}).from(schema.users).limit(1);
      await db.query.users.findMany({limit:1});
    }
    expect(calls[0]).toEqual(calls[1]);expect(calls[0]).toHaveLength(2);
    const a=bindings[0]!._.schema!.users,b=bindings[1]!._.schema!.users;
    expect(a).not.toBe(b);expect(a.primaryKey).not.toBe(b.primaryKey);expect(a.relations).not.toBe(b.relations);
    expect(bindings[0]!._.tableNamesMap).not.toBe(bindings[1]!._.tableNamesMap);
  });
});
