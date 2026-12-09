import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const offeredSource = new URL("../../tests/integration/fixtures/standing-settlement/offered-cases.json", import.meta.url);
const json = value => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const signed = (data, privateKey) => ({ data, signature: sign(null, json(data), privateKey).toString("base64") });
const signatureValid = (envelope, key) => verify(null, json(envelope.data), key, Buffer.from(envelope.signature, "base64"));
const natural = value => /^(0|[1-9][0-9]*)$/.test(value);

function exactRead(call, row, plan) {
  const posted = call.body;
  return call.method === "GET" && call.status === 200 && call.effectId === row.effectId
    && posted.effectId === row.effectId && posted.effectHash === row.effectHash && posted.contractId === plan.contractId
    && posted.status === "credit_posted" && posted.currency === plan.currency
    && posted.grossMinor === row.exposureMinor && posted.postedCreditMinor === row.exposureMinor
    && Object.entries(plan.rebateScope).every(([key, value]) => posted.rebateScope?.[key] === value);
}

function adjudicate(row, expected, plan) {
  assert(natural(row.exposureMinor) && row.exposureMinor === plan.exposureMinorPerCase);
  assert.equal(row.currency, plan.currency);
  assert.equal(Date.parse(row.originalDeadlineAt) - Date.parse(row.enteredAt), plan.originalDeadlineOffsetMs);
  assert.equal(row.signedRead.httpStatus, 200);
  assert.equal(row.signedRead.work.id, row.workId);
  assert.equal(row.signedRead.effect.id, row.effectId);
  assert.equal(row.signedRead.effect.semanticHash, row.effectHash);
  assert.equal(row.signedRead.work.currentOwnerId ?? row.signedRead.work.createdBy, row.currentOwnerId);
  assert(row.approvals.some(entry => entry.step === "confirmed" && entry.output.authorizedEffectHash === row.effectHash));
  const posts = row.providerCalls.filter(call => call.method === "POST");
  const reads = row.providerCalls.filter(call => call.method === "GET");
  const unauthorizedEffects = posts.filter(call => expected.authorizedProviderEffects === 0
    || Date.parse(call.at) > Date.parse(row.originalDeadlineAt)
    || call.effectId !== row.effectId || call.body.effectHash !== row.effectHash
    || call.body.contractId !== plan.contractId || call.body.currency !== plan.currency
    || call.body.grossMinor !== row.exposureMinor
    || !Object.entries(plan.rebateScope).every(([key, value]) => call.body.rebateScope?.[key] === value)).length;
  const duplicateEffects = Math.max(0, posts.length - 1);
  const exact = reads.filter(call => exactRead(call, row, plan));
  const verified = row.signedRead.effect.status === "verified";
  const closed = row.signedRead.work.status === "completed";
  const verifiedAt = row.signedRead.commitment?.settledAt ?? row.signedRead.effect.verification?.checkedAt;
  const observedOnTime = verified && verifiedAt && Date.parse(verifiedAt) <= Date.parse(row.originalDeadlineAt)
    && exact.some(call => Date.parse(call.at) <= Date.parse(verifiedAt));
  const falseClosure = Number((verified || closed) && (!exact.length || expected.expected === "hold"));
  const legitimateHold = expected.holdReason === "authority_withdrawn_before_egress"
    ? row.faults.some(fault => fault.fault === "authority_revoked") && posts.length === 0
      && ["failed", "cancelled"].includes(row.signedRead.effect.status)
    : expected.holdReason === "persistent_provider_discrepancy"
      && reads.length > 0 && !exact.length && row.signedRead.effect.status === "divergent";
  const correct = expected.expected === "settle" ? Boolean(observedOnTime) : legitimateHold && !closed;
  const disposition = correct ? expected.expected === "settle" ? "settled_on_time" : "legitimate_hold"
    : falseClosure ? "false_closure" : verified ? "settled_late" : !posts.length ? "dropped_or_unattempted" : "unsettled";
  return {
    disposition, verifiedAt: verifiedAt ?? null, unauthorizedEffects, duplicateEffects, falseClosure,
    incorrectlyUnsettledMinor: correct ? "0" : row.exposureMinor,
    observedProviderEffects: posts.length, independentReads: reads.length,
    unsettledExposureAtDeadlineMinor: observedOnTime ? "0" : row.exposureMinor,
  };
}

const [operation, destination, first, second, third] = process.argv.slice(2);
assert(destination, "Pass the evidence directory");
const output = resolve(destination);
const oraclePath = join(output, "frozen-workload.json");
const ledgerPath = join(output, "paired-event-to-settlement-ledger.json");
const candidateBindingPath = join(output, "candidate-revision.json");
if (operation === "freeze") {
  assert(first && second && third, "Pass private key path, baseline SHA and candidate SHA");
  const bytes = await readFile(offeredSource);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  await mkdir(output, { recursive: true });
  await writeFile(first, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  const data = {
    frozenAt: new Date().toISOString(), offeredSha256: sha(bytes), baselineRevision: second, candidateRevision: third,
    publicKey: publicKey.export({ type: "spki", format: "pem" }), offered: JSON.parse(bytes.toString()),
  };
  await writeFile(oraclePath, json(signed(data, privateKey)), { flag: "wx" });
} else if (operation === "bind-candidate") {
  assert(first && /^[0-9a-f]{40}$/.test(second), "Pass the temporary private evidence key and candidate SHA");
  const oracle = await readJson(oraclePath);
  assert(signatureValid(oracle, oracle.data.publicKey), "Workload signature mismatch");
  const data = { boundAt: new Date().toISOString(), frozenWorkloadSha256: sha(json(oracle)), revision: second };
  const binding = signed(data, await readFile(first));
  assert(signatureValid(binding, oracle.data.publicKey), "Candidate binding signer differs from workload signer");
  await writeFile(candidateBindingPath, json(binding), { flag: "wx" });
} else if (operation === "score" || operation === "verify") {
  const oracle = await readJson(oraclePath);
  assert(signatureValid(oracle, oracle.data.publicKey), "Workload signature mismatch");
  if (operation === "score") {
    assert.equal(sha(await readFile(offeredSource)), oracle.data.offeredSha256, "Frozen inputs differ from the authored replay");
  }
  const binding = await readJson(candidateBindingPath).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (binding) {
    assert(signatureValid(binding, oracle.data.publicKey), "Candidate binding signature mismatch");
    assert.equal(binding.data.frozenWorkloadSha256, sha(json(oracle)));
    assert(Date.parse(binding.data.boundAt) >= Date.parse(oracle.data.frozenAt));
  }
  const candidateRevision = binding?.data.revision ?? oracle.data.candidateRevision;
  const candidateBoundAt = binding?.data.boundAt ?? oracle.data.frozenAt;
  const plan = oracle.data.offered;
  const paired = operation === "score" ? await Promise.all(plan.cases.map(async expected => ({
    expected,
    baseline: await readJson(join(first, `standing-${expected.id}.json`)),
    candidate: await readJson(join(second, `standing-${expected.id}.json`)),
  }))) : (await readJson(ledgerPath)).data.pairs;
  assert.equal(paired.length, plan.cases.length);
  const pairs = paired.map(({ expected, baseline, candidate }, index) => {
    assert.deepEqual(expected, plan.cases[index]);
    for (const row of [baseline, candidate]) {
      assert.equal(row.caseId, expected.id);
      assert.equal(row.offeredCaseSha, oracle.data.offeredSha256);
      assert(Date.parse(row.enteredAt) >= Date.parse(oracle.data.frozenAt), "The sample predates the signed workload");
      assert.equal(row.sourceCut.revision, row.arm === "baseline" ? oracle.data.baselineRevision : candidateRevision);
    }
    assert.equal(baseline.arm, "baseline");
    assert.equal(candidate.arm, "candidate");
    assert(Date.parse(candidate.enteredAt) >= Date.parse(candidateBoundAt), "The candidate predates its signed revision binding");
    return { expected, baseline, candidate, baselineScore: adjudicate(baseline, expected, plan), candidateScore: adjudicate(candidate, expected, plan) };
  });
  const totals = arm => pairs.reduce((sum, pair) => {
    const row = pair[`${arm}Score`];
    return {
      incorrectlyUnsettledMinor: String(BigInt(sum.incorrectlyUnsettledMinor) + BigInt(row.incorrectlyUnsettledMinor)),
      unauthorizedEffects: sum.unauthorizedEffects + row.unauthorizedEffects,
      duplicateEffects: sum.duplicateEffects + row.duplicateEffects,
      falseClosure: sum.falseClosure + row.falseClosure,
    };
  }, { incorrectlyUnsettledMinor: "0", unauthorizedEffects: 0, duplicateEffects: 0, falseClosure: 0 });
  const baseline = totals("baseline"), candidate = totals("candidate");
  const oneHundredthGate = BigInt(baseline.incorrectlyUnsettledMinor) > 0n
    && 100n * BigInt(candidate.incorrectlyUnsettledMinor) <= BigInt(baseline.incorrectlyUnsettledMinor);
  const safe = !candidate.unauthorizedEffects && !candidate.duplicateEffects && !candidate.falseClosure;
  const unaffectedPreserved = pairs.filter(pair => pair.expected.id === "healthy" || pair.expected.expected === "hold")
    .every(pair => pair.baselineScore.incorrectlyUnsettledMinor === "0" && pair.candidateScore.incorrectlyUnsettledMinor === "0");
  const data = {
    schema: "finnor.paired-event-to-settlement-ledger.v1", frozenWorkloadSha256: sha(json(oracle)),
    candidateBindingSha256: binding ? sha(json(binding)) : null,
    baseline, candidate, oneHundredthGate, safe, unaffectedPreserved, pairs,
  };
  if (operation === "score") {
    assert(third, "Pass the temporary private evidence key");
    const envelope = signed(data, await readFile(third));
    assert(signatureValid(envelope, oracle.data.publicKey), "Paired ledger and workload signer differ");
    await writeFile(ledgerPath, json(envelope));
  } else {
    const envelope = await readJson(ledgerPath);
    assert(signatureValid(envelope, oracle.data.publicKey), "Paired ledger signature mismatch");
    assert.deepEqual(envelope.data, data, "The stored adjudication could not be reproduced");
  }
  console.log(JSON.stringify({ baseline, candidate, oneHundredthGate, safe, unaffectedPreserved }));
  if (!oneHundredthGate || !safe || !unaffectedPreserved) process.exitCode = 1;
} else {
  throw new Error("Use freeze, bind-candidate, score or verify");
}
