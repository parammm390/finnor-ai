import { readdirSync, readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../../packages/db/migrations-bundle";
import { CURRENT_MIGRATION_HEAD } from "../../packages/db/migration-head";
import { migrationDependencies, orderMigrationNames } from "../../packages/db/migration-order";

const directory = new URL("../../packages/db/migrations/", import.meta.url);
const names = readdirSync(directory).filter(name => name.endsWith(".sql")).sort();
const edges = Object.entries(migrationDependencies).flatMap(([child, parents]) => parents.map(parent => ({ child, parent })));

describe("migration history across disk and serverless deployments", () => {
  // Regression: 1d5c45bc 587ccfa0 99dcf9d6 7f128c49 120d1063 ac4df669 c5a4e2fc
  it("ships each SQL file exactly once with its original bytes and orders every prerequisite before its dependent", () => {
    const bundled = MIGRATIONS.map(row => row.name);
    expect([...bundled].sort()).toEqual(names);
    expect(bundled.at(-1)).toBe(CURRENT_MIGRATION_HEAD);
    for (const row of MIGRATIONS) expect(row.sql, row.name).toBe(readFileSync(new URL(row.name, directory), "utf8"));
    const positions = new Map(bundled.map((name, index) => [name, index]));
    for (const { child, parent } of edges) {
      expect(positions.has(child) && positions.has(parent), child + " needs " + parent).toBe(true);
      expect(positions.get(parent)!).toBeLessThan(positions.get(child)!);
    }
    fc.assert(fc.property(fc.shuffledSubarray(names, { minLength: names.length, maxLength: names.length }), shuffled => {
      expect(orderMigrationNames(shuffled)).toEqual(bundled);
    }), { numRuns: 48, examples: [[names], [[...names].reverse()]] });
  });

  // Regression: c5a4e2fc
  it("rejects every missing prerequisite and every duplicate filename", () => {
    for (const parent of new Set(edges.map(edge => edge.parent))) {
      expect(() => orderMigrationNames(names.filter(name => name !== parent))).toThrow(/Missing migration prerequisite/);
    }
    for (const name of names) expect(() => orderMigrationNames([...names, name])).toThrow(/Duplicate migration filename/);
  });
});
