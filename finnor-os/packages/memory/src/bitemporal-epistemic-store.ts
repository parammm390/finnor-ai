import { createRequire } from "node:module";
import { z } from "zod";

export type EpistemicKind = "fact" | "inference" | "hypothesis" | "forecast" | "unknown";
export type EpistemicState = "KNOWN" | "UNKNOWN" | "STALE" | "CONFLICTING";
export type FreshnessState = "fresh" | "aging" | "stale" | "expired";
export type EpistemicValue = z.infer<ReturnType<typeof z.json>>;

const identifier = z.string().trim().min(1).transform(value => value.toLowerCase());
const identifiers = z.array(identifier).refine(ids => new Set(ids).size === ids.length, "Duplicate identifiers");
const scopeSchema = z.strictObject({
  tenantId: identifier,
  rootEntityId: identifier,
  allowedEntityIds: identifiers,
  allowedPrincipals: identifiers.optional(),
});
export interface PermittedScope {
  tenantId: string;
  rootEntityId: string;
  allowedEntityIds: readonly string[];
  allowedPrincipals?: readonly string[];
}
export type RequesterScope = PermittedScope & { principalId?: string };

export function normalizeIdentifier(value: string): string {
  return identifier.parse(value);
}

export function validatePermittedScope(scope: PermittedScope): PermittedScope {
  const canonical = scopeSchema.parse(scope);
  if (!canonical.allowedEntityIds.includes(canonical.rootEntityId)) throw new Error("Root is outside the perimeter");
  return canonical;
}

export interface FreshnessPolicy {
  agingAt?: string;
  staleAt?: string;
  expiresAt?: string;
}

type ScopeOwner = { tenantId: string; permittedScope: PermittedScope };
export interface BiTemporalClaim extends ScopeOwner {
  id: string;
  subjectId: string;
  predicate: string;
  value: EpistemicValue;
  validAt: string;
  validUntil: string | null;
  learnedAt: string;
  retiredAt: string | null;
  epistemicKind: EpistemicKind;
  epistemicState: EpistemicState;
  sourceRef: string;
  sourceOriginHash: string;
  freshness: FreshnessState;
  freshnessPolicy?: FreshnessPolicy;
  zookie: number;
  dependsOnClaimIds: readonly string[];
  dependsOnCredentialIds: readonly string[];
  supersededByClaimId: string | null;
  disprovalReason: string | null;
}

export interface DependentArtifact extends ScopeOwner {
  id: string;
  kind: "summary" | "search_hit" | "cached_belief" | "open_offer" | "export" | "notification";
  entityId: string;
  claimIds: readonly string[];
  credentialIds: readonly string[];
  zookie: number;
  invalidatedAt: string | null;
  invalidationReason: string | null;
}

type RecordClaim = Omit<BiTemporalClaim, "validUntil" | "retiredAt" | "epistemicState" | "freshness" |
  "zookie" | "dependsOnClaimIds" | "dependsOnCredentialIds" | "supersededByClaimId" | "disprovalReason"> & {
  validUntil?: string | null;
  dependsOnClaimIds?: readonly string[];
  dependsOnCredentialIds?: readonly string[];
};
type RegisterArtifact = Omit<DependentArtifact, "zookie" | "invalidatedAt" | "invalidationReason"> & { expectedZookie?: number };
type ReadScope = { tenantId: string; requesterScope: RequesterScope };
type Cutoff = ReadScope & { validAt: string; learnedAt: string };
type Revocation = { tenantId: string; reason: string; revokedAt: string; revokedBy: string };
type CredentialRevocation = Revocation & { credentialId: string };
type ScopeRevocation = Revocation & { entityId?: string; principalId?: string };
type Correction = { tenantId: string; claimId: string; newValue: EpistemicValue; newSourceRef: string;
  newSourceOriginHash: string; reason: string; learnedAt: string; validAt?: string; correctedBy: string };

export interface DisprovalRecord extends ScopeOwner {
  claimId: string;
  reason: string;
  at: string;
  zookie: number;
  actor: string;
  supersededByClaimId: string | null;
}

export type HistoryEvent = { at: string; zookie: number } & (
  | { type: "learned"; claim: BiTemporalClaim }
  | { type: "corrected"; claim: BiTemporalClaim; preservedClaim?: BiTemporalClaim; previousClaimId: string; reason: string; correctedBy: string }
  | { type: "disproved"; record: DisprovalRecord }
  | { type: "credential_revoked"; revocation: CredentialRevocation; scopes: PermittedScope[] }
  | { type: "scope_revoked"; revocation: ScopeRevocation }
  | { type: "artifact_invalidated"; artifact: DependentArtifact }
);

// A millisecond Date handles the timezone offset, never the sub-millisecond
// fraction. Fixed-width UTC keys preserve exact half-open interval boundaries.
const isoInstant = z.iso.datetime({ offset: true });
function instant(value: string): string {
  const parsed = isoInstant.parse(value);
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(parsed);
  if (!parts) throw new Error("An instant requires seconds and at most nine fractional digits");
  const utc = new Date(`${parts[1]}${parts[3]}`).toISOString();
  if (utc.length !== 24) throw new Error("Instant is outside the supported calendar range");
  return utc.slice(0, 19) + "." + (parts[2] ?? "").padEnd(9, "0") + "Z";
}

const before = (left: string, right: string | null) => right === null || left < right;
const order = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const nonempty = z.string().trim().min(1);
const epistemicKind = z.enum(["fact", "inference", "hypothesis", "forecast", "unknown"]);
const artifactKind = z.enum(["summary", "search_hit", "cached_belief", "open_offer", "export", "notification"]);

function canonicalValue(value: EpistemicValue): EpistemicValue {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort(order).map(key => [key, canonicalValue(value[key]!)]));
  }
  return value;
}

function normalizeFreshness(policy: FreshnessPolicy | undefined): FreshnessPolicy {
  const normalized = {
    ...(policy?.agingAt === undefined ? {} : { agingAt: instant(policy.agingAt) }),
    ...(policy?.staleAt === undefined ? {} : { staleAt: instant(policy.staleAt) }),
    ...(policy?.expiresAt === undefined ? {} : { expiresAt: instant(policy.expiresAt) }),
  };
  const boundaries = Object.values(normalized);
  if (boundaries.some((value, i) => i > 0 && value < boundaries[i - 1]!)) throw new Error("Freshness boundaries are out of order");
  return normalized;
}

function projectClaim(claim: BiTemporalClaim, cutoff: string, conflicting = false): BiTemporalClaim {
  const { agingAt, staleAt, expiresAt } = claim.freshnessPolicy ?? {};
  const freshness = expiresAt && cutoff >= expiresAt ? "expired"
    : staleAt && cutoff >= staleAt ? "stale"
    : agingAt && cutoff >= agingAt ? "aging" : "fresh";
  return { ...claim, freshness, epistemicState: conflicting ? "CONFLICTING" : claim.epistemicKind === "unknown" ? "UNKNOWN"
    : freshness === "expired" || freshness === "stale" ? "STALE" : "KNOWN" };
}

function resolveConflicts(claims: readonly BiTemporalClaim[], cutoff: string): BiTemporalClaim[] {
  const propositions = new Map<string, { values: Set<string>; origins: Set<string> }>();
  const key = (claim: BiTemporalClaim) => JSON.stringify([claim.permittedScope.rootEntityId, claim.subjectId, claim.predicate]);
  for (const claim of claims) {
    if (claim.epistemicKind === "unknown") continue;
    const id = key(claim);
    const evidence = propositions.get(id) ?? { values: new Set(), origins: new Set() };
    evidence.values.add(JSON.stringify(claim.value));
    evidence.origins.add(claim.sourceOriginHash);
    propositions.set(id, evidence);
  }
  return claims.map(claim => {
    const evidence = propositions.get(key(claim));
    return projectClaim(claim, cutoff, claim.epistemicKind !== "unknown" && Boolean(evidence &&
      evidence.values.size > 1 && evidence.origins.size > 1));
  });
}

export function collapseIndependentSources(claims: readonly BiTemporalClaim[]) {
  const groups = new Map<string, Set<string>>();
  for (const claim of claims) {
    const origin = normalizeIdentifier(claim.sourceOriginHash);
    const refs = groups.get(origin) ?? new Set<string>();
    refs.add(claim.sourceRef);
    groups.set(origin, refs);
  }
  return [...groups].sort(([left], [right]) => order(left, right))
    .map(([sourceOriginHash, refs]) => ({ sourceOriginHash, sourceRefs: [...refs].sort(order) }));
}

function withinScope(owner: PermittedScope, target: PermittedScope) {
  return owner.tenantId === target.tenantId && owner.rootEntityId === target.rootEntityId &&
    target.allowedEntityIds.every(entity => owner.allowedEntityIds.includes(entity));
}

function validateOwner(input: ScopeOwner, entityId: string): PermittedScope {
  const scope = validatePermittedScope(input.permittedScope);
  if (scope.tenantId !== normalizeIdentifier(input.tenantId) || !scope.allowedEntityIds.includes(entityId)) {
    throw new Error("Record is outside the perimeter");
  }
  return scope;
}

function canDerive(scope: PermittedScope, dependency: PermittedScope) {
  return withinScope(scope, dependency) && (!dependency.allowedPrincipals ||
    Boolean(scope.allowedPrincipals?.every(principal => dependency.allowedPrincipals!.includes(principal))));
}

function matchesScope(revocation: ScopeRevocation, scope: PermittedScope) {
  return (!revocation.entityId || scope.allowedEntityIds.includes(revocation.entityId)) &&
    (!revocation.principalId || Boolean(scope.allowedPrincipals?.includes(revocation.principalId)));
}

type LedgerRows = { claim: BiTemporalClaim; artifact: DependentArtifact; credential: CredentialRevocation;
  scope: ScopeRevocation; event: HistoryEvent; head: { zookie: number; at: string | null } };
type RowKind = keyof LedgerRows;
type SQLiteValue = string | number;
interface SQLiteStatement {
  get(...args: SQLiteValue[]): Record<string, unknown> | undefined;
  all(...args: SQLiteValue[]): Record<string, unknown>[];
  run(...args: SQLiteValue[]): unknown;
}
interface SQLiteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SQLiteStatement;
  close(): void;
}

// The file is owned by the server, not selected by the actor. SQLite serializes
// writes across connections; the event ledger and its projections commit together.
export class BiTemporalEpistemicStore {
  readonly #db: SQLiteDatabase;
  readonly #get: SQLiteStatement;
  readonly #list: SQLiteStatement;
  readonly #insert: SQLiteStatement;
  readonly #update: SQLiteStatement;

  constructor(path = ":memory:") {
    const sqlite = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => SQLiteDatabase };
    this.#db = new sqlite.DatabaseSync(path);
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS epistemic_ledger (
        tenant TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (tenant, kind, id)
      ) STRICT, WITHOUT ROWID;
    `);
    this.#get = this.#db.prepare("SELECT body FROM epistemic_ledger WHERE tenant = ? AND kind = ? AND id = ?");
    this.#list = this.#db.prepare("SELECT body FROM epistemic_ledger WHERE tenant = ? AND kind = ? ORDER BY id");
    this.#insert = this.#db.prepare("INSERT INTO epistemic_ledger (tenant, kind, id, body) VALUES (?, ?, ?, ?)");
    this.#update = this.#db.prepare(
      "INSERT INTO epistemic_ledger (tenant, kind, id, body) VALUES (?, ?, ?, ?) ON CONFLICT (tenant, kind, id) DO UPDATE SET body = excluded.body",
    );
  }

  close(): void { this.#db.close(); }

  #transaction<T>(write: boolean, operation: () => T): T {
    this.#db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #read<K extends RowKind>(tenant: string, kind: K, id: string): LedgerRows[K] | undefined {
    const row = this.#get.get(tenant, kind, id);
    return row ? JSON.parse(String(row.body)) as LedgerRows[K] : undefined;
  }

  #rows<K extends RowKind>(tenant: string, kind: K): LedgerRows[K][] {
    return this.#list.all(tenant, kind).map(row => JSON.parse(String(row.body)) as LedgerRows[K]);
  }

  #write<K extends RowKind>(tenant: string, kind: K, id: string, body: LedgerRows[K], update = false): void {
    (update ? this.#update : this.#insert).run(tenant, kind, id, JSON.stringify(body));
  }

  #head(tenant: string) { return this.#read(tenant, "head", "") ?? { zookie: 0, at: null }; }

  #advance(tenant: string, at?: string) {
    const head = this.#head(tenant);
    if (at && head.at && at < head.at) throw new Error("Knowledge time cannot move backwards");
    const next = head.zookie + 1;
    if (!Number.isSafeInteger(next)) throw new Error("Zookie range exhausted");
    this.#write(tenant, "head", "", { zookie: next, at: at ?? head.at }, true);
    return next;
  }

  #events(tenant: string, events: HistoryEvent[]) {
    events.forEach((event, index) => this.#write(tenant, "event",
      `${String(event.zookie).padStart(16, "0")}:${String(index).padStart(16, "0")}`, event));
  }

  #visibility(tenant: string, requester: RequesterScope) {
    const { principalId, ...permitted } = requester;
    const scope = validatePermittedScope(permitted);
    const principal = principalId === undefined ? undefined : normalizeIdentifier(principalId);
    const revocations = this.#rows(tenant, "scope").filter(revocation => !revocation.principalId || revocation.principalId === principal);
    const denied = new Set(revocations.map(revocation => revocation.entityId));
    const currentScope = { ...scope, allowedEntityIds: scope.allowedEntityIds.filter(entity => !denied.has(entity)) };
    const available = scope.tenantId === tenant &&
      (!scope.allowedPrincipals || Boolean(principal && scope.allowedPrincipals.includes(principal))) &&
      !denied.has(undefined) && !denied.has(scope.rootEntityId);
    return {
      available,
      permits: (target: PermittedScope) => available && withinScope(currentScope, target) &&
        (!target.allowedPrincipals || Boolean(principal && target.allowedPrincipals.includes(principal))),
    };
  }

  #dependencies(tenant: string, scope: PermittedScope, claims: readonly string[], credentials: readonly string[]) {
    if (this.#rows(tenant, "scope").some(revocation => matchesScope(revocation, scope))) {
      throw new Error("The perimeter has been revoked");
    }
    for (const id of claims) {
      const parent = this.#read(tenant, "claim", id);
      if (!parent || parent.retiredAt || !canDerive(scope, parent.permittedScope)) throw new Error("Claim dependency is unavailable");
    }
    for (const id of credentials) {
      if (this.#read(tenant, "credential", id)) throw new Error("Credential dependency is unavailable");
    }
  }

  #insertClaim(input: RecordClaim, zookie: number): BiTemporalClaim {
    const tenantId = normalizeIdentifier(input.tenantId);
    const id = normalizeIdentifier(input.id);
    const subjectId = normalizeIdentifier(input.subjectId);
    const permittedScope = validateOwner(input, subjectId);
    const learnedAt = instant(input.learnedAt);
    const validAt = instant(input.validAt);
    const validUntil = input.validUntil == null ? null : instant(input.validUntil);
    if (!before(validAt, validUntil)) throw new Error("Validity window must be nonempty");
    if (this.#read(tenantId, "claim", id)) throw new Error("Claim identifier already exists");
    const dependsOnClaimIds = identifiers.parse(input.dependsOnClaimIds ?? []);
    const dependsOnCredentialIds = identifiers.parse(input.dependsOnCredentialIds ?? []);
    this.#dependencies(tenantId, permittedScope, dependsOnClaimIds, dependsOnCredentialIds);
    const claim = projectClaim({
      id, tenantId, subjectId, predicate: nonempty.parse(input.predicate),
      value: canonicalValue(z.json().parse(input.value)), validAt, validUntil, learnedAt, retiredAt: null,
      epistemicKind: epistemicKind.parse(input.epistemicKind), epistemicState: "UNKNOWN",
      sourceRef: nonempty.parse(input.sourceRef), sourceOriginHash: normalizeIdentifier(input.sourceOriginHash),
      freshness: "fresh", freshnessPolicy: normalizeFreshness(input.freshnessPolicy), permittedScope, zookie,
      dependsOnClaimIds, dependsOnCredentialIds, supersededByClaimId: null, disprovalReason: null,
    }, learnedAt);
    this.#write(tenantId, "claim", id, claim);
    return claim;
  }

  #projectRecordedClaim(claim: BiTemporalClaim): BiTemporalClaim {
    const conflicting = claim.epistemicKind !== "unknown" && this.#rows(claim.tenantId, "claim").some(other => !other.retiredAt &&
      other.subjectId === claim.subjectId && other.predicate === claim.predicate &&
      other.epistemicKind !== "unknown" && other.sourceOriginHash !== claim.sourceOriginHash &&
      JSON.stringify(other.value) !== JSON.stringify(claim.value) &&
      canDerive(claim.permittedScope, other.permittedScope) &&
      before(other.validAt, claim.validUntil) && before(claim.validAt, other.validUntil));
    return projectClaim(claim, claim.learnedAt, conflicting);
  }

  recordClaim(input: RecordClaim): BiTemporalClaim {
    const tenant = normalizeIdentifier(input.tenantId);
    const at = instant(input.learnedAt);
    return this.#transaction(true, () => {
      const zookie = this.#advance(tenant, at);
      const claim = this.#projectRecordedClaim(this.#insertClaim(input, zookie));
      this.#events(tenant, [{ type: "learned", claim, at, zookie }]);
      return claim;
    });
  }

  asOf(input: Cutoff & { subjectId?: string; predicate?: string }): BiTemporalClaim[] {
    const tenant = normalizeIdentifier(input.tenantId);
    const validAt = instant(input.validAt);
    const learnedAt = instant(input.learnedAt);
    const subject = input.subjectId === undefined ? undefined : normalizeIdentifier(input.subjectId);
    return this.#transaction(false, () => {
      const { permits } = this.#visibility(tenant, input.requesterScope);
      const visible = this.#rows(tenant, "claim").filter(claim => permits(claim.permittedScope) &&
        claim.learnedAt <= learnedAt && before(learnedAt, claim.retiredAt) &&
        claim.validAt <= validAt && before(validAt, claim.validUntil) &&
        (subject === undefined || claim.subjectId === subject) &&
        (input.predicate === undefined || claim.predicate === input.predicate));
      return resolveConflicts(visible, learnedAt)
        .map(claim => ({ ...claim, retiredAt: null, supersededByClaimId: null, disprovalReason: null }));
    });
  }

  getIndependentSourceCount(tenantId: string, subjectId: string, predicate: string, cutoff: Omit<Cutoff, "tenantId">): number {
    return collapseIndependentSources(this.asOf({ ...cutoff, tenantId, subjectId, predicate })).length;
  }

  collapseIndependentSources(claims: readonly BiTemporalClaim[]) {
    return collapseIndependentSources(claims);
  }

  registerDependentArtifact(input: RegisterArtifact): DependentArtifact {
    const tenantId = normalizeIdentifier(input.tenantId);
    const id = normalizeIdentifier(input.id);
    const entityId = normalizeIdentifier(input.entityId);
    const permittedScope = validateOwner(input, entityId);
    const kind = artifactKind.parse(input.kind);
    const claimIds = identifiers.parse(input.claimIds);
    const credentialIds = identifiers.parse(input.credentialIds);
    return this.#transaction(true, () => {
      if (input.expectedZookie !== undefined && this.#head(tenantId).zookie !== input.expectedZookie) throw new Error("Stale epistemic cut");
      if (this.#read(tenantId, "artifact", id)) throw new Error("Artifact identifier already exists");
      this.#dependencies(tenantId, permittedScope, claimIds, credentialIds);
      const artifact = { id, tenantId, entityId, kind, permittedScope, claimIds, credentialIds,
        zookie: this.#advance(tenantId), invalidatedAt: null, invalidationReason: null };
      this.#write(tenantId, "artifact", id, artifact);
      return artifact;
    });
  }

  queryArtifacts(input: ReadScope & { kind?: DependentArtifact["kind"]; includeInvalidated?: boolean }): DependentArtifact[] {
    const tenant = normalizeIdentifier(input.tenantId);
    return this.#transaction(false, () => {
      const { permits } = this.#visibility(tenant, input.requesterScope);
      return this.#rows(tenant, "artifact").filter(artifact => permits(artifact.permittedScope) &&
        (!input.kind || input.kind === artifact.kind) && (input.includeInvalidated || !artifact.invalidatedAt));
    });
  }

  #invalidate(tenant: string, cut: { at: string; zookie: number; reason: string; actor: string },
    hitsClaim: (claim: BiTemporalClaim) => boolean, hitsArtifact: (artifact: DependentArtifact) => boolean,
    replacement?: { previousId: string; nextId: string }) {
    const claims = this.#rows(tenant, "claim").filter(claim => !claim.retiredAt);
    const children = new Map<string, string[]>();
    for (const claim of claims) for (const parent of claim.dependsOnClaimIds) {
      const dependents = children.get(parent) ?? [];
      dependents.push(claim.id);
      children.set(parent, dependents);
    }
    const affected = new Set(claims.filter(hitsClaim).map(claim => claim.id));
    for (const parent of affected) for (const child of children.get(parent) ?? []) affected.add(child);
    const { at, zookie, reason, actor } = cut;
    const events: HistoryEvent[] = [];
    const scopes: PermittedScope[] = [];
    for (const claim of claims) {
      if (!affected.has(claim.id)) continue;
      const supersededByClaimId = replacement?.previousId === claim.id ? replacement.nextId : null;
      this.#write(tenant, "claim", claim.id, { ...claim, retiredAt: at, supersededByClaimId, disprovalReason: reason }, true);
      events.push({ type: "disproved", at, zookie, record: {
        tenantId: tenant, claimId: claim.id, reason, at, zookie, actor, supersededByClaimId, permittedScope: claim.permittedScope,
      } });
      scopes.push(claim.permittedScope);
    }
    for (const artifact of this.#rows(tenant, "artifact")) {
      if (artifact.invalidatedAt || (!hitsArtifact(artifact) && !artifact.claimIds.some(id => affected.has(id)))) continue;
      const retired = { ...artifact, invalidatedAt: at, invalidationReason: reason };
      this.#write(tenant, "artifact", artifact.id, retired, true);
      events.push({ type: "artifact_invalidated", at, zookie, artifact: retired });
      scopes.push(artifact.permittedScope);
    }
    return { events, scopes };
  }

  revokeCredential(input: CredentialRevocation): number {
    const tenantId = normalizeIdentifier(input.tenantId);
    const credentialId = normalizeIdentifier(input.credentialId);
    const at = instant(input.revokedAt), reason = nonempty.parse(input.reason), actor = normalizeIdentifier(input.revokedBy);
    return this.#transaction(true, () => {
      if (this.#read(tenantId, "credential", credentialId)) throw new Error("Credential was already revoked");
      const zookie = this.#advance(tenantId, at);
      const revocation = { tenantId, credentialId, reason, revokedAt: at, revokedBy: actor };
      this.#write(tenantId, "credential", credentialId, revocation);
      const { events, scopes } = this.#invalidate(tenantId, { at, reason, actor, zookie },
        claim => claim.dependsOnCredentialIds.includes(credentialId), artifact => artifact.credentialIds.includes(credentialId));
      this.#events(tenantId, [{ type: "credential_revoked", at, zookie, revocation, scopes }, ...events]);
      return zookie;
    });
  }

  correctClaim(input: Correction): BiTemporalClaim {
    const tenant = normalizeIdentifier(input.tenantId);
    const id = normalizeIdentifier(input.claimId);
    const at = instant(input.learnedAt), reason = nonempty.parse(input.reason), actor = normalizeIdentifier(input.correctedBy);
    return this.#transaction(true, () => {
      const previous = this.#read(tenant, "claim", id);
      if (!previous || previous.retiredAt) throw new Error("Claim is unavailable for correction");
      const validAt = input.validAt === undefined ? previous.validAt : instant(input.validAt);
      const zookie = this.#advance(tenant, at);
      const correctionId = (suffix: string) => {
        let next = `${id}~${zookie}${suffix}`;
        while (this.#read(tenant, "claim", next)) next += "~";
        return next;
      };
      const nextId = correctionId("");
      const { events } = this.#invalidate(tenant, { at, reason, actor, zookie }, claim => claim.id === id, () => false,
        { previousId: id, nextId });
      const claim = this.#projectRecordedClaim(this.#insertClaim({ ...previous, id: nextId, value: input.newValue,
        sourceRef: input.newSourceRef, sourceOriginHash: input.newSourceOriginHash,
        learnedAt: at, validAt }, zookie));
      const preservedClaim = previous.validAt < validAt
        ? this.#projectRecordedClaim(this.#insertClaim({ ...previous, id: correctionId("~prior"), learnedAt: at, validUntil: validAt }, zookie))
        : undefined;
      this.#events(tenant, [{ type: "corrected", at, zookie, claim, preservedClaim, previousClaimId: id, reason, correctedBy: actor }, ...events]);
      return claim;
    });
  }

  revokeScope(input: ScopeRevocation): number {
    const tenantId = normalizeIdentifier(input.tenantId);
    const entityId = input.entityId === undefined ? undefined : normalizeIdentifier(input.entityId);
    const principalId = input.principalId === undefined ? undefined : normalizeIdentifier(input.principalId);
    if (!entityId && !principalId) throw new Error("Scope revocation needs an entity or principal");
    const at = instant(input.revokedAt), reason = nonempty.parse(input.reason), actor = normalizeIdentifier(input.revokedBy);
    return this.#transaction(true, () => {
      const id = JSON.stringify([entityId, principalId]);
      if (this.#read(tenantId, "scope", id)) throw new Error("Scope was already revoked");
      const zookie = this.#advance(tenantId, at);
      const revocation = { tenantId, entityId, principalId, reason, revokedAt: at, revokedBy: actor };
      this.#write(tenantId, "scope", id, revocation);
      const { events } = this.#invalidate(tenantId, { at, reason, actor, zookie },
        claim => matchesScope(revocation, claim.permittedScope), artifact => matchesScope(revocation, artifact.permittedScope));
      this.#events(tenantId, [{ type: "scope_revoked", at, zookie, revocation }, ...events]);
      return zookie;
    });
  }

  whatChangedAndDisproved(input: ReadScope & { sinceZookie?: number; sinceTime?: string; untilTime?: string }) {
    const tenant = normalizeIdentifier(input.tenantId);
    const since = input.sinceTime === undefined ? undefined : instant(input.sinceTime);
    const until = input.untilTime === undefined ? undefined : instant(input.untilTime);
    const sinceZookie = z.int().nonnegative().parse(input.sinceZookie ?? 0);
    if (since && until && since > until) throw new Error("History bounds are reversed");
    return this.#transaction(false, () => {
      const { available, permits } = this.#visibility(tenant, input.requesterScope);
      const result = { learned: [] as BiTemporalClaim[], corrected: [] as Array<Extract<HistoryEvent, { type: "corrected" }>>,
        disproved: [] as DisprovalRecord[], revokedCredentials: [] as CredentialRevocation[],
        invalidatedArtifacts: [] as DependentArtifact[], currentZookie: available ? this.#head(tenant).zookie : 0 };
      if (!available) return result;
      for (const event of this.#rows(tenant, "event")) {
        if (event.zookie <= sinceZookie || (since && event.at < since) || (until && event.at > until)) continue;
        switch (event.type) {
          case "learned": if (permits(event.claim.permittedScope)) result.learned.push(event.claim); break;
          case "corrected": if (permits(event.claim.permittedScope)) result.corrected.push(event); break;
          case "disproved": if (permits(event.record.permittedScope)) result.disproved.push(event.record); break;
          case "credential_revoked": if (event.scopes.some(permits)) result.revokedCredentials.push(event.revocation); break;
          case "artifact_invalidated": if (permits(event.artifact.permittedScope)) result.invalidatedArtifacts.push(event.artifact); break;
        }
      }
      return result;
    });
  }
}
