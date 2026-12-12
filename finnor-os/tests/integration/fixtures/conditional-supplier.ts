// L6. No network access or real accounts. A distinct destination stores the
// first decision durably, even when the sender never learns its remote ID.
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, sha256 } from "../../../packages/planning/src/canonical";
import type { supplierRightForWork } from "../../../packages/tools/src/supplier-acceptance";

type Subject = Parameters<typeof supplierRightForWork>[1];
const encode = (key: KeyObject) => key.export({ format: "der", type: "spki" }).toString("base64");
const signed = (key: KeyObject, value: unknown) => sign(null, Buffer.from(canonicalJson(value)), key).toString("base64");

export function conditionalSupplier(path: string) {
  const issuer = generateKeyPairSync("ed25519"), witness = generateKeyPairSync("ed25519");
  function open() {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE IF NOT EXISTS results (effect TEXT PRIMARY KEY, revision TEXT UNIQUE NOT NULL, receipt TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS withdrawn (revision TEXT PRIMARY KEY)");
    return db;
  }
  let db = open();
  function issue(subject: Subject, receivedAt: string, acceptBefore: string, answerBy = acceptBefore) {
    const terms = { schema: "finnor.conditional-rebate.v1" as const, revision: randomUUID(), subject: sha256(subject),
      issuedAt: receivedAt, receivedAt, answerBy, acceptBefore, issuer: encode(issuer.publicKey), witness: encode(witness.publicKey) };
    return { ...terms, signature: signed(issuer.privateKey, terms) };
  }
  function read(effectId: string): Record<string, unknown> | undefined {
    const row = db.prepare("SELECT receipt FROM results WHERE effect=?").get(effectId) as { receipt: string } | undefined;
    return row && JSON.parse(String(row.receipt));
  }
  function accept(subject: Subject, right: ReturnType<typeof issue>, request: Record<string, unknown>,
    headers: Record<string, unknown>, now = () => new Date().toISOString()) {
    const { effectId, effectHash } = request;
    if (typeof effectId !== "string" || headers["idempotency-key"] !== effectId || headers["x-request-digest"] !== sha256(request)
        || headers["if-match"] !== '"' + sha256(right) + '"' || sha256(subject) !== right.subject
        || typeof headers["x-accept-before"] !== "string" || !headers["x-attempt-id"] || !headers["x-invocation-id"]
        || request.contractId !== subject.contractId || request.currency !== subject.currency || request.grossMinor !== subject.grossMinor
        || request.costMinor !== subject.costMinor || sha256(request.rebateScope) !== sha256(subject.rebateScope)) throw new Error("Wrong target");
    db.exec("BEGIN IMMEDIATE");
    try {
      const prior = read(effectId);
      if (!prior) {
        const decidedAt = now();
        const reason = db.prepare("SELECT 1 FROM withdrawn WHERE revision=?").get(right.revision) ? "withdrawn"
          : decidedAt >= right.acceptBefore || decidedAt.slice(0, -1) + "000Z" >= headers["x-accept-before"] ? "expired" : null;
        const state = reason ? { status: "closed_unaccepted", effectId, effectHash, keyPermanentlyClosed: true, reason }
          : { ...request, status: "credit_posted", postedCreditMinor: subject.grossMinor, creditPostedOn: decidedAt.slice(0, 10) };
        const cut = { schema: "finnor.conditional-result.v1", rightDigest: sha256(right), requestDigest: sha256(request),
          attemptId: headers["x-attempt-id"], invocationId: headers["x-invocation-id"], decidedAt };
        const receipt = { ...state, supplierProof: { ...cut, signature: signed(witness.privateKey, { ...cut, state }) } };
        db.prepare("INSERT INTO results VALUES (?,?,?)").run(effectId, right.revision, JSON.stringify(receipt));
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  return { issue, accept, read, withdraw: (revision: string) => db.prepare("INSERT INTO withdrawn VALUES (?)").run(revision),
    restart() { db.close(); db = open(); }, close() { db.close(); } };
}
