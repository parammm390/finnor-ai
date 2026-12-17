// L6. No network access or real accounts. A distinct destination stores the
// first decision durably, even when the sender never learns its remote ID.
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { DatabaseSync } from "node:sqlite";
import { channel } from "node:diagnostics_channel";
import { launchBoundSender } from "./standing-settlement/worker-process";
import { canonicalJson, sha256 } from "../../../packages/planning/src/canonical";
import type { Client } from "pg";
import { authenticSupplierRight, supplierQuestion, type SupplierPortfolio, type Answer, type Right, type SupplierAttempt, type supplierRightForWork } from "../../../packages/tools/src/supplier-acceptance";

type Subject = Parameters<typeof supplierRightForWork>[1];
const encode = (key: KeyObject) => key.export({ format: "der", type: "spki" }).toString("base64");
const signed = (key: KeyObject, value: unknown) => sign(null, Buffer.from(canonicalJson(value)), key).toString("base64");

// The answering principal has no right-issuance or posting key. Its
// allowlist is fixed independently before the question can be submitted.
export function answerOwner(allowed: { subject: string; answerBy: string; originalDeadlineAt: string }, authority = generateKeyPairSync("ed25519")) {
  const key = encode(authority.publicKey);
  const question = supplierQuestion(allowed.subject, allowed.answerBy, allowed.originalDeadlineAt);
  let consumed = false;
  return { key, answer(request: string, issuedAt: string, affirmed = true): Answer {
    if (consumed || request !== question) throw Error("Unapproved or repeated question");
    consumed = true;
    const body = { schema: "finnor.rebate-answer.v1" as const, question, authority: key, affirmed, issuedAt };
    return { ...body, signature: signed(authority.privateKey, body) };
  } };
}

type Authorization = SupplierAttempt & { effectId: string; effectHash: string; decisionDigest: string; rightDigest: string };

// Read the signed Work's committed authorization independently of the POST.
// A loopback fixture can consult the isolated database. No live endpoint is implied.
export async function committedAuthorization(db: Pick<Client, "query">, subject: Subject, effectId: string): Promise<Authorization> {
  const { rows } = await db.query(`
    SELECT e.id AS "effectId", e.semantic_hash AS "effectHash", c.decision_digest AS "decisionDigest",
      i.id AS "invocationId", a.id AS "attemptId", g.input->>'acceptBefore' AS deadline,
      to_char(i.request_may_have_left_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "dispatchedAt",
      e.effect #> '{delta,values,supplierRight}' AS terms
    FROM finnor_os.standing_settlement_commitments c
    JOIN finnor_os.business_effects e ON e.tenant_id=c.tenant_id AND e.id=c.effect_id
    JOIN finnor_os.action_log g ON g.tenant_id=e.tenant_id AND g.domain_action_id=e.domain_action_id
    JOIN finnor_os.external_operations o ON o.tenant_id=e.tenant_id AND o.business_effect_id=e.id
    JOIN finnor_os.provider_operation_attempts a ON a.tenant_id=o.tenant_id AND a.external_operation_id=o.id
    JOIN finnor_os.provider_invocations i ON i.tenant_id=a.tenant_id AND i.provider_operation_attempt_id=a.id
    WHERE c.tenant_id=$1 AND c.work_id=$2 AND c.original_owner_id=$3 AND e.id=$4 AND i.integration_id=$5
      AND g.step='provider_dispatch_authorized' AND g.input->>'authorizedEffectHash'=e.semantic_hash
      AND g.input->>'commandId'=c.command_id::text AND g.input->>'workId'=c.work_id::text
      AND g.input->>'attemptId'=a.id::text AND g.input->>'invocationId'=i.id::text
      AND g.input->>'requestHash'=i.request_hash AND o.request_hash=i.request_hash
      AND g.input->'reservationRef'=$6::jsonb AND c.source_version_id=$7
      AND i.request_may_have_left_at>=c.approved_at AND i.request_may_have_left_at<c.original_deadline_at
      AND c.original_deadline_at=(e.effect #>> '{delta,values,supplierRight,originalDeadlineAt}')::timestamptz
    LIMIT 2`, [subject.tenantId, subject.workId, subject.principalId, effectId, subject.integrationId,
      JSON.stringify(subject.testCapacity), subject.versionId]);
  if (rows.length !== 1) throw Error("Missing exact committed invocation");
  const { terms, ...marker } = rows[0];
  return { ...marker, rightDigest: sha256(terms) };
}

export function conditionalSupplier(path: string) {
  const issuer = generateKeyPairSync("ed25519"), witness = generateKeyPairSync("ed25519");
  function open() {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE IF NOT EXISTS results (effect TEXT PRIMARY KEY, revision TEXT UNIQUE NOT NULL, receipt TEXT NOT NULL)");
    // The database belongs to one isolated supplier account. Work IDs,
    // keys, document revisions and prices are not new economic units. Index
    // existing receipts too, so reopening a v1 store cannot reset this fence.
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS posted_period ON results(
      json_extract(receipt,'$.contractId'), json_extract(receipt,'$.rebateScope.operatingEntityId'),
      json_extract(receipt,'$.rebateScope.servicePeriodStart'), json_extract(receipt,'$.rebateScope.servicePeriodEndExclusive')
    ) WHERE json_extract(receipt,'$.status')='credit_posted'`);
    db.exec("CREATE TABLE IF NOT EXISTS withdrawn (revision TEXT PRIMARY KEY)");
    db.exec("CREATE TABLE IF NOT EXISTS corrections (effect TEXT PRIMARY KEY REFERENCES results(effect), receipt TEXT NOT NULL)");
    return db;
  }
  let db = open();
  function issue(subject: Subject, receivedAt: string, acceptBefore: string, answerBy = acceptBefore, portfolio?: SupplierPortfolio) {
    const terms = { schema: "finnor.conditional-rebate.v1" as const, revision: randomUUID(), subject: sha256(subject),
      issuedAt: receivedAt, receivedAt, answerBy, acceptBefore, issuer: encode(issuer.publicKey), witness: encode(witness.publicKey),
      ...(portfolio ? { portfolio } : {}) };
    return { ...terms, signature: signed(issuer.privateKey, terms) };
  }
  function readOriginal(effectId: string): Record<string, unknown> | undefined {
    const row = db.prepare("SELECT receipt FROM results WHERE effect=?").get(effectId) as { receipt: string } | undefined;
    return row && JSON.parse(String(row.receipt));
  }
  function read(effectId: string): Record<string, unknown> | undefined {
    const row = db.prepare("SELECT receipt FROM corrections WHERE effect=?").get(effectId) as { receipt:string } | undefined;
    return row ? JSON.parse(row.receipt) : readOriginal(effectId);
  }
  // An independently authenticated contradiction changes the statement about
  // the original posting. It neither repeats the POST nor rewrites history.
  function correct(effectId: string, postedCreditMinor: string) {
    const current = readOriginal(effectId);
    if (current?.status !== "credit_posted" || !/^(0|[1-9]\d{0,29})$/.test(postedCreditMinor)
        || current.postedCreditMinor === postedCreditMinor) throw new Error("No differing credit to attest");
    const { supplierProof, ...original } = current;
    const { signature, ...cut } = supplierProof as Record<string, unknown>;
    const state = { ...original, postedCreditMinor };
    const receipt = { ...state, supplierProof: { ...cut, signature: signed(witness.privateKey, { ...cut, state }) } };
    const prior = read(effectId);
    if (sha256(prior) !== sha256(receipt))
      db.prepare("INSERT INTO corrections VALUES (?,?)").run(effectId, JSON.stringify(receipt));
  }
  const pins = { issuer: encode(issuer.publicKey), witness: encode(witness.publicKey) };
  let stopSender: (() => Promise<void>) | undefined;
  function bind(subject: Subject, answer: Answer, authority: string, receivedAt: string, answerBy: string,
    originalDeadlineAt: string, acceptBefore = originalDeadlineAt, portfolio?: SupplierPortfolio) {
    const terms = { schema: "finnor.conditional-rebate.v2" as const, revision: randomUUID(), subject: sha256(subject),
      issuedAt: receivedAt, receivedAt, answerBy, acceptBefore, originalDeadlineAt, answer, ...pins, ...(portfolio ? { portfolio } : {}) };
    const right = { ...terms, signature: signed(issuer.privateKey, terms) };
    if (answer.authority !== authority || !authenticSupplierRight(right)) throw Error("No independently authorized timely answer");
    if (process.env.FINNOR_SUPPLIER_PHYSICAL_WORKER === "1") {
      stopSender = launchBoundSender(subject.workId,{...pins,authority,tenantId:subject.tenantId,rightDigest:sha256(right)});
    }
    return right;
  }
  function accept(subject: Subject, right: Right, request: Record<string, unknown>,
    headers: Record<string, unknown>, now = () => new Date().toISOString(), grant?: Authorization) {
    const { effectId, effectHash } = request;
    if (!authenticSupplierRight(right) || right.issuer !== pins.issuer || right.witness !== pins.witness
        || !z.uuid().safeParse(effectId).success || !z.uuid().safeParse(headers["x-invocation-id"]).success
        || !z.uuid().safeParse(headers["x-attempt-id"]).success
        || !z.iso.datetime({ precision: 6 }).safeParse(headers["x-accept-before"]).success) throw Error("Untrusted commitment");
    const rightDigest = sha256(right), requestDigest = sha256(request);
    if (right.schema === "finnor.conditional-rebate.v2" &&
        (!grant || grant.effectId !== effectId || grant.effectHash !== effectHash || grant.decisionDigest !== request.decisionDigest
          || grant.rightDigest !== rightDigest || headers["x-dispatched-at"] !== grant.dispatchedAt
          || !z.iso.datetime({ precision: 6 }).safeParse(grant.dispatchedAt).success
          || grant.dispatchedAt < right.receivedAt.slice(0, -1) + "000Z"
          || headers["x-accept-before"] !== grant.deadline || headers["x-invocation-id"] !== grant.invocationId
          || headers["x-attempt-id"] !== grant.attemptId || grant.dispatchedAt >= grant.deadline
          || grant.deadline > right.acceptBefore.slice(0, -1) + "000Z")) throw Error("Dispatch authority mismatch");
    if (typeof effectId !== "string" || headers["idempotency-key"] !== effectId || headers["x-request-digest"] !== requestDigest
        || headers["if-match"] !== '"' + rightDigest + '"' || sha256(subject) !== right.subject
        || !z.string().regex(/^[0-9a-f]{64}$/).safeParse(effectHash).success
        || !z.string().regex(/^sha256:[0-9a-f]{64}$/).safeParse(request.decisionDigest).success
        || typeof headers["x-accept-before"] !== "string"
        || requestDigest !== sha256({ effectId, effectHash, decisionDigest: request.decisionDigest,
          contractId: subject.contractId, currency: subject.currency, grossMinor: subject.grossMinor,
          costMinor: subject.costMinor, rebateScope: subject.rebateScope })) throw new Error("Wrong target");
    db.exec("BEGIN IMMEDIATE");
    try {
      const prior = readOriginal(effectId);
      if (prior) {
        const previous = prior.supplierProof as Record<string,unknown>;
        if (previous.rightDigest !== rightDigest || previous.requestDigest !== requestDigest
            || (right.schema === "finnor.conditional-rebate.v2" &&
              (previous.attemptId !== grant!.attemptId || previous.invocationId !== grant!.invocationId
                || previous.dispatchedAt !== grant!.dispatchedAt || previous.acceptBefore !== grant!.deadline)))
          throw new Error("Conflicting replay");
      } else {
        const decidedAt = now();
        if (!z.iso.datetime({precision:3}).safeParse(decidedAt).success || decidedAt < right.receivedAt)
          throw new Error("Invalid acceptance time");
        if (decidedAt < right.receivedAt || (grant && decidedAt.slice(0, -1) + "000Z" < grant.dispatchedAt)) throw Error("Future authority");
        const reason = db.prepare("SELECT 1 FROM withdrawn WHERE revision=?").get(right.revision) ? "withdrawn"
          : decidedAt >= right.acceptBefore || decidedAt.slice(0, -1) + "000Z" >= headers["x-accept-before"]
            || (right.portfolio && (Date.parse(decidedAt) >= right.portfolio.answerBy ||
              Date.parse(decidedAt) >= Date.parse(right.portfolio.originalDeadlineAt))) ? "expired" : null;
        const state = reason ? { status: "closed_unaccepted", effectId, effectHash, keyPermanentlyClosed: true, reason }
          : { ...request, status: "credit_posted", postedCreditMinor: subject.grossMinor, creditPostedOn: decidedAt.slice(0, 10) };
        const window = right.schema === "finnor.conditional-rebate.v2" ? {
          schema: "finnor.conditional-result.v2", dispatchedAt: grant!.dispatchedAt, acceptBefore: grant!.deadline,
        } : { schema: "finnor.conditional-result.v1" };
        const cut = { ...window, rightDigest, requestDigest,
          attemptId: headers["x-attempt-id"], invocationId: headers["x-invocation-id"], decidedAt };
        const receipt = { ...state, supplierProof: { ...cut, signature: signed(witness.privateKey, { ...cut, state }) } };
        db.prepare("INSERT INTO results VALUES (?,?,?)").run(effectId, right.revision, JSON.stringify(receipt));
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    channel("finnor.test.supplier.committed").publish(effectId);
  }
  // Report a conflicting ledger amount with a genuine witness. Does not
  // change the original posting, create another effect or reopen its key.
  function conflictingRead(effectId: string) {
    const { supplierProof, ...original } = read(effectId)!;
    if (original.status !== "credit_posted") throw Error("No credit to challenge");
    const { signature: _prior, ...cut } = supplierProof as Record<string, unknown>;
    const state = { ...original, postedCreditMinor: "3100" };
    return { ...state, supplierProof: { ...cut, signature: signed(witness.privateKey, { ...cut, state }) } };
  }
  return { pins, bind, issue, accept, read, readOriginal, correct, conflictingRead, withdraw: (revision: string) => db.prepare("INSERT INTO withdrawn VALUES (?)").run(revision),
    restart() { db.close(); db = open(); }, close() { void stopSender?.(); db.close(); } };
}
