import { canonicalEconomic } from '../../epistemic-runtime/src/economic-attribution';
/** Ordinary S7 persistence: original bytes and prepared S6 delivery origins
 * commit together. No local SQL state establishes a protected receipt or H2. */
import { ingestIntegrationEventTx, transactionDb, withTenantTransaction } from '@finnor/db';
import type pg from 'pg';
import { LedgerFault } from '../../governed-execution/src/protocol';
import { ownerTransportHash } from '../../governed-execution/src/owner-transport';
import { enqueueOwnerDeliveryInTransaction } from '../../governed-execution/src/owner-delivery-store';
import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type { EconomicCustodyCommand, economicCustodyOpening, replayEconomicCustody } from '../../orchestration/src/mandate-finance';
import type { PeMutationContext } from './types';
export type EconomicRecordKind = 'PREREGISTRATION' | 'SOURCE' | 'ASSIGNMENT' | 'EXPOSURE' | 'MEASUREMENT' | 'VALUATION' | 'COST' | 'ASSESSMENT' | 'AGGREGATION' | 'CORRECTION' | 'INVALIDATION' | 'COMPUTE' | 'BENCHMARK_REGISTRATION' | 'BENCHMARK_ASSESSMENT';
export interface StoredEconomicRecord {
    ref: {
        owner: 'S7';
        id: string;
        version: string;
        contentDigest: string;
    };
    kind: EconomicRecordKind;
    estimandId: string | null;
    revisionOf: string | null;
    tenantId: string;
    principalId: string;
    validAt: string;
    knowledgeAt: string;
    payload: Record<string, unknown>;
    event: Record<string, unknown>;
    protectedReceipt: null;
    executionAuthorityGranted: false;
}
export const economicActor = (ctx: PeMutationContext) => ctx.auth.employeeId ?? ctx.auth.userId;
const denied = (): never => { throw new LedgerFault(404, 'ECONOMIC_CONTEXT_UNAVAILABLE'); };
const bounded = (value: unknown) => {
    if (Buffer.byteLength(canonicalEconomic(value)) > 8 * 1024 * 1024)
        throw new LedgerFault(413, 'ECONOMIC_RECORD_LIMIT');
};
export async function authorizeEconomicActor(ctx: PeMutationContext, c: pg.PoolClient, write: boolean) {
    if (economicActor(ctx) !== ctx.auth.userId || write && ctx.auth.role !== 'owner')
        denied();
    const row = await c.query("SELECT role FROM finnor_os.users WHERE tenant_id=$1 AND id=$2 AND status='active'" + (write ? ' FOR SHARE' : ''), [ctx.auth.tenantId, economicActor(ctx)]);
    if (row.rowCount !== 1 || write && row.rows[0].role !== 'owner')
        denied();
}
function decode(row: any): StoredEconomicRecord {
    const value = row.body as StoredEconomicRecord;
    if (!value.ref || !value.event || typeof value.ref !== 'object' || typeof value.event !== 'object')
        throw new LedgerFault(503, 'ECONOMIC_STORAGE_PREIMAGE_INVALID');
    const { ref, event, protectedReceipt, executionAuthorityGranted, ...content } = value;
    const { eventId, ...eventContent } = event;
    // Content hashes authenticate bytes, not their SQL ownership, history cut,
    // or authority. Bind the mirrored columns and ordinary event explicitly.
    if (ref.owner !== 'S7' || ref.id !== row.record_id || ref.contentDigest !== row.content_digest
        || value.tenantId !== row.tenant_id || value.principalId !== row.principal_id
        || value.kind !== row.kind || value.estimandId !== row.estimand_id || value.revisionOf !== row.revision_of
        || Date.parse(value.validAt) !== new Date(row.valid_at).getTime()
        || Date.parse(value.knowledgeAt) !== new Date(row.knowledge_at).getTime()
        || protectedReceipt !== null || executionAuthorityGranted !== false
        || event.semanticOwner !== 'S7' || event.tenantId !== value.tenantId || event.principalId !== value.principalId
        || event.revisionRef !== ref.id || event.contentDigest !== ref.contentDigest
        || event.protectedReceipt !== null || event.appendAuthorityGranted !== false || event.executionAuthorityGranted !== false
        || eventId !== `s7-event:${ownerTransportHash(eventContent)}`
        || (ref.version === 's7-economic-record-v2' ? ownerTransportHash({ schema: 'finnor.s7.semantic-content.v2', canonicalPayload: canonicalEconomic(content) }) : ownerTransportHash(content)) !== ref.contentDigest
        || ownerTransportHash(event) !== ownerTransportHash(row.event))
        throw new LedgerFault(503, 'ECONOMIC_STORAGE_PREIMAGE_INVALID');
    return value;
}
export async function readStoredEconomicRecord(ctx: PeMutationContext, id: string) {
    if (typeof id !== 'string' || id.length > 4096)
        denied();
    return withTenantTransaction(ctx.auth.tenantId, { userId: economicActor(ctx), readOnly: true }, async (_db, c) => {
        await authorizeEconomicActor(ctx, c, false);
        const row = (await c.query('SELECT * FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND principal_id=$2 AND record_id=$3', [ctx.auth.tenantId, economicActor(ctx), id])).rows[0];
        if (!row)
            denied();
        return decode(row);
    });
}
interface StoredWorkComputeInput {
    workId: string; episodeIds: string[]; schema: string;
    excludeWorkObservations?: boolean;
}
function validateStoredWorkComputeInput(input: StoredWorkComputeInput) {
    if (!input.workId || !input.schema || input.episodeIds.length < 1 || input.episodeIds.length > 2
        || new Set(input.episodeIds).size !== input.episodeIds.length)
        denied();
}
/** Bounded immutable compute history for one owned Work. The economic owner
 * validates every preimage; consumers cannot read raw unverified cost bodies. */
export async function listStoredWorkCompute(ctx: PeMutationContext, input: StoredWorkComputeInput) {
    validateStoredWorkComputeInput(input);
    return withTenantTransaction(ctx.auth.tenantId, { userId: economicActor(ctx), readOnly: true },
        async (_db, c) => listStoredWorkComputeTx(ctx, input, c));
}
/** Use only an existing authenticated tenant transaction; do not acquire,
 * commit or release another connection while its caller holds the pool slot. */
export async function listStoredWorkComputeTx(ctx: PeMutationContext, input: StoredWorkComputeInput, c: pg.PoolClient) {
    validateStoredWorkComputeInput(input);
    await authorizeEconomicActor(ctx, c, false);
    if (!(await c.query(`SELECT id FROM finnor_os.works
            WHERE tenant_id=$1 AND id=$2 AND created_by=$3`,
        [ctx.auth.tenantId, input.workId, economicActor(ctx)])).rows[0]) denied();
    const rows = (await c.query(`SELECT * FROM finnor_os.s7_economic_records
            WHERE tenant_id=$1 AND principal_id=$2 AND kind='COMPUTE'
              AND body->'payload'->>'schema'=$3 AND body->'payload'->>'workId'=$4
              AND body->'payload'->>'episodeId'=ANY($5::text[])
              AND (NOT $6::boolean OR body->'payload'->>'purpose' IS DISTINCT FROM 'WORK_OBSERVATION')
            ORDER BY knowledge_at,record_id LIMIT 1025`,
        [ctx.auth.tenantId, economicActor(ctx), input.schema, input.workId, input.episodeIds, input.excludeWorkObservations ?? false])).rows;
    return { records: rows.slice(0, 1024).map(decode), complete: rows.length <= 1024,
        ...(rows.length > 1024 ? { reason: 'ECONOMIC_WORK_COMPUTE_HISTORY_BOUND' } : {}),
        executionAuthorityGranted: false as const };
}
/** Work preparation precedes the first compiler episode. These immutable
 * measurements retain their observed null episode; the X1 consumer binds the
 * owned Work to its actual original parent without rewriting those records. */
export async function listStoredWorkPreparationCompute(ctx:PeMutationContext,workId:string,options?:{excludeWorkObservations?:boolean}, client?: pg.PoolClient){
    if(!/^[a-f0-9-]{36}$/i.test(workId))denied();
    const read = async (c: pg.PoolClient) => {
        await authorizeEconomicActor(ctx,c,false);
        if(!(await c.query('SELECT id FROM finnor_os.works WHERE tenant_id=$1 AND id=$2 AND created_by=$3',
            [ctx.auth.tenantId,workId,economicActor(ctx)])).rows[0])denied();
        const rows=(await c.query(`SELECT * FROM finnor_os.s7_economic_records
            WHERE tenant_id=$1 AND principal_id=$2 AND kind='COMPUTE'
              AND body->'payload'->>'schema'='finnor.x1.api-preparation-compute.v1'
              AND body->'payload'->>'workId'=$3 AND body->'payload'->'episodeId'='null'::jsonb
              AND (NOT $4::boolean OR body->'payload'->>'purpose' IS DISTINCT FROM 'WORK_OBSERVATION')
            ORDER BY knowledge_at,record_id LIMIT 1025`,[ctx.auth.tenantId,economicActor(ctx),workId,options?.excludeWorkObservations ?? false])).rows;
        return {records:rows.slice(0,1024).map(decode),complete:rows.length<=1024,
            ...(rows.length>1024?{reason:'ECONOMIC_WORK_PREPARATION_HISTORY_BOUND'}:{}),executionAuthorityGranted:false as const};
    };
    return client ? read(client) : withTenantTransaction(ctx.auth.tenantId,
        { userId: economicActor(ctx), readOnly: true }, (_db, c) => read(c));
}
export async function listStoredEconomicHistory(ctx: PeMutationContext, estimandId: string, knowledgeAt?: string, fieldTestEntryCut?: string) {
    const cut = knowledgeAt ?? new Date().toISOString();
    if (!Number.isFinite(Date.parse(cut)) || Date.parse(cut) > Date.now() + 1000)
        throw new LedgerFault(400, 'ECONOMIC_KNOWLEDGE_CUT_INVALID');
    const history = await withTenantTransaction(ctx.auth.tenantId, { userId: economicActor(ctx), readOnly: true }, async (_db, c) => {
        await authorizeEconomicActor(ctx, c, false);
        const tracking = (await c.query('SHOW track_commit_timestamp')).rows[0].track_commit_timestamp;
        if (tracking !== 'on')
            return { records: [], knowledgeAt: cut, complete: false, reason: 'COMMIT_VISIBILITY_UNAVAILABLE', executionAuthorityGranted: false as const };
        const gaps = (await c.query('SELECT count(*)::int n FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND principal_id=$2 AND (estimand_id=$3 OR record_id=$3) AND knowledge_at<=$4::timestamptz AND pg_xact_commit_timestamp(xmin) IS NULL', [ctx.auth.tenantId, economicActor(ctx), estimandId, cut])).rows[0].n;
        const rows = await c.query(`SELECT *, (body->'payload' ? 'entryKind' AND pg_xact_commit_timestamp(xmin)>$5::timestamptz) AS later_field_test_entry
            FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND principal_id=$2 AND (estimand_id=$3 OR record_id=$3)
            AND knowledge_at<=$4::timestamptz AND pg_xact_commit_timestamp(xmin)<=$4::timestamptz
            ORDER BY knowledge_at,record_id LIMIT 4097`, [ctx.auth.tenantId, economicActor(ctx), estimandId, cut, fieldTestEntryCut ?? null]);
        if (rows.rows.length > 4096)
            throw new LedgerFault(413, 'ECONOMIC_HISTORY_LIMIT');
        const records = rows.rows.map(decode);
        const reason = gaps ? 'COMMIT_VISIBILITY_RETENTION_GAP' : undefined;
        return { records, knowledgeAt: cut, complete: !reason, ...(reason ? {reason} : {}),
            ...(fieldTestEntryCut ? { hasFieldTestEntriesCommittedAfterCut: rows.rows.some(row => row.later_field_test_entry === true) } : {}),
            executionAuthorityGranted: false as const };
    });
    // Preserve immutable history for audit. Only qualification against a
    // particular field cut needs the live Work check, outside the transaction.
    if (!fieldTestEntryCut || !history.complete) return history;
    if (history.records.some(isStoredFinanceCustodyRecord))
        return {...history, complete:false, reason:'FINANCE_CUSTODY_RECONCILIATION_REQUIRED'};
    const origin = history.records.find(row => row.ref.id === estimandId);
    const input = (origin?.payload.mandate as {episodeId?:string} | undefined)?.episodeId;
    if (origin && input && /^[a-f0-9-]{36}$/i.test(input)) {
        const { isWorkAssessmentCurrent } = await import('./mandate-finance');
        if (!await isWorkAssessmentCurrent(ctx,origin,history.records,fieldTestEntryCut,input))
            return {...history,complete:false,reason:'FIELD_REVIEW_OUTSTANDING'};
    }
    return history;
}
export interface EconomicRecordInput {
    kind: EconomicRecordKind;
    payload: Record<string, unknown>;
    rightsRef: string;
    idempotencyKey: string;
    estimandId?: string;
    revisionOf?: string;
    validAt: string;
    horizon: 'H0' | 'H1' | 'H2';
    uncertainty: string;
    dependencies?: Array<{
        owner: string;
        id: string;
        version: string;
        contentDigest: string;
    }>;
    semanticRequestDigest?: string;
    freezeBefore?: string;
}
export async function persistEconomicRecord(ctx: PeMutationContext, input: EconomicRecordInput) {
    return withTenantTransaction(ctx.auth.tenantId, { userId: economicActor(ctx) }, async (_db, c) => persistEconomicRecordTx(ctx, input, c));
}

const FINANCE_CUSTODY_SCHEMA = 'finnor.s7.finance-custody-event.v1';
type FinanceCustodyOpen = ReturnType<typeof economicCustodyOpening.parse>;
export type FinanceCustodyWrite = FinanceCustodyOpen | EconomicCustodyCommand;
export type FinanceCustodyCredential = {
    ref:EconomicRef; principalId:string; receiptId:string; receiptDigest:string; appendAt:string;
};
type CustodyState = ReturnType<typeof replayEconomicCustody>;
type CustodyPayload = {
    schema:typeof FINANCE_CUSTODY_SCHEMA; sequence:number; command:FinanceCustodyWrite;
    credential:FinanceCustodyCredential | null;
};
export function isStoredFinanceCustodyRecord(record: StoredEconomicRecord) {
    return record.payload.schema === FINANCE_CUSTODY_SCHEMA;
}

async function financeCustodyHistoryTx(ctx:PeMutationContext, c:pg.PoolClient, registrationId:string) {
    const rows = await c.query(`SELECT * FROM finnor_os.s7_economic_records
        WHERE tenant_id=$1 AND principal_id=$2 AND estimand_id=$3 AND body #>> '{payload,schema}'=$4
        ORDER BY (body #>> '{payload,sequence}')::integer LIMIT 4097`,
    [ctx.auth.tenantId,economicActor(ctx),registrationId,FINANCE_CUSTODY_SCHEMA]);
    if (rows.rows.length > 4096) throw new LedgerFault(413,'FINANCE_CUSTODY_HISTORY_LIMIT');
    const records = rows.rows.map(decode);
    const payloads = records.map((record, index) => {
        const payload = record.payload as unknown as CustodyPayload;
        if (payload.sequence !== index || record.revisionOf !== (records[index-1]?.ref.id ?? null) ||
            (index === 0) !== (payload.command?.kind === 'OPEN'))
            throw new LedgerFault(503,'FINANCE_CUSTODY_HISTORY_INVALID');
        return payload;
    });
    return {records,payloads};
}

async function projectCustody(open:FinanceCustodyOpen, entries:readonly EconomicCustodyCommand[]):Promise<CustodyState> {
    const { replayEconomicCustody, EconomicCustodyFault } = await import('../../orchestration/src/mandate-finance');
    try { return replayEconomicCustody(open.scope,entries); }
    catch (error) {
        if (error instanceof EconomicCustodyFault) throw new LedgerFault(409,error.code);
        throw error;
    }
}

export async function readStoredFinanceCustody(ctx:PeMutationContext, registrationId:string) {
    return withTenantTransaction(ctx.auth.tenantId,{userId:economicActor(ctx),readOnly:true},async (_db,c) => {
        await authorizeEconomicActor(ctx,c,false);
        const {records,payloads} = await financeCustodyHistoryTx(ctx,c,registrationId);
        const opening = payloads[0]?.command;
        if (opening?.kind !== 'OPEN') return null;
        const events = payloads.slice(1).map(payload => payload.command as EconomicCustodyCommand);
        return {opening, head:records.at(-1)!.ref, state:await projectCustody(opening,events)};
    });
}

export async function appendStoredFinanceCustody(ctx:PeMutationContext, input:{
    registrationId:string; command:FinanceCustodyWrite; credential:FinanceCustodyCredential | null;
}) {
    const {registrationId,command,credential} = input;
    const kind = command.kind === 'REVERSE' || command.kind === 'WITHDRAW' ? 'CORRECTION' : 'SOURCE';
    const idempotencyKey = 'finance-custody:' + ownerTransportHash([registrationId, command.eventId]);
    const semanticRequestDigest = ownerTransportHash({command,proof:credential?.ref ?? null});
    return withTenantTransaction(ctx.auth.tenantId,{userId:economicActor(ctx)},async (_db,c) => {
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`s7-economic:${ctx.auth.tenantId}:${economicActor(ctx)}`]);
        await authorizeEconomicActor(ctx,c,true);
        const row = (await c.query(`SELECT * FROM finnor_os.s7_economic_records
            WHERE tenant_id=$1 AND principal_id=$2 AND record_id=$3`,
        [ctx.auth.tenantId,economicActor(ctx),registrationId])).rows[0];
        if (!row) return denied();
        const registration = decode(row), rightsRef = registration.event.rightsRef;
        if (registration.kind !== 'PREREGISTRATION' || registration.payload.mode !== 'PROSPECTIVE' ||
            (registration.payload.mandate as {schema?:string} | undefined)?.schema !== 'finnor.field-test-mandate.v1' ||
            typeof rightsRef !== 'string') return denied();
        const {records,payloads} = await financeCustodyHistoryTx(ctx,c,registrationId);
        const previous = payloads.findIndex(item => item.command.eventId === command.eventId);
        if (previous !== -1) {
            const saved = payloads[previous]!;
            if (ownerTransportHash({command:saved.command,proof:saved.credential?.ref ?? null}) !== semanticRequestDigest)
                throw new LedgerFault(409,'ECONOMIC_IDEMPOTENCY_CONFLICT');
            return {record:records[previous]!,semanticReplay:true};
        }
        if (records.length >= 4096) throw new LedgerFault(413,'FINANCE_CUSTODY_HISTORY_LIMIT');
        const open = command.kind === 'OPEN' ? command : payloads[0]?.command;
        if (open?.kind !== 'OPEN' || (command.kind === 'OPEN' && records.length))
            throw new LedgerFault(409,'FINANCE_CUSTODY_OPEN_CONFLICT');

        const expectedSigner = command.kind === 'OPEN' ? open.issuers.CLOSE :
            command.kind === 'ENDORSE' ? open.issuers[command.purpose] :
            command.kind === 'WITHDRAW' ? command.endorserPrincipalId : null;
        if ((credential?.principalId ?? null) !== expectedSigner ||
            (command.kind === 'ENDORSE' && command.endorserPrincipalId !== expectedSigner) ||
            (credential && !(Date.parse(credential.appendAt) >= Date.parse(command.at))))
            throw new LedgerFault(409,'FINANCE_CUSTODY_PROOF_BINDING_INVALID');
        const { now } = (await c.query("SELECT clock_timestamp() AS now")).rows[0] as {now:Date};
        if (Date.parse(command.at) > now.getTime() || (credential && Date.parse(credential.appendAt) > now.getTime()))
            throw new LedgerFault(409,'FINANCE_CUSTODY_FUTURE_EVIDENCE');
        if (command.kind === 'REVERSE' && now.getTime() >= Date.parse(open.scope.tailEndExclusiveAt))
            throw new LedgerFault(409,'FINANCE_REVERSAL_OUTSIDE_TAIL');
        const events = payloads.slice(1).map(payload => payload.command as EconomicCustodyCommand);
        if (command.kind !== 'OPEN') events.push(command);
        const state = await projectCustody(open,events);
        const artifact = command.kind === 'CLOSE' ? {close:state.close} : command.kind === 'REVERSE' ? {
            compensatingJournal:state.journals.at(-1), allocationReweightSignal:state.allocationReweightSignals.at(-1),
        } : {};
        return persistEconomicRecordTx(ctx,{
            kind,rightsRef,semanticRequestDigest,idempotencyKey,estimandId:registrationId,
            ...(records.length ? {revisionOf:records.at(-1)!.ref.id} : {}),
            ...(command.kind === 'OPEN' ? {freezeBefore:open.scope.periodStartAt} : {}),
            payload:{schema:FINANCE_CUSTODY_SCHEMA,sequence:records.length,command,credential,...artifact},
            validAt:command.at,horizon:'H1',uncertainty:'INDEPENDENT_FINANCE_CUSTODY',
            dependencies:credential ? [credential.ref] : [],
        },c);
    });
}

/** Native domain publication and S7's original record/delivery origins commit
 * together, without a second notice ledger or a post-commit crash gap. */
export async function persistEconomicRecordTx(ctx: PeMutationContext, input: EconomicRecordInput, c: pg.PoolClient) {
    bounded(input);
    if (!Number.isFinite(Date.parse(input.validAt)) || typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length < 1 || input.idempotencyKey.length > 256 || !input.rightsRef)
        throw new LedgerFault(400, 'ECONOMIC_RECORD_INVALID');
    const digest = input.semanticRequestDigest ?? ownerTransportHash(input);
    if (!/^[a-f0-9]{64}$/.test(digest))
        throw new LedgerFault(400, 'ECONOMIC_REQUEST_DIGEST_INVALID');
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`s7-economic:${ctx.auth.tenantId}:${economicActor(ctx)}`]);
    await authorizeEconomicActor(ctx, c, true);
    const prior = (await c.query('SELECT * FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND principal_id=$2 AND kind=$3 AND idempotency_key=$4', [ctx.auth.tenantId, economicActor(ctx), input.kind, input.idempotencyKey])).rows[0];
    if (prior) {
        if (prior.request_digest !== digest)
            throw new LedgerFault(409, 'ECONOMIC_IDEMPOTENCY_CONFLICT');
        return { record: decode(prior), semanticReplay: true };
    }
    let financeInput: string | undefined;
    for (const id of [input.estimandId, input.revisionOf].filter((v): v is string => !!v)) {
        const row = (await c.query('SELECT * FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND principal_id=$2 AND record_id=$3', [ctx.auth.tenantId, economicActor(ctx), id])).rows[0];
        if (!row)
            denied();
        if (id === input.estimandId && row.kind !== 'PREREGISTRATION')
            throw new LedgerFault(400, 'ECONOMIC_ESTIMAND_REQUIRED');
        if (id === input.estimandId && row.body.payload.mandate?.schema === 'finnor.field-test-mandate.v1')
            financeInput = row.body.payload.mandate.episodeId;
        if (id === input.revisionOf && input.estimandId && row.estimand_id !== input.estimandId && row.record_id !== input.estimandId)
            throw new LedgerFault(409, 'ECONOMIC_REVISION_CONTEXT_MISMATCH');
    }
    const knowledgeAt = (await c.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS now")).rows[0].now as string;
    if (input.freezeBefore && Date.parse(knowledgeAt) >= Date.parse(input.freezeBefore))
        throw new LedgerFault(409, 'ECONOMIC_PREREGISTRATION_DEADLINE_PASSED');
    const content = { kind: input.kind, estimandId: input.estimandId ?? null, revisionOf: input.revisionOf ?? null, tenantId: ctx.auth.tenantId, principalId: economicActor(ctx), validAt: input.validAt, knowledgeAt, payload: input.payload };
    const encodedContent = { schema: 'finnor.s7.semantic-content.v2', canonicalPayload: canonicalEconomic(content) };
    const contentDigest = ownerTransportHash(encodedContent), ref = { owner: 'S7' as const, id: `economic-record:${contentDigest}`, version: 's7-economic-record-v2', contentDigest };
    const dependencies = input.dependencies ?? [];
    if (dependencies.length > 4096)
        throw new LedgerFault(413, 'ECONOMIC_DEPENDENCY_LIMIT');
    const cuts = dependencies.length <= 256 ? [] : Array.from({ length: Math.ceil(dependencies.length / 256) }, (_, i) => { const content = { schema: 'finnor.s7.dependency-cut.v1', tenantId: ctx.auth.tenantId, principalId: economicActor(ctx), references: dependencies.slice(i * 256, (i + 1) * 256) }; const digest = ownerTransportHash(content); return { owner: 'S7', id: 'economic-dependency-cut:' + digest, version: 's7-dependency-cut-v1', contentDigest: digest, content }; });
    const eventDependencies = cuts.length ? cuts : dependencies;
    const compute = input.payload.computeInvocation as any;
    const computeReference = compute ? { owner: 'S7', id: compute.id, version: 's7-model-compute-v1', contentDigest: ownerTransportHash(compute), content: compute } : null;
    const type = input.kind === 'SOURCE' ? 'MEASUREMENT' : input.kind === 'BENCHMARK_REGISTRATION' ? 'PREREGISTRATION' : input.kind === 'BENCHMARK_ASSESSMENT' ? 'ASSESSMENT' : input.kind;
    const parents = input.revisionOf ? (await c.query('SELECT event FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND principal_id=$2 AND record_id=$3', [ctx.auth.tenantId, economicActor(ctx), input.revisionOf])).rows.map(row => row.event.eventId) : [];
    const eventBody = { schema: 'finnor.s7.experience.v1', semanticOwner: 'S7', type, episodeId: input.estimandId ?? ref.id, tenantId: ctx.auth.tenantId, principalId: economicActor(ctx), rightsRef: input.rightsRef, preparedParentRefs: parents, causalParents: [], revisionRef: ref.id, contentDigest, validAt: input.validAt, knowledgeAt, dependencyRefs: eventDependencies.map(r => r.id), freshnessRef: ref.id, uncertainty: input.uncertainty, horizon: input.horizon, provenanceRefs: eventDependencies.map(({ owner, id, version, contentDigest }) => ({ owner, id, version, contentDigest })), modelComputeRef: computeReference?.id ?? null, detail: encodedContent, protectedReceipt: null, appendAuthorityGranted: false, executionAuthorityGranted: false };
    const event = { ...eventBody, eventId: `s7-event:${ownerTransportHash(eventBody)}` };
    const record: StoredEconomicRecord = { ...content, ref, event, protectedReceipt: null, executionAuthorityGranted: false };
    bounded(record);
    await c.query('INSERT INTO finnor_os.s7_economic_records(tenant_id,principal_id,record_id,kind,estimand_id,revision_of,idempotency_key,request_digest,content_digest,valid_at,knowledge_at,body,event) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb)', [ctx.auth.tenantId, economicActor(ctx), ref.id, input.kind, input.estimandId ?? null, input.revisionOf ?? null, input.idempotencyKey, digest, contentDigest, input.validAt, knowledgeAt, JSON.stringify(record), JSON.stringify(event)]);
    const identity = { semanticOwner: 'S7', tenantId: ctx.auth.tenantId, principalId: economicActor(ctx) };
    await enqueueOwnerDeliveryInTransaction(c, identity, { kind: 'REFERENCE', identity: ref.id, payload: { reference: { ...ref, content: encodedContent }, rightsRefs: [input.rightsRef], ...((cuts.length || computeReference) ? { relatedReferences: [...cuts, ...(computeReference ? [computeReference] : [])] } : {}) } });
    await enqueueOwnerDeliveryInTransaction(c, identity, { kind: 'EVENT', identity: event.eventId, payload: { event, references: [] } });
    if (financeInput && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(financeInput) &&
        (input.payload.entryKind || input.payload.schema === FINANCE_CUSTODY_SCHEMA ||
            ['ASSESSMENT','COST','CORRECTION','INVALIDATION','VALUATION'].includes(input.kind))) {
        const work = (await c.query(`SELECT w.id FROM finnor_os.works w JOIN finnor_os.work_inputs i
            ON i.tenant_id=w.tenant_id AND i.work_id=w.id
            WHERE w.tenant_id=$1 AND i.id=$2 AND i.created_by=$3 AND w.created_by=$3`,
            [identity.tenantId,financeInput,identity.principalId])).rows[0];
        if (work) await publishFinanceRecheckTx(c,identity.tenantId,work.id,financeInput,ref.contentDigest);
    }
    return { record, semanticReplay: false };
}

/** The existing event fabric is a wake-up hint only. No reviewer text,
 * financial data or authority passes to an ordinary Work subscriber.
 * S7 and W2 each publish on their own transaction, so retries and rollbacks
 * share the exact fate of the immutable observation. */
export async function publishFinanceRecheckTx(c: pg.PoolClient, tenantId: string, workId: string,
    inputId: string, digest: string) {
    const source = 'mandate_finance', eventType = 'finance.recheck_required';
    const result = await ingestIntegrationEventTx(transactionDb(c), {
        tenantId,workId,source,sourceEventId:digest,eventType,resource:{type:'work',id:workId},correlationId:inputId,
        trustClass:'trusted_runtime',payload:{executionAuthorityGranted:false},
    });
    if (result.duplicate) {
        const same = await c.query(`SELECT 1 FROM finnor_os.integration_events WHERE tenant_id=$1 AND id=$2
          AND work_id=$3 AND event_type=$4 AND resource_type='work' AND resource_id=$3 AND correlation_id=$5
          AND trust_class='trusted_runtime' AND payload='{"executionAuthorityGranted":false}'::jsonb`,
          [tenantId,result.eventId,workId,eventType,inputId]);
        if (!same.rowCount) throw new LedgerFault(409,'FINANCE_EVENT_IDENTITY_CONFLICT');
    }
}
/** Replays the original semantic request without recomputing a newer assessment. */
export async function readEconomicReplay(ctx: PeMutationContext, kind: EconomicRecordKind, key: string, requestDigest: string) {
    return withTenantTransaction(ctx.auth.tenantId, { userId: economicActor(ctx) }, async (_db, c) => {
        await authorizeEconomicActor(ctx, c, true);
        const row = (await c.query('SELECT * FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND principal_id=$2 AND kind=$3 AND idempotency_key=$4', [ctx.auth.tenantId, economicActor(ctx), kind, key])).rows[0];
        if (!row)
            return null;
        if (row.request_digest !== requestDigest)
            throw new LedgerFault(409, 'ECONOMIC_IDEMPOTENCY_CONFLICT');
        return { record: decode(row), semanticReplay: true };
    });
}
/** A nonrecursive immutable history cut; original records remain independently readable. */
export function economicHistoryManifest(history: Awaited<ReturnType<typeof listStoredEconomicHistory>>) { return { ...history, records: history.records.map(r => ({ ref: r.ref, kind: r.kind, estimandId: r.estimandId, revisionOf: r.revisionOf, validAt: r.validAt, knowledgeAt: r.knowledgeAt, eventId: String(r.event.eventId) })) }; }

/** Monetary notices change current qualification without rewriting a historical score. */
export const ECONOMIC_MONETARY_NOTICE_KINDS = new Set(['COST', 'CORRECTION', 'VALUATION']);
type NoticeMember = Pick<StoredEconomicRecord,'kind'|'knowledgeAt'|'ref'>;
type NoticeCut = { knowledgeAt: string; complete: boolean; records: NoticeMember[] };

/** The pinned benchmark passes this result directly to the notice check.
 * Keep the actual visible membership with the timestamp across that call. */
export function economicAssessmentKnowledgeCut(record: StoredEconomicRecord): NoticeCut {
    const manifest = record.payload.nativeHistory as ReturnType<typeof economicHistoryManifest> | undefined;
    const inputs = record.payload.inputs as {assessedAt?: string} | undefined;
    return {
        knowledgeAt: manifest?.knowledgeAt ?? inputs?.assessedAt ?? record.knowledgeAt,
        complete: manifest?.complete !== false,
        records: manifest?.records ?? [],
    };
}

/** Compare both directions. Equal or backdated occurrence times cannot
 * establish that an assessment actually saw an immutable cost or notice. */
export function economicHistoryHasNewNotices(history: { records: NoticeMember[]; complete?: boolean },
    assessment: StoredEconomicRecord | NoticeCut): boolean {
    const original = 'payload' in assessment ? economicAssessmentKnowledgeCut(assessment) : assessment;
    const cut = Date.parse(original.knowledgeAt);
    if (history.complete === false || !original.complete || !Number.isFinite(cut)) return true;
    const known = new Map<string,NoticeMember>();
    for (const row of original.records) {
        if (!ECONOMIC_MONETARY_NOTICE_KINDS.has(row.kind)) continue;
        if (known.has(row.ref.id)) return true;
        known.set(row.ref.id,row);
    }
    for (const row of history.records) {
        if (!ECONOMIC_MONETARY_NOTICE_KINDS.has(row.kind)) continue;
        const saved = known.get(row.ref.id);
        if (!saved || saved.kind !== row.kind || saved.knowledgeAt !== row.knowledgeAt ||
            !(Date.parse(row.knowledgeAt) <= cut) || saved.ref.contentDigest !== row.ref.contentDigest ||
            saved.ref.owner !== row.ref.owner || saved.ref.version !== row.ref.version) return true;
        known.delete(row.ref.id);
    }
    return known.size !== 0;
}

/** Read the original W2 observation and its separately signed response under
 * the same RLS principal. No protected write can originate from this read.
 * An ordinary response alone cannot qualify a ledger or grant S8 admission. */
export async function financeReviewTx(c: pg.PoolClient, tenant: string, owner: string, input: string, subject: string) {
    const { rows } = await c.query<{
        key: string; basis: string; line: string; reason: string; desired: string; signer: string;
        at: string; prior: string | null; successor: string | null; response: string | null;
        reviewer: string | null; comparison: string | null;
    }>(`SELECT e.request_digest AS key, x.obj->>'basis' AS basis, x.obj->>'lineId' AS line,
        x.obj->>'reason' AS reason,x.obj->>'desiredEvidence' AS desired,x.obj->>'signer' AS signer,
        x.obj->>'at' AS at,x.obj->>'assessmentId' AS prior, a.record_id AS successor,
        d.request_digest AS response,d.body->>'authenticatedPrincipal' AS reviewer,
        d.body #>> '{financeReassessment,comparisonDigest}' AS comparison
      FROM finnor_os.w2_programs p
      JOIN finnor_os.w2_events e ON e.tenant_id=p.tenant_id AND e.program_id=p.id AND e.principal_id=p.principal_id
      CROSS JOIN LATERAL (SELECT e.body->'financeChallenge' AS obj) x
      JOIN finnor_os.s7_economic_records r ON r.tenant_id=p.tenant_id AND r.principal_id=p.principal_id AND r.record_id=$4
      LEFT JOIN finnor_os.s7_economic_records a ON a.tenant_id=r.tenant_id AND a.principal_id=r.principal_id
        AND a.estimand_id=r.record_id AND a.kind='ASSESSMENT' AND a.revision_of=x.obj->>'assessmentId'
        AND a.body #>> '{payload,reconciliation,priorReconciliationRef,id}'=a.revision_of
        AND a.body #>> '{payload,reconciliation,mandateRef,id}'=r.record_id
        AND a.body #>> '{payload,reconciliation,fieldAttributionLedger,claimCurrent}'='true'
        AND a.event->>'rightsRef'=r.event->>'rightsRef'
        AND (a.body #>> '{payload,historyKnowledgeAt}')::timestamptz >= pg_xact_commit_timestamp(e.xmin)
        AND pg_xact_commit_timestamp(a.xmin) <= clock_timestamp()
      LEFT JOIN LATERAL (
        SELECT v.request_digest,v.body FROM finnor_os.w2_events v
        JOIN finnor_os.w2_assignment_heads h ON h.tenant_id=v.tenant_id AND h.program_id=v.program_id
          AND h.assignment_id=v.body #>> '{observation,assignmentId}' AND h.state IN ('DELIVERED','VERIFIED','CLOSED')
          AND h.recipient_principal_id::text=v.body->>'authenticatedPrincipal'
          AND h.body->>'termsDigest'=v.body #>> '{observation,termsDigest}'
        JOIN finnor_os.users u ON u.tenant_id=p.tenant_id AND u.id=h.recipient_principal_id AND u.status='active'
        WHERE v.tenant_id=p.tenant_id AND v.program_id=p.id AND v.principal_id=p.principal_id AND v.kind='DELIVERY'
          AND v.body #>> '{financeReassessment,challengeKey}'=e.request_digest
          AND v.body #>> '{financeReassessment,assessmentId}'=a.record_id
          AND v.body #>> '{financeReassessment,lineId}'=x.obj->>'lineId'
          AND v.body #>> '{financeReassessment,mandateId}'=r.record_id
          AND v.body->>'authenticatedPrincipal'<>x.obj->>'signer'
          AND EXISTS(SELECT 1 FROM jsonb_array_elements(r.body #> '{payload,mandate,priceLeakagePilot,sourceIssuers}') s
            WHERE s->>'owner'='CONTROL_SOURCE' AND s->>'principalId'=u.id::text)
          AND pg_xact_commit_timestamp(v.xmin) >= pg_xact_commit_timestamp(a.xmin)
      ) d ON true
      WHERE p.tenant_id=$1 AND p.principal_id=$2 AND p.work_input_id::text=$3
        AND e.kind='STATUS_OBSERVATION' AND e.body->>'action' IN ('RETURN','DISPUTE')
        AND x.obj->>'mandateId'=$4 AND x.obj->>'workId'=p.work_id::text AND x.obj->>'inputId'=$3
        AND x.obj->>'signer'=e.body->>'authenticatedPrincipal'
      ORDER BY (x.obj->>'basis'='SERVICE_ACCEPTANCE') DESC,e.created_at,e.event_id LIMIT 2`,[tenant,owner,input,subject]);
    const first = rows[0];
    if (!first) return null;
    // Multiple objections or competing successors require independent resolution.
    if (rows.length !== 1) return {...first, successor:null, response:null, reviewer:null, comparison:null};
    return first;
}
