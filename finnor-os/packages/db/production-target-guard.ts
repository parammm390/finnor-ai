import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

interface ProductionTargetContract {
  topology: {
    database: { supabaseUrl: string; additionalProtectedSupabaseUrls?: readonly string[] };
  };
}

function contract(): ProductionTargetContract {
  const path = fileURLToPath(new URL("../../../infra/deployment/production.contract.json", import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as ProductionTargetContract;
}

function parsedDatabaseUrl(databaseUrl: string, label: string): URL {
  try {
    return new URL(databaseUrl);
  } catch {
    throw new Error(`${label} is not a valid database URL`);
  }
}

export function isLoopbackDatabaseTarget(databaseUrl: string): boolean {
  const host = parsedDatabaseUrl(databaseUrl, "database target").hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function protectedSupabaseUrls(): readonly string[] {
  const { supabaseUrl, additionalProtectedSupabaseUrls = [] } = contract().topology.database;
  return [supabaseUrl, ...additionalProtectedSupabaseUrls];
}

function matchesProductionProject(databaseUrl: string, supabaseUrls: readonly string[]): boolean {
  const parsed = parsedDatabaseUrl(databaseUrl, "database target");
  const identity = `${decodeURIComponent(parsed.username)} ${parsed.hostname} ${databaseUrl}`.toLowerCase();
  return supabaseUrls.some((supabaseUrl) => {
    const projectRef = new URL(supabaseUrl).hostname.split(".")[0]?.toLowerCase();
    return projectRef !== undefined && projectRef.length > 0 && identity.includes(projectRef);
  });
}

export function isCanonicalProductionDatabaseTarget(databaseUrl: string): boolean {
  return matchesProductionProject(databaseUrl, [contract().topology.database.supabaseUrl]);
}

export function isProtectedProductionDatabaseTarget(databaseUrl: string): boolean {
  // Protect the proposed EC2 target even before cutover. A local socket
  // or a tunnel to the origin is not evidence of a disposable database.
  const uri = parsedDatabaseUrl(databaseUrl, "database target");
  const names = [decodeURIComponent(uri.pathname.slice(1)), decodeURIComponent(uri.username),
    ...uri.searchParams.getAll("database"), ...uri.searchParams.getAll("dbname")];
  return names.some(name => name.toLowerCase() === "finnor_production")
    || matchesProductionProject(databaseUrl, protectedSupabaseUrls());
}

export function assertNotProductionDatabaseTarget(databaseUrl: string | undefined, label = "database mutation"): asserts databaseUrl is string {
  if (!databaseUrl) throw new Error(`${label} requires a database URL`);
  if (isProtectedProductionDatabaseTarget(databaseUrl)) {
    throw new Error(`${label} is not an authorized production mutation path; use the certified production release workflow`);
  }
}

export function assertDisposableDatabaseTarget(databaseUrl: string | undefined, label = "fixture mutation"): asserts databaseUrl is string {
  if (!databaseUrl) throw new Error(`${label} requires a database URL`);
  assertNotProductionDatabaseTarget(databaseUrl, label);
  if (!isLoopbackDatabaseTarget(databaseUrl)) throw new Error(`${label} is restricted to a loopback disposable database`);
}

export function assertNotProductionSupabaseTarget(supabaseUrl: string | undefined, label = "Supabase admin mutation"): asserts supabaseUrl is string {
  if (!supabaseUrl) throw new Error(`${label} requires SUPABASE_URL`);
  const observed = new URL(supabaseUrl).origin.toLowerCase();
  if (protectedSupabaseUrls().some((url) => new URL(url).origin.toLowerCase() === observed)) {
    throw new Error(`${label} is not an authorized production mutation path; use a governed release operation`);
  }
}
