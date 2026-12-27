/** One authenticated actor at a disposable W3/W4 recipient. Only acceptance
 * creates evidence. Reads can replay it, including after a detached reply. */
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { canonical } from "../../packages/governed-execution/src/protocol";
import { brokerHash } from "../../packages/governed-execution/src/broker-io";

type RecordState = {
  applicationAccountId: string; recordKey: string; version: string;
  fields: Record<string, number>; lastOperationId: string | null;
};
function signed<T extends object>(body: T, key: KeyObject) {
  return Object.freeze({ ...body, signature: sign(null, Buffer.from(canonical(body)), key).toString("base64") });
}

export function controlledWriteReceipts(input: {
  tenantId: string; principalId: string; providerOrigin: string; validUntil: string; releaseKey: KeyObject;
}) {
  const { tenantId, principalId, providerOrigin, validUntil, releaseKey } = input;
  const provider = generateKeyPairSync("ed25519");
  const publicKey = provider.publicKey.export({ type: "spki", format: "pem" }).toString();
  const actorId = randomUUID(), validAfter = new Date().toISOString();
  const proofs = new Map<string, {
    issuer: { publicKey: string; signature: string };
    receipt: { signature: string };
  }>();
  function identity(record: RecordState) {
    return canonical([record.applicationAccountId, record.recordKey, record.lastOperationId]);
  }
  return {
    accept(record: RecordState, beforeVersion: string) {
      const { applicationAccountId, recordKey, lastOperationId: operationId, version: resultVersion } = record;
      if (!operationId || proofs.has(identity(record))) throw Error("INVALID_CONTROLLED_ACCEPTANCE");
      const issuer = signed({ schema: "finnor.s6.provider-issuer.v1", domain: "DISPOSABLE_TEST_AUTHORITY",
        tenantId, principalId, providerOrigin, applicationAccountId, actorId, publicKey, validAfter, validUntil }, releaseKey);
      const receipt = signed({ schema: "finnor.s6.provider-write.v1", operationId, actorId, applicationAccountId,
        recordKey, beforeVersion, resultVersion, changesDigest: brokerHash(record.fields),
        appliedAt: new Date().toISOString() }, provider.privateKey);
      proofs.set(identity(record), Object.freeze({ issuer, receipt }));
    },
    read(record: RecordState) {
      const proof = proofs.get(identity(record));
      return proof ? { record, proof } : record;
    },
  };
}
