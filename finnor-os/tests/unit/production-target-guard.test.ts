import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertDisposableDatabaseTarget,
  assertNotProductionDatabaseTarget,
  assertNotProductionSupabaseTarget,
  isCanonicalProductionDatabaseTarget,
} from "../../packages/db/production-target-guard";

const contract = JSON.parse(readFileSync(fileURLToPath(new URL("../../../infra/deployment/production.contract.json", import.meta.url)), "utf8")) as {
  topology: { database: { host: string; supabaseUrl: string } };
};
const projectRef = new URL(contract.topology.database.supabaseUrl).hostname.split(".")[0];
const canonicalPooler = `postgres://postgres.${projectRef}:secret@${contract.topology.database.host}:5432/postgres`;

describe("production target guards", () => {
  it("recognizes the contract project through pooled and direct Supabase identities", () => {
    expect(isCanonicalProductionDatabaseTarget(canonicalPooler)).toBe(true);
    expect(isCanonicalProductionDatabaseTarget(`postgres://postgres:secret@db.${projectRef}.supabase.co:5432/postgres`)).toBe(true);
    expect(() => assertNotProductionDatabaseTarget(canonicalPooler, "fixture")).toThrow(/certified production release workflow/);
  });

  it("does not fossilize the current Supabase region and permits unrelated disposable targets", () => {
    expect(isCanonicalProductionDatabaseTarget("postgres://finnor:finnor@127.0.0.1:5432/finnor")).toBe(false);
    expect(isCanonicalProductionDatabaseTarget("postgres://postgres.otherproject:secret@aws-9.example.invalid:5432/postgres")).toBe(false);
    expect(() => assertDisposableDatabaseTarget("postgres://finnor:finnor@localhost:5432/finnor")).not.toThrow();
    expect(() => assertDisposableDatabaseTarget("postgres://example.invalid:5432/finnor")).toThrow(/loopback/);
  });

  it("keeps production off limits even through a local EC2 connection or tunnel", () => {
    for (const uri of [
      "postgresql://finnor_app@127.0.0.1:5432/finnor_production",
      "postgresql://finnor_worker@localhost:45678/finnor%5Fproduction",
      "postgresql://finnor_production@localhost",
      "postgresql://localhost/test?database=finnor_production",
      `postgresql://postgres.${projectRef}@localhost:5432/postgres`,
    ]) {
      expect(() => assertDisposableDatabaseTarget(uri)).toThrow(/certified production release/);
      expect(() => assertNotProductionDatabaseTarget(uri)).toThrow(/certified production release/);
    }
  });

  it("rejects the canonical Supabase admin target", () => {
    expect(() => assertNotProductionSupabaseTarget(contract.topology.database.supabaseUrl, "identity fixture")).toThrow(/governed release/);
    expect(() => assertNotProductionSupabaseTarget("https://different-project.supabase.co", "identity fixture")).not.toThrow();
  });

  it("protects the former production project from fixture database and Supabase mutations", () => {
    const formerRef = "kpxrnonhnhexutvdywbh";
    const formerPooler = `postgresql://finnor_app.${formerRef}:fixture@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres`;
    const formerDirect = `postgresql://finnor_app:fixture@db.${formerRef}.supabase.co:5432/postgres`;
    expect(isCanonicalProductionDatabaseTarget(formerPooler)).toBe(false);
    expect(() => assertNotProductionDatabaseTarget(formerPooler, "fixture")).toThrow(/certified production release workflow/);
    expect(() => assertNotProductionDatabaseTarget(formerDirect, "fixture")).toThrow(/certified production release workflow/);
    expect(() => assertNotProductionSupabaseTarget(`https://${formerRef}.supabase.co`, "identity fixture")).toThrow(/governed release/);
  });
});
