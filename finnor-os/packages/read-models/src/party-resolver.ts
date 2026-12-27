import {
  employeeRelationships,
  employeeVisibleWork,
  externalContacts,
  externalOrganizations,
  orgUnitMemberships,
  orgUnits,
  partyAliases,
  tenantLocations,
  users,
  withTenant,
  workEntityLinks,
  works,
} from "@finnor/db";
import {
  PARTY_TYPES,
  isRetiredWaterParty,
  type PartyCandidate,
  type PartyRef,
  type PartyResolution,
  type PartyResolutionMethod,
  type PartyResolverContext,
  type PartyResolverInput,
  type PartyType,
} from "@finnor/shared-types";
import { and, eq, inArray, sql } from "drizzle-orm";

const PARTY_TYPE_SET = new Set<string>(PARTY_TYPES);
const DIRECTORY_CAP = 200;

export function normalizePartyName(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function key(ref: PartyRef): string {
  return `${ref.partyType}:${ref.partyId}`;
}

function unique(rows: PartyCandidate[]): PartyCandidate[] {
  return [...new Map(rows.map((row) => [key(row.ref), row])).values()]
    .sort((left, right) => left.displayName.localeCompare(right.displayName) || left.ref.partyId.localeCompare(right.ref.partyId))
    .slice(0, DIRECTORY_CAP);
}

function finish(query: string | null, method: PartyResolutionMethod | null, candidates: PartyCandidate[]): PartyResolution {
  const rows = unique(candidates);
  if (rows.length === 0) return { status: "not_found", method, query, party: null, candidates: [] };
  if (rows.length > 1) return { status: "ambiguous", method, query, party: null, candidates: rows };
  const party = rows[0]!;
  if (party.status !== "active") return { status: "inactive", method, query, party, candidates: rows };
  return { status: "resolved", method, query, party, candidates: rows };
}

/** A qualified name must match a contact and its actual organization. Searching
 * both as free text also returns the company and can match unrelated namesakes. */
export async function resolveAffiliatedContact(tenantId: string, name: string, organization: string): Promise<PartyResolution> {
  const query = name + " from " + organization;
  const canonical = (text: string) => text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/\s*[-–—]\s*/g, "-").replace(/\s+/g, " ").trim();
  return withTenant(tenantId, async db => {
    const contacts = await db.select({
      id: externalContacts.id, name: externalContacts.name, title: externalContacts.title,
      active: externalContacts.active, organizationId: externalContacts.externalOrganizationId,
    }).from(externalContacts).where(and(eq(externalContacts.tenantId, tenantId), sql`(
      lower(trim(${externalContacts.name})) = lower(${name}) OR
      (${externalContacts.externalOrganizationId} IS NULL AND starts_with(lower(trim(${externalContacts.name})), lower(${name + " ("})))
    )`)).limit(DIRECTORY_CAP + 1);
    if (contacts.length > DIRECTORY_CAP) return { status: "ambiguous", method: "exact_name", query, party: null, candidates: [] };
    const ids = [...new Set(contacts.flatMap(contact => contact.organizationId ? [contact.organizationId] : []))];
    const organizations = ids.length ? await db.select({
      id: externalOrganizations.id, name: externalOrganizations.name, active: externalOrganizations.active,
    }).from(externalOrganizations).where(and(eq(externalOrganizations.tenantId, tenantId), inArray(externalOrganizations.id, ids))) : [];
    const byId = new Map(organizations.map(org => [org.id, org]));
    return finish(query, "exact_name", contacts.flatMap((contact): PartyCandidate[] => {
      const parent = contact.organizationId ? byId.get(contact.organizationId) : undefined;
      if (contact.organizationId
        ? !parent || canonical(parent.name) !== canonical(organization)
        : canonical(contact.name) !== canonical(name + " (" + organization + ")")) return [];
      return [{
        ref: { partyType: "external_contact", partyId: contact.id }, displayName: contact.name,
        status: contact.active && parent?.active !== false ? "active" : "inactive", description: contact.title,
      }];
    }));
  });
}

// A page is a limit on matches, never on the population searched. Resolve
// references by type and ID, and rank exact names before any fuzzy matches.
type DirectorySearch = { refs: PartyRef[] } | { id: string } | { name: string };
async function directory(tenantId: string, search: DirectorySearch): Promise<PartyCandidate[]> {
  const ids = "refs" in search ? search.refs.map(ref => ref.partyId) : "id" in search ? [search.id] : null;
  if (ids && !ids.length) return [];
  const name = "name" in search ? search.name : "";
  const filter = "refs" in search
    ? sql`(kind, id) IN (SELECT * FROM unnest(${sql.param(search.refs.map(ref => ref.partyType))}::text[], ${sql.param(ids)}::uuid[]))`
    : "id" in search ? sql`id = ${search.id}::uuid`
    : sql`normalized = ${name} OR (${name.length} >= 3 AND normalized <> ''
        AND (strpos(normalized, ${name}) > 0 OR strpos(${name}, normalized) > 0))`;
  const result = await withTenant(tenantId, db => db.execute<{
    kind: PartyType; id: string; label: string; status: PartyCandidate["status"]; description: string | null;
  }>(sql`
    WITH people(kind, id, label, status, description) AS (
      SELECT 'employee', ${users.id}, coalesce(nullif(trim(${users.displayName}), ''), 'Employee'),
        CASE WHEN ${users.status} = 'active' THEN 'active' ELSE 'suspended' END, ${users.role}
        FROM ${users} WHERE ${users.tenantId}=${tenantId}
      UNION ALL SELECT 'team', ${orgUnits.id}, ${orgUnits.name},
        CASE WHEN ${orgUnits.active} THEN 'active' ELSE 'inactive' END, ${orgUnits.description}
        FROM ${orgUnits} WHERE ${orgUnits.tenantId}=${tenantId}
      UNION ALL SELECT 'location', ${tenantLocations.id}, ${tenantLocations.name},
        CASE WHEN ${tenantLocations.active} THEN 'active' ELSE 'inactive' END, ${tenantLocations.address}
        FROM ${tenantLocations} WHERE ${tenantLocations.tenantId}=${tenantId}
      UNION ALL SELECT 'external_organization', ${externalOrganizations.id}, ${externalOrganizations.name},
        CASE WHEN ${externalOrganizations.active} THEN 'active' ELSE 'inactive' END, ${externalOrganizations.kind}
        FROM ${externalOrganizations} WHERE ${externalOrganizations.tenantId}=${tenantId}
      UNION ALL SELECT 'external_contact', ${externalContacts.id}, ${externalContacts.name},
        CASE WHEN ${externalContacts.active} THEN 'active' ELSE 'inactive' END, ${externalContacts.title}
        FROM ${externalContacts} WHERE ${externalContacts.tenantId}=${tenantId}
    ), candidates AS (
      SELECT *, trim(regexp_replace(lower(regexp_replace(normalize(label, NFKD), '[\u0300-\u036f]', '', 'g')),
        '[^[:alnum:]]+', ' ', 'g')) AS normalized FROM people
    )
    SELECT kind, id, label, status, description FROM candidates WHERE ${filter}
    ORDER BY ${ids ? sql`label` : sql`(normalized = ${name}) DESC, label`}, id, kind LIMIT ${DIRECTORY_CAP}
  `));
  return result.rows.map(row => ({ ref: { partyType: row.kind, partyId: row.id },
    displayName: row.label, status: row.status, description: row.description }));
}

async function relationshipCandidates(
  tenantId: string,
  query: string,
  context: PartyResolverContext,
): Promise<PartyCandidate[]> {
  const normalized = normalizePartyName(query);
  const requester = context.requesterEmployeeId;
  if (requester && /^my (manager|backup|assistant|reports)$/.test(normalized)) {
    const relationship = normalized.slice(3);
    const ids = await withTenant(tenantId, async (db) => {
      if (relationship === "reports") {
        return (await db.select({ id: employeeRelationships.subjectEmployeeId }).from(employeeRelationships).where(and(
          eq(employeeRelationships.tenantId, tenantId),
          eq(employeeRelationships.relatedEmployeeId, requester),
          eq(employeeRelationships.relationshipType, "manager"),
          eq(employeeRelationships.active, true),
        ))).map((row) => row.id);
      }
      return (await db.select({ id: employeeRelationships.relatedEmployeeId }).from(employeeRelationships).where(and(
        eq(employeeRelationships.tenantId, tenantId),
        eq(employeeRelationships.subjectEmployeeId, requester),
        eq(employeeRelationships.relationshipType, relationship as "manager" | "backup" | "assistant"),
        eq(employeeRelationships.active, true),
      ))).map((row) => row.id);
    });
    return directory(tenantId, { refs: ids.map(partyId => ({ partyType: "employee", partyId })) });
  }
  if (requester && normalized === "my team") {
    const ids = await withTenant(tenantId, async (db) =>
      (await db.select({ id: orgUnitMemberships.orgUnitId }).from(orgUnitMemberships).where(and(
        eq(orgUnitMemberships.tenantId, tenantId),
        eq(orgUnitMemberships.employeeId, requester),
        eq(orgUnitMemberships.active, true),
      ))).map((row) => row.id),
    );
    return directory(tenantId, { refs: ids.map(partyId => ({ partyType: "team", partyId })) });
  }
  return [];
}

async function workCandidates(
  tenantId: string,
  workId: string | undefined,
  requesterEmployeeId?: string,
): Promise<PartyCandidate[]> {
  if (!workId) return [];
  const refs = await withTenant(tenantId, async (db) => {
    const [work] = await db.select({ assignedTo: works.assignedTo }).from(works)
      .where(and(eq(works.tenantId, tenantId), eq(works.id, workId),
        requesterEmployeeId ? employeeVisibleWork(requesterEmployeeId) : undefined)).limit(1);
    if (!work) return [];
    const links = await db.select({ entityType: workEntityLinks.entityType, entityId: workEntityLinks.entityId })
      .from(workEntityLinks).where(and(eq(workEntityLinks.tenantId, tenantId), eq(workEntityLinks.workId, workId)));
    return [
      ...(work?.assignedTo ? [{ partyType: "employee" as const, partyId: work.assignedTo }] : []),
      ...links.flatMap((link): PartyRef[] => {
        if (link.entityType === "user") return [{ partyType: "employee", partyId: link.entityId }];
        if (link.entityType === "org_unit") return [{ partyType: "team", partyId: link.entityId }];
        if (link.entityType === "tenant_location") return [{ partyType: "location", partyId: link.entityId }];
        if (link.entityType === "external_organization") return [{ partyType: "external_organization", partyId: link.entityId }];
        if (link.entityType === "external_contact") return [{ partyType: "external_contact", partyId: link.entityId }];
        return [];
      }),
    ];
  });
  return directory(tenantId, { refs });
}

/** Resolve only active Core PartyRefs. A forged historical party type is refused
 * before any table is queried. */
export async function resolveParty(
  tenantId: string,
  input: PartyResolverInput,
  context: PartyResolverContext = {},
): Promise<PartyResolution> {
  if (!tenantId.trim()) throw new Error("tenantId is required from authenticated context");
  const unsupportedInputFields = Object.keys(input).filter((field) => !["ref", "query", "partyId"].includes(field));
  if (unsupportedInputFields.length) throw new Error(`Party resolver contains unsupported fields: ${unsupportedInputFields.join(", ")}`);
  if (input.ref) {
    const unsupportedRefFields = Object.keys(input.ref).filter((field) => !["partyType", "partyId"].includes(field));
    if (unsupportedRefFields.length) throw new Error(`PartyRef contains unsupported fields: ${unsupportedRefFields.join(", ")}`);
  }
  if (input.ref && (isRetiredWaterParty(input.ref.partyType) || !PARTY_TYPE_SET.has(input.ref.partyType))) {
    throw new Error("Party type is unavailable in the active runtime");
  }
  const query = input.query?.trim() || null;
  if (input.ref) return finish(query, "explicit_ref", await directory(tenantId, { refs: [input.ref] }));
  if (input.partyId) return finish(query, "explicit_ref", await directory(tenantId, { id: input.partyId }));
  if (!query) return { status: "not_found", method: null, query: null, party: null, candidates: [] };

  const relationship = await relationshipCandidates(tenantId, query, context);
  if (relationship.length > 0) return finish(query, "relationship", relationship);
  const normalized = normalizePartyName(query);
  if (normalized === "this work" || normalized === "current work") {
    return finish(query, "work_context", await workCandidates(tenantId, context.workId, context.requesterEmployeeId));
  }

  if (!normalized) return finish(query, null, []);
  const aliases = await withTenant(tenantId, async (db) =>
    db.select({ partyType: partyAliases.partyType, partyId: partyAliases.partyId })
      .from(partyAliases).where(and(
        eq(partyAliases.tenantId, tenantId),
        eq(partyAliases.normalizedAlias, normalized),
        eq(partyAliases.active, true),
      )).limit(DIRECTORY_CAP),
  );
  const refs = aliases.flatMap(({ partyType, partyId }): PartyRef[] => isActivePartyType(partyType) ? [{ partyType, partyId }] : []);
  if (refs.length) return finish(query, "alias", await directory(tenantId, { refs }));
  const matches = await directory(tenantId, { name: normalized });
  const exact = matches.filter(row => normalizePartyName(row.displayName) === normalized);
  if (exact.length) return finish(query, "exact_name", exact);
  return finish(query, "fuzzy", matches.filter(row => {
    const name = normalizePartyName(row.displayName);
    return name && normalized.length >= 3 && (name.includes(normalized) || normalized.includes(name));
  }));
}

export function isActivePartyType(value: string): value is PartyType {
  return PARTY_TYPE_SET.has(value) && !isRetiredWaterParty(value);
}
