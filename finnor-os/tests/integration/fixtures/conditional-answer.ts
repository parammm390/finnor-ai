// L6. Disposable question owner in the parent runner. The worker and
// destination never receive its signing key. One authenticated request,
// against the actually reviewed S5 reservation, per disposable database.
import { createServer } from "node:http";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { strict as assert } from "node:assert";
import type { Client } from "pg";
import { sha256 } from "../../../packages/planning/src/canonical";
import { supplierQuestion, supplierAnswer } from "../../../packages/tools/src/supplier-acceptance";
import { answerOwner } from "./conditional-supplier";

export async function listenForQuestion(admin: Client) {
  assert.equal(process.env.NODE_ENV, "test");
  const secret = randomBytes(32).toString("hex");
  const key = generateKeyPairSync("ed25519");
  const authority = key.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  let consumed = false;
  let trust: { authority: string; issuer: string; witness: string; question: string; receivedAt: string } | undefined;
  const server = createServer(async (req, res) => {
    try {
      assert(req.url === "/question" && req.method === "POST" && req.headers.authorization === "Bearer " + secret);
      assert(!consumed);
      consumed = true;
      const receivedAt = new Date().toISOString();
      let bytes = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) { bytes += chunk.length; assert(bytes <= 4096); chunks.push(chunk); }
      const { subject: s, originalDeadlineAt, answerBy, question, issuer, witness } = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(new Set([authority, issuer, witness]).size, 3);
      assert.equal(s.contractId, "vendor-service-rebate");
      assert.equal(s.currency, "USD");
      assert.equal(s.grossMinor, "3200");
      assert.equal(s.costMinor, "1000");
      assert.deepEqual(s.rebateScope, { operatingEntityId: "portfolio-co", servicePeriodStart: "2025-01-01", servicePeriodEndExclusive: "2025-04-01" });
      const rows = (await admin.query(`
        SELECT p.problem #> '{limits,reviewedBasis}' AS basis, t.config->>'origin' AS origin
        FROM finnor_os.s5_reservations r
        JOIN finnor_os.s5_proposals p ON p.tenant_id=r.tenant_id AND p.content_digest=r.allocation_digest
        JOIN finnor_os.tenant_integrations t ON t.tenant_id=r.tenant_id AND t.id=$3
        JOIN finnor_os.works w ON w.tenant_id=r.tenant_id AND w.id=$4
        JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=coalesce(w.current_owner_id,w.created_by)
        WHERE r.tenant_id=$1 AND r.reservation_id=$2 AND r.status='RESERVED'
          AND u.id=$5 AND u.role='owner' AND u.status='active'
          AND t.binding='eligibility_distribution_test' AND t.mode='emulator'
          AND t.config->'testCapacityByWork'->$6::text=$7::jsonb`,
      [s.tenantId, s.testCapacity.id, s.integrationId, s.workId, s.principalId, s.workId, JSON.stringify(s.testCapacity)])).rows;
      assert.equal(rows.length, 1);
      const { basis, origin } = rows[0];
      for (const k of ["workId", "documentId", "versionId", "sourceByteSha256"]) assert.equal(s[k], basis[k]);
      assert.equal(s.providerProfileDigest, (await import("node:crypto")).createHash("sha256").update(origin).digest("hex"));
      assert.equal(basis.originalDeadlineAt, originalDeadlineAt);
      assert.equal(answerBy, originalDeadlineAt);
      const owner = answerOwner({ subject: sha256(s), answerBy, originalDeadlineAt }, key);
      const answer = owner.answer(question, new Date().toISOString());
      assert(answer.issuedAt <= answerBy);
      trust = { authority, issuer, witness, question, receivedAt };
      res.end(JSON.stringify(answer));
    } catch { res.writeHead(403); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return {
    env: { FINNOR_L6_QUESTION_PORT: String(addr.port), FINNOR_L6_QUESTION_TOKEN: secret, FINNOR_L6_ANSWER_PIN: authority },
    trust() { assert(trust); return trust; },
    close() { server.closeAllConnections(); server.close(); },
  };
}

export async function askSupplier(subject: unknown, originalDeadlineAt: string, pins: { issuer: string; witness: string }) {
  assert.equal(process.env.NODE_ENV, "test");
  const port = Number(process.env.FINNOR_L6_QUESTION_PORT);
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  const answerBy = originalDeadlineAt;
  const question = supplierQuestion(sha256(subject), answerBy, originalDeadlineAt);
  const response = await fetch("http://127.0.0.1:" + port + "/question", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
    headers: { authorization: "Bearer " + process.env.FINNOR_L6_QUESTION_TOKEN },
    body: JSON.stringify({ subject, answerBy, originalDeadlineAt, question, ...pins }),
  });
  assert.equal(response.status, 200);
  const answer = supplierAnswer.parse(await response.json());
  assert.equal(answer.question, question);
  assert.equal(answer.authority, process.env.FINNOR_L6_ANSWER_PIN);
  return answer;
}
