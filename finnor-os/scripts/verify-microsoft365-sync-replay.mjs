import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const directories = process.argv.slice(2);
if (directories.length !== 2) throw new Error("Pass the baseline and candidate evidence directories.");

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const readLines = async (path) => (await readFile(path, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));

async function verifyRun(directory) {
  const curve = await readJson(join(directory, "curve.json"));
  const key = createPublicKey(await readFile(join(directory, "readback-public.pem"), "utf8"));
  const decode = (proof) => {
    const bytes = Buffer.from(proof.payload, "base64url");
    assert.equal(createHash("sha256").update(bytes).digest("hex"), proof.sha256);
    assert(verify(null, bytes, key, Buffer.from(proof.signature, "base64url")), "Invalid fixture signature");
    return JSON.parse(bytes.toString("utf8"));
  };

  let signedReadbacks = 0;
  let ledgerRows = 0;
  const workload = [];
  for (const point of curve.points) {
    const rate = point.offeredPagesPerMinute;
    const [proofs, ledger] = await Promise.all([
      readLines(join(directory, `readbacks-${rate}.jsonl`)),
      readLines(join(directory, `ledger-${rate}.jsonl`)),
    ]);
    const proofByHash = new Map(proofs.map((proof) => [proof.sha256, decode(proof)]));
    assert.equal(proofByHash.size, proofs.length);
    const totals = { correct_update: 0, expected_uncertainty: 0, failure: 0, unfinished: 0 };
    const offers = new Set();
    let credited = 0;
    for (const row of ledger) {
      const offerKey = `${row.page}:${row.slot}`;
      assert(!offers.has(offerKey), "Repeated offer ledger slot");
      offers.add(offerKey);
      totals[row.outcome]++;
      assert.equal(row.revision, curve.revision);
      assert.equal(row.rate, rate);
      workload.push([rate, row.page, row.slot, row.graphPayloadHash, row.expected]);
      if (!row.proofHash) {
        assert(row.outcome === "failure" || row.outcome === "unfinished", "Completed slot has no proof");
        continue;
      }
      const proof = proofByHash.get(row.proofHash);
      assert(proof, "Ledger slot references a missing proof");
      assert.equal(proof.revision, row.revision);
      assert.equal(proof.rate, rate);
      assert.equal(proof.page, row.page);
      assert.equal(proof.graphPayloadHash, row.graphPayloadHash);
      assert.equal(proof.committedAt, row.committedAt);
      assert.deepEqual(proof.results[row.slot], {
        slot: row.slot, actual: row.actual, outcome: row.outcome, checks: row.checks, latestOfferedVersion: row.latestOfferedVersion,
      });
      if (row.outcome === "correct_update") {
        assert(Object.values(row.checks).every(Boolean));
        assert.equal(row.latestOfferedVersion, row.expected.version);
        if (!row.expected.duplicateDelivery && row.completedInWindow) credited++;
      }
    }
    assert.equal(ledger.length, point.offeredDeliveries);
    assert.deepEqual(totals, point.counts);
    assert.equal(credited, point.correctInWindow);
    assert.equal(credited * 60_000 / point.windowMs, point.correctPerMinute);
    ledgerRows += ledger.length;
    signedReadbacks += proofs.length;
  }

  const visibility = decode(await readJson(join(directory, "visibility.json")));
  assert.equal(visibility.invalidSignatureStatus, 401);
  assert.equal(visibility.foreignScopeCount, 0);
  assert.equal(visibility.foreignObservationCount, 0);
  const recovery = decode(await readJson(join(directory, "recovery.json")));
  assert.equal(recovery.revision, curve.revision);
  assert.equal(recovery.graphCalls, 5);
  assert.equal(recovery.observed.length, 5);
  const original = recovery.observed[0].stored.map((row) => row.observation_id).sort();
  for (const observed of recovery.observed) {
    assert.deepEqual(observed.stored.map((row) => row.observation_id).sort(), original);
  }
  assert.equal(recovery.observed[0].checkpoint.status, "degraded");
  assert.equal(recovery.observed.at(-1).checkpoint.cursor.phase, "incremental");
  return { revision: curve.revision, ledgerRows, signedReadbacks, curve, workload };
}

const [baseline, candidate] = await Promise.all(directories.map(verifyRun));
assert.deepEqual(baseline.workload, candidate.workload, "Provider page bytes or the offered source oracle changed between revisions");
for (const field of ["runtime", "graphQuotaPerSecond", "graphResponseMs", "workers", "postgresMaxConnections"]) {
  assert.equal(baseline.curve[field], candidate.curve[field], `Replay resource settings differ for ${field}`);
}
console.log(JSON.stringify([baseline, candidate].map(({ revision, ledgerRows, signedReadbacks }) => ({
  revision, ledgerRows, signedReadbacks, recoveryProof: "verified", visibilityProof: "verified",
})), null, 2));
