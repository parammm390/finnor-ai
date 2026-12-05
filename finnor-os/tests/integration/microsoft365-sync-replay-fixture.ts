import { createHash, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import type pg from "pg";
import { configureTenantVertical, withTenantClientTransaction } from "@finnor/db";
import { createStrategy } from "@finnor/private-equity";
import { resolveTenantFromBearerToken } from "@finnor/security";
import { GET as readCoverage } from "../../apps/api/app/api/integrations/microsoft-graph/coverage/route";

export const mailbox = "replay-mailbox";
export const folder = "replay-folder";
export const scope = "mail:replay-throughput";
export const graphPath = `https://graph.microsoft.com/v1.0/users/${mailbox}/mailFolders/${folder}/messages/delta`;
export const pageSize = 50;
export const issuer = "https://identity.replay.test";
export const ambiguousId = "ambiguous";

const identityKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
export const jwks = { keys: [{ ...identityKey.publicKey.export({ format: "jwk" }), alg: "ES256", kid: "replay", use: "sig" }] };
const proofKey = generateKeyPairSync("ed25519");
export const readbackPublicKey = proofKey.publicKey.export({ format: "pem", type: "spki" });

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function tokenFor(email: string, userId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "replay" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({
    email, sub: userId, aud: "authenticated", iss: `${issuer}/auth/v1`,
    session_id: randomUUID(), exp: Math.floor(Date.now() / 1_000) + 3_600,
  })).toString("base64url");
  const signed = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(signed), { key: identityKey.privateKey, dsaEncoding: "ieee-p1363" });
  return `${signed}.${signature.toString("base64url")}`;
}

export function signReadback(payload: unknown) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const signature = sign(null, bytes, proofKey.privateKey);
  if (!verify(null, bytes, proofKey.publicKey, signature)) throw new Error("Fixture readback signature failed");
  return { sha256: digest(bytes.toString()), payload: bytes.toString("base64url"), signature: signature.toString("base64url") };
}

export async function seedReplayIdentity(admin: pg.Client) {
  const tenantId = randomUUID();
  const userId = randomUUID();
  const email = `${userId}@replay.test`;
  await admin.query(
    "INSERT INTO finnor_os.tenants(id,client_key,name) VALUES ($1,$2,'Microsoft 365 replay')",
    [tenantId, `d01-${tenantId}`],
  );
  await admin.query(
    "INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES ($1,$2,$3,'owner','active','Replay Owner')",
    [userId, tenantId, email],
  );
  await configureTenantVertical({ tenantId, verticalKey: "private_equity", expectedVersion: 0, createdBy: userId, sourceSystem: "test:d01" });
  return { tenantId, userId, token: tokenFor(email, userId) };
}

export async function seedReplaySource(admin: pg.Client) {
  const identity = await seedReplayIdentity(admin);
  const { tenantId, userId } = identity;
  const integrationId = randomUUID();
  const sourceScopeId = randomUUID();
  const directoryTenantId = randomUUID();
  const applicationClientId = randomUUID();
  const accountId = randomUUID();
  const profileId = randomUUID();
  const ctx = { auth: { tenantId, userId, employeeId: userId, role: "owner" as const } };
  const worldRoot = String((await createStrategy(ctx, { name: "Replay root" })).row.id);
  const alternateRoot = String((await createStrategy(ctx, { name: "Second root" })).row.id);
  const configuration = JSON.stringify({ mailboxId: mailbox, folderId: folder });
  await admin.query(
    `INSERT INTO finnor_os.application_accounts(id,tenant_id,account_key,application,provider,display_name,provider_account_ref,capabilities,metadata)
     VALUES ($1,$2,'d01','microsoft365','microsoft_graph','Replay Graph account',$3,'["private_equity_source"]',$4)`,
    [accountId, tenantId, directoryTenantId, { directoryTenantId, applicationClientId, cloud: "global" }],
  );
  await admin.query(
    `INSERT INTO finnor_os.auth_profiles(id,tenant_id,auth_profile_ref,principal_type,principal_id,application_account_id,
         purpose,scope,credential_provider,auth_method,connection_status,required_scopes,granted_scopes,restrictions)
     VALUES ($1,$2,'d01','tenant',$2,$3,'private-equity-source',$4,'aws-iam-federated','workload_identity','active',
         ARRAY['Mail.Read'],ARRAY['Mail.Read'],'{"exchangeApplicationRbac":true}')`,
    [profileId, tenantId, accountId, {
      awsRegion: "us-east-1", federationAudience: "api://AzureADTokenExchange", federationConfigId: "d01-replay",
      signingAlgorithm: "ES384", identityTokenDurationSeconds: 300,
    }],
  );
  await admin.query(
    `INSERT INTO finnor_os.tenant_integrations(id,tenant_id,capability,binding,mode,application_account_id,auth_profile_id)
     VALUES ($1,$2,'private_equity_source','microsoft_graph','real',$3,$4)`,
    [integrationId, tenantId, accountId, profileId],
  );
  await admin.query(
    `INSERT INTO finnor_os.integration_source_scopes(id,tenant_id,integration_id,provider,source_kind,provider_scope_type,
        provider_resource_id,scope_key,root_binding_type,root_binding_id,sync_strategy,recovery_strategy,permission_mode,
        required_permissions,effective_permissions,provider_restriction_method,permission_verified_at,coverage_policy,
        freshness_policy,configuration,configured_by)
     VALUES ($1,$2,$3,'microsoft_graph','outlook_mail_folder','mail_folder',$4,$5,'pe_strategy',$6,
        'delta','EXACT_DELTA','SCOPED',ARRAY['Mail.Read'],ARRAY['Mail.Read'],'Exchange Online Application RBAC',now(),
        $7,'{"maxAgeSeconds":900}', $7, $8)`,
    [sourceScopeId, tenantId, integrationId, `${mailbox}/${folder}`, scope, worldRoot, configuration, userId],
  );
  await admin.query(
    `INSERT INTO finnor_os.integration_subscriptions(tenant_id,integration_id,source_scope_id,provider,provider_subscription_id,
        resource,change_types,status,expiration_at,renew_at,created_at_provider,client_state_hash)
     VALUES ($1,$2,$3,'microsoft_graph',$4,$5,ARRAY['created','updated','deleted'],'active',
         now()+interval '2 days',now()+interval '1 day',now(),repeat('a',64))`,
    [tenantId, integrationId, sourceScopeId, `subscription-${sourceScopeId}`, `/users/${mailbox}/mailFolders/${folder}/messages`],
  );
  await admin.query(
    `INSERT INTO finnor_os.provider_object_root_bindings(tenant_id,integration_id,source_scope_id,provider,resource_kind,
        external_object_type,external_object_id,binding_level,world_root_type,world_root_id,binding_source,created_by)
     VALUES ($1,$2,$3,'microsoft_graph','outlook_mail','microsoft_outlook_message',$4,'object','pe_strategy',$5,'explicit',$6)`,
    [tenantId, integrationId, sourceScopeId, `${mailbox}/${ambiguousId}`, alternateRoot, userId],
  );
  await admin.query(
    `INSERT INTO finnor_os.integration_sync_checkpoints(tenant_id,integration_id,source_scope_id,source_scope,cursor,cursor_version)
     VALUES ($1,$2,$3,$4,$5,1)`,
    [tenantId, integrationId, sourceScopeId, scope, { version: 1, phase: "incremental", token: `${graphPath}?deltatoken=0` }],
  );
  return { ...identity, integrationId, sourceScopeId, worldRoot, alternateRoot };
}

export type ReplaySource = Awaited<ReturnType<typeof seedReplaySource>>;

export function makePage(page: number) {
  const observedAt = new Date(Date.UTC(2026, 8, 8, 10) + page * 1_000).toISOString();
  const records = Array.from({ length: pageSize }, (_, i) => {
    const position = i === pageSize - 1 ? 0 : i;
    const id = position === 2 ? "rolling" : position === 3 ? ambiguousId : `page-${page}-item-${position}`;
    const version = `v${page}-${position}`;
    const deleted = position === 4;
    const ambiguous = position === 3;
    const thread = position < 2 ? `shared-${page}` : `thread-${id}`;
    const subject = position < 2 ? "Reused subject" : `Fixture ${id}`;
    const body = `Authoritative fixture ${id}, ${version}`;
    return {
      raw: {
        id, changeKey: version, conversationId: thread, subject, lastModifiedDateTime: observedAt,
        body: { contentType: "text", content: body }, hasAttachments: false, toRecipients: [], ccRecipients: [], replyTo: [],
        ...(deleted ? { "@removed": { reason: "deleted" } } : {}),
      },
      expected: {
        externalId: `${mailbox}/${id}`, version, deleted, ambiguous, subject, body, observedAt,
        parentRefs: [
          { resourceKind: "outlook_mail_folder", externalObjectType: "microsoft_outlook_mail_folder", externalObjectId: `${mailbox}/${folder}`, relationship: "container" },
          { resourceKind: "outlook_conversation", externalObjectType: "microsoft_outlook_conversation", externalObjectId: `${mailbox}/${thread}`, relationship: "thread" },
        ],
        evidenceVersion: id === "rolling" || ambiguous ? page + 1 : 1,
        eventType: deleted ? "external_evidence_deleted"
          : (id === "rolling" || ambiguous) && page > 0 ? "external_evidence_changed" : "external_evidence_observed",
        duplicateDelivery: i !== position,
      },
    };
  });
  const bytes = JSON.stringify({ value: records.map((row) => row.raw), "@odata.deltaLink": `${graphPath}?deltatoken=${page + 1}` });
  return { page, bytes, payloadHash: digest(bytes), expected: records.map((row) => row.expected) };
}

interface ObservationRead {
  external_id: string;
  source_version: string;
  observation_id: string;
  observation_key: string;
  observed_at: Date;
  retrieved_at: Date;
  provider_deleted: boolean;
  provider_parent_refs: unknown;
  subject: string;
  body: string;
  untrusted: string;
  instruction_eligible: string;
  materialization_status: string;
  mapping_status: string;
  evidence_source_id: string;
  evidence_version_id: string;
  evidence_version: number;
  evidence_hash: string;
  snapshot_version: string;
  snapshot_deleted: string;
  chunks: number;
  evidence_roots: string[];
  candidate_roots: Array<{ root: { entityId: string } }> | null;
  downstream_type: string;
  downstream_status: string;
  downstream_resource: string;
  downstream_source: string;
}

export function signedCoverage(token: string, sourceScopeId: string): Promise<Response> {
  return readCoverage(new Request(`http://localhost/api/integrations/microsoft-graph/coverage?sourceScopeId=${sourceScopeId}`, {
    headers: { authorization: `Bearer ${token}` },
  }));
}

export async function readObservations(token: string, source: ReplaySource, ids: string[], versions: string[]) {
  const principal = await resolveTenantFromBearerToken(token);
  return withTenantClientTransaction(principal.tenantId, { userId: principal.userId, readOnly: true }, async (client) => {
    return (await client.query<ObservationRead>(
      `SELECT o.external_id,o.source_version,o.id observation_id,o.observation_key,o.observed_at,o.retrieved_at,
           o.provider_deleted,o.provider_parent_refs,o.observed_state->>'subject' subject,
           o.observed_state#>>'{body,normalizedText}' body,o.provenance->>'contentTreatment' untrusted,
           o.provenance->>'instructionEligible' instruction_eligible,o.materialization_status,o.mapping_status,
           o.evidence_source_id,o.evidence_version_id,v.version_number evidence_version,v.content_hash evidence_hash,
           v.snapshot->>'providerVersion' snapshot_version,v.snapshot->>'deleted' snapshot_deleted,
           (SELECT count(*)::int FROM finnor_os.evidence_chunks h WHERE h.version_id=v.id AND h.tenant_id=o.tenant_id) chunks,
           ARRAY(SELECT l.world_root_id::text FROM finnor_os.pe_evidence_links l
                 WHERE l.evidence_version_id=v.id AND l.archived_at IS NULL AND l.tenant_id=o.tenant_id) evidence_roots,
           (SELECT c.details->'candidateRoots' FROM finnor_os.reconciliation_cases c
             WHERE c.tenant_id=o.tenant_id AND c.integration_id=o.integration_id AND c.case_type='mapping_ambiguous'
               AND c.status='open' AND c.details->>'externalObjectId'=o.external_id LIMIT 1) candidate_roots,
           e.event_type downstream_type,e.status downstream_status,e.resource_id downstream_resource,
           e.payload->>'evidenceVersionId' downstream_source
         FROM finnor_os.external_ref_observations o
         JOIN finnor_os.evidence_source_versions v ON v.id=o.evidence_version_id AND v.tenant_id=o.tenant_id
         LEFT JOIN finnor_os.integration_events e
           ON e.tenant_id=o.tenant_id AND e.source='provider_observation'
           AND e.source_event_id='provider-observation:' || o.observation_key
         WHERE o.tenant_id=$1 AND o.integration_id=$2 AND o.source_scope_id=$3
           AND (o.external_id,o.source_version) IN (SELECT * FROM unnest($4::text[],$5::text[]))`,
      [source.tenantId, source.integrationId, source.sourceScopeId, ids, versions],
    )).rows;
  });
}
