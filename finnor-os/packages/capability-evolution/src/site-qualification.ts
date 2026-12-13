// L9. Read-only qualification for an installation, never an activation grant.
import { createHash } from "node:crypto";
import { z } from "zod";

const text = z.string().min(1).max(256);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const version = z.number().int().positive();
export const SiteBinding = z
  .object({
    tenant: z.string().uuid(),
    template: sha,
    connector: text,
    account: text,
    fiscalStartMonth: z.number().int().min(1).max(12),
    currency: z.string().regex(/^[A-Z]{3}$/),
    grantRevision: version,
    purpose: text,
    finality: z.enum(["terminal-read", "settled-statement"]),
    reader: version,
  })
  .strict();
export type Site = z.infer<typeof SiteBinding>;
export function siteDigest(site: Site) {
  return createHash("sha256")
    .update(JSON.stringify(SiteBinding.parse(site)))
    .digest("hex");
}
export function fiscalPeriod(site: Site, day: string) {
  const date = new Date(day + "T00:00:00Z");
  if (date.toISOString().slice(0, 10) !== day) throw Error("Invalid accounting date");
  const offset = date.getUTCMonth() + 1 - SiteBinding.parse(site).fiscalStartMonth;
  return { year: date.getUTCFullYear() - Number(offset < 0), period: ((offset + 12) % 12) + 1 };
}

// Upgrade manifests are external to the operating ledger. A downgrade may
// change the reader, never the terms or identities of an exposed attempt.
const Duty = z
  .object({
    tenant: z.string().uuid(),
    work: z.string().uuid(),
    effect: z.string().uuid(),
    operation: z.string().uuid(),
    invocation: z.string().uuid(),
    reservation: z.string().regex(/^allocation-reservation:[0-9a-f]{64}$/),
    deadline: text,
    owner: z.string().uuid(),
    state: text,
    material: sha,
  })
  .strict();
type DutyRecord = z.infer<typeof Duty>;
const Archive = z
  .object({ version: z.literal(1), generation: version, site: SiteBinding, duties: z.array(Duty) })
  .strict();
type Cut = z.infer<typeof Archive>;

export function qualifyDowngrade(prior: Cut, restored: unknown, current: Site, generation: number) {
  const expected = Archive.parse(prior);
  const decoded = Archive.parse(restored);
  const next = SiteBinding.parse(current);
  if (
    next.reader + 1 !== expected.site.reader ||
    next.grantRevision < expected.site.grantRevision ||
    expected.site.tenant !== next.tenant ||
    generation !== expected.generation + 1 ||
    JSON.stringify(expected) !== JSON.stringify(decoded)
  )
    throw Error("Incomplete or stale restore");
  const ids = new Set<string>();
  for (const duty of decoded.duties) {
    if (
      duty.tenant !== next.tenant ||
      ids.has(duty.invocation) ||
      !Number.isFinite(Date.parse(duty.deadline))
    )
      throw Error("Unverifiable in-flight duty");
    ids.add(duty.invocation);
  }
  return {
    generation,
    changed: siteDigest(decoded.site) !== siteDigest(next),
    // Observation rights must still be resolved with the original owner.
    originalSite: decoded.site,
    retain: decoded.duties,
    admission: "FENCED" as const,
  };
}

export function observationDisposition(
  site: Site,
  duty: DutyRecord,
  read: {
    tenant: string;
    account: string;
    invocation: string;
    effect: string;
    operation: string;
    material: string;
    observerEligible: boolean;
    finality: string;
    status: "unknown" | "accepted" | "rejected" | "conflict";
    excludesLaterExecution: boolean;
  },
) {
  const original = Duty.parse(duty);
  if (
    !read.observerEligible ||
    read.tenant !== original.tenant ||
    site.tenant !== original.tenant ||
    read.account !== site.account ||
    read.invocation !== original.invocation ||
    read.operation !== original.operation ||
    read.effect !== original.effect ||
    read.material !== original.material
  )
    return "HOLD";
  if (read.status === "conflict") return "DISPUTED";
  if (read.finality !== site.finality) return "HOLD";
  if (read.status === "accepted") return "CONSUMED";
  if (read.status === "rejected" && read.excludesLaterExecution) return "FINAL_REFUSAL";
  return "HOLD";
}

// These adapters are for read-only rehearsal. An observed closing line does
// not install the template or confer authority to use a production connector.
const binding = z.object({
  tenant: z.string().uuid(),
  account: text,
  currency: text,
  grantRevision: version,
  purpose: text,
});
const ledger = binding
  .extend({ ledgerId: text, day: text, minor: z.string().regex(/^[1-9][0-9]{0,17}$/), terminal: z.boolean() })
  .strict();
const statement = binding
  .extend({
    statementId: text,
    valueDate: text,
    credit: z.string().regex(/^(0|[1-9][0-9]{0,15})[.][0-9]{2}$/),
    cleared: z.boolean(),
    reversible: z.boolean(),
  })
  .strict();
export function readClosingSource(site: Site, scopes: readonly string[], source: unknown) {
  const s = SiteBinding.parse(site);
  if (!scopes.includes("pe:closing:read") || !scopes.includes("pe:deals:read") || s.purpose !== "closing")
    return null;
  const item = s.finality === "terminal-read" ? ledger.safeParse(source) : statement.safeParse(source);
  if (!item.success) return null;
  const row = item.data;
  if (
    row.tenant !== s.tenant ||
    row.account !== s.account ||
    row.currency !== s.currency ||
    row.grantRevision !== s.grantRevision ||
    row.purpose !== s.purpose
  )
    return null;
  if ("ledgerId" in row) {
    if (!row.terminal || !/^fixture-ledger(-v2)?$/.test(s.connector)) return null;
    return { reference: row.ledgerId, minor: row.minor, period: fiscalPeriod(s, row.day) };
  }
  if (!row.cleared || row.reversible || !/^fixture-statement(-v2)?$/.test(s.connector)) return null;
  const minor = BigInt(row.credit.replace(".", ""));
  return minor > 0n
    ? { reference: row.statementId, minor: String(minor), period: fiscalPeriod(s, row.valueDate) }
    : null;
}
