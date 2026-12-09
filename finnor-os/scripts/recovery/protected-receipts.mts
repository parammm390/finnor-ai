/** Uses the actual S6 ledger, encrypted contents, signatures and independent
 * witness protocol. Fixture keys and same-user processes do NOT establish a
 * REVIEWED_PROTECTED_DOMAIN or hosted KMS/witness qualification. */
import { strict as assert } from "node:assert";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, verify } from "node:crypto";
import { mkdir, readFile, writeFile, readdir, lstat } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { ExperienceLedger, canonical } from "../../packages/governed-execution/src/ledger";

const bytesHash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const hash = (value: unknown) => bytesHash(canonical(value));

/** Stop only this fixture's child; failed setup has no caller-owned close yet. */
async function stopWitness(witness: ChildProcess) {
  if (!witness.pid || witness.exitCode !== null || witness.signalCode !== null) return;
  await new Promise<void>((yes, no) => {
    const finish = (error?: Error) => {
      clearTimeout(force); clearTimeout(deadline);
      witness.off("exit", exited); witness.off("error", failed);
      error ? no(error) : yes();
    };
    const exited = () => finish();
    const failed = (error: Error) => finish(error);
    const force = setTimeout(() => witness.kill("SIGKILL"), 5000);
    const deadline = setTimeout(() => finish(Error("Owned receipt witness did not exit after SIGKILL")), 10000);
    witness.once("exit", exited); witness.once("error", failed);
    witness.kill("SIGTERM");
  });
}

export interface ProtectedReceiptRestore {
  policy: any; release: any; reviewerRoot: string; token: string; checkpoint: any;
  references: Array<{ id: string; result: any }>;
  files: Array<{ path: string; sha256: string; base64: string }>;
}

/** Runs inside a fresh replacement process after its ordinary secret bootstrap.
 * The descriptor contains no ledger signing or decryption key. */
export interface ReceiptRestorePins {
  policyDigest: string; releaseDigest: string; reviewerPublicKeySha256: string;
  files: Array<{ path: string; sha256: string; sizeBytes: number }>;
  references: Array<{ id: string }>;
}
export async function restoreProtectedReceipts(input: ProtectedReceiptRestore, destination: string, trusted: ReceiptRestorePins) {
  assert(process.env.RECOVERY_FIXTURE_LEDGER_SIGNER && process.env.RECOVERY_FIXTURE_LEDGER_SEALED_KEY, "Runtime secret provider must restore fixture credentials first");
  assert.equal(hash(input.policy), trusted.policyDigest, "Restored policy differs from the signed recovery source");
  assert.equal(hash(input.release), trusted.releaseDigest, "Restored release differs from the signed recovery source");
  assert.equal(bytesHash(input.reviewerRoot), trusted.reviewerPublicKeySha256, "Receipt reviewer trust root differs");
  assert.deepEqual(input.references.map(ref => ref.id).sort(), trusted.references.map(ref => ref.id).sort());
  const sortFiles = <T extends {path: string}>(files: T[]) => [...files].sort((a,b) => a.path.localeCompare(b.path));
  assert.deepEqual(sortFiles(input.files.map(file => ({ path: file.path, sha256: bytesHash(Buffer.from(file.base64,"base64")), sizeBytes: Buffer.from(file.base64,"base64").length }))), sortFiles(trusted.files));
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const name of ["protected", "content"]) await mkdir(join(destination, name), { mode: 0o700 });
  await writeFile(join(destination, "signer.pem"), process.env.RECOVERY_FIXTURE_LEDGER_SIGNER, { mode: 0o600 });
  await writeFile(join(destination, "sealed.key"), Buffer.from(process.env.RECOVERY_FIXTURE_LEDGER_SEALED_KEY, "hex"), { mode: 0o600 });
  const configPath = join(destination, "config.json");
  await writeFile(configPath, JSON.stringify({ policy: input.policy, release: input.release, signerPath: join(destination, "signer.pem"),
    sealedEncryptionKeyPath: join(destination, "sealed.key"), protectedDirectory: join(destination, "protected"), contentDirectory: join(destination, "content") }), { mode: 0o600 });
  for (const file of input.files) {
    assert(/^(protected|content)\/[A-Za-z0-9._-]+$/.test(file.path), "Unsafe receipt recovery path");
    const bytes = Buffer.from(file.base64, "base64"); assert.equal(bytesHash(bytes), file.sha256);
    await writeFile(join(destination, file.path), bytes, { mode: 0o600 }); assert.equal(bytesHash(await readFile(join(destination, file.path))), file.sha256);
  }
  const reopened = await ExperienceLedger.open(configPath, input.reviewerRoot);
  try {
    for (const reference of input.references) assert.deepEqual(await reopened.readReference(reopened.authenticate(input.token), reference.id), reference.result);
    const head = await reopened.health(reopened.authenticate(input.token)); assert.equal(head.sequence, input.checkpoint.sequence); assert.equal(head.checkpointDigest, input.checkpoint.checkpointDigest);
    return { status: "PASS", exactReceipts: input.references.length, sealedContentVerified: true, independentWitnessVerified: true, checkpoint: head.checkpointDigest };
  } finally { await reopened.close(); }
}

export async function recoveryReceiptFixture(root: string, tenantId: string, principalId: string) {
  const folder = join(root, "receipt-source"); await mkdir(folder, { mode: 0o700 });
  const signer = generateKeyPairSync("ed25519"), reviewer = generateKeyPairSync("ed25519"), witnessKey = generateKeyPairSync("ed25519");
  const signerPem = signer.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const signerPublicKey = signer.publicKey.export({ type: "spki", format: "pem" }).toString();
  const reviewerRoot = reviewer.publicKey.export({ type: "spki", format: "pem" }).toString();
  const sealedKey = randomBytes(32).toString("hex"), token = randomUUID(), ledgerId = randomUUID();
  const witnessDirectory = join(root, "independent-witness"); await mkdir(witnessDirectory, { mode: 0o700 });
  await writeFile(join(witnessDirectory, "signer.pem"), witnessKey.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  await writeFile(join(witnessDirectory, "mode.json"), '{"mode":"NORMAL"}', { mode: 0o600 });
  await writeFile(join(witnessDirectory, "config.json"), JSON.stringify({
    signerPath: join(witnessDirectory, "signer.pem"), headPath: join(witnessDirectory, "head.json"),
    modePath: join(witnessDirectory, "mode.json"), transcriptPath: join(witnessDirectory, "transcript.jsonl"),
    ledgerId, signerDigest: hash(signerPublicKey), ledgerPublicKey: signerPublicKey,
  }), { mode: 0o600 });
  const witness: ChildProcess = spawn(process.execPath, ["--import=tsx", resolve("scripts/s6/monotonic-witness-fixture.mts"), join(witnessDirectory, "config.json")], { stdio: ["ignore", "pipe", "pipe"] });
  let ledger: ExperienceLedger | undefined;
  // Drain diagnostic output even when initialization fails before a manifest is
  // returned. The witness can never block on an unread stderr pipe.
  witness.stderr!.resume();
  try {
  const endpoint = await new Promise<string>((yes, no) => {
    let output = ""; const timer = setTimeout(() => no(Error("Recovery witness startup timeout")), 15000);
    witness.stdout!.on("data", chunk => { output += chunk; for (const line of output.split("\n")) {
      try { const ready = JSON.parse(line); if (ready.status === "READY") { clearTimeout(timer); yes("http://127.0.0.1:" + ready.port); } } catch { /* incomplete line */ }
    } });
    witness.once("exit", code => { clearTimeout(timer); no(Error("Recovery witness exited: " + code)); });
    witness.once("error", error => { clearTimeout(timer); no(error); });
  });
  const sourceDirectory = resolve("packages/governed-execution/src");
  const native = dirname(createRequire(import.meta.url).resolve("fs-ext/package.json"));
  const paths = ["ledger.ts", "ledger-server.mts", "protocol.ts", "request-verifier.ts", "adapter-contract.ts"].map(name => join(sourceDirectory, name))
    .concat(["fs-ext.js", "build/Release/fs_ext.node", "package.json"].map(name => join(native, name)));
  const sourceDigests = await Promise.all(paths.map(async path => ({ path, sha256: bytesHash(await readFile(path)) })));
  const policy = { schema: "finnor.s6.ledger-policy.v1", domain: "DISPOSABLE_TEST_AUTHORITY",
    owners: [{ owner: "S7", tokenHash: bytesHash(token), tenantId, principalId, rightsRefs: ["recovery-fixture"], append: true, read: true, sealedAppend: true, sealedRead: true }],
    signerPublicKey, maxEntries: 1000,
    witness: { schema: "finnor.s6.monotonic-witness-binding.v1", ledgerId, endpoint,
      publicKey: witnessKey.publicKey.export({ type: "spki", format: "pem" }).toString(), timeoutMs: 5000 },
  };
  const releaseBody = { schema: "finnor.s6.ledger-release.v2", releaseId: "recovery-fixture-v1", sourceDigests,
    runtime: { node: process.version, nodeAbi: process.versions.modules, platform: process.platform, arch: process.arch },
    policyDigest: hash(policy), validUntil: new Date(Date.now() + 4 * 3600000).toISOString() };
  const release = { ...releaseBody, signature: sign(null, Buffer.from(canonical(releaseBody)), reviewer.privateKey).toString("base64") };
  async function configuration(destination: string, secrets: { signer: string; sealed: string }) {
    await mkdir(destination, { recursive: true, mode: 0o700 });
    await mkdir(join(destination, "protected"), { recursive: true, mode: 0o700 });
    await mkdir(join(destination, "content"), { recursive: true, mode: 0o700 });
    await writeFile(join(destination, "signer.pem"), secrets.signer, { mode: 0o600 });
    await writeFile(join(destination, "sealed.key"), Buffer.from(secrets.sealed, "hex"), { mode: 0o600 });
    const configPath = join(destination, "config.json");
    await writeFile(configPath, JSON.stringify({ policy, release, signerPath: join(destination, "signer.pem"),
      sealedEncryptionKeyPath: join(destination, "sealed.key"), protectedDirectory: join(destination, "protected"), contentDirectory: join(destination, "content") }), { mode: 0o600 });
    return configPath;
  }
  ledger = await ExperienceLedger.open(await configuration(folder, { signer: signerPem, sealed: sealedKey }), reviewerRoot);
  const references = [] as Array<{ id: string; contentDigest: string; receipt: any; result: any }>;
  for (const sealed of [false, true]) {
    const content = { schema: "finnor.recovery.fixture-reference.v1", tenantId, principalId, ordinal: references.length + 1,
      meaning: "Exact acknowledged receipt retained across loss", sealed };
    const reference = { id: "recovery-reference:" + hash(content), owner: "S7", version: "1", contentDigest: hash(content), content };
    const result = await ledger.registerReference(ledger.authenticate(token), { reference, rightsRefs: ["recovery-fixture"], sealed });
    const { signature, ...body } = result.receipt;
    assert(verify(null, Buffer.from(canonical(body)), signerPublicKey, Buffer.from(signature, "base64")));
    references.push({ id: reference.id, contentDigest: reference.contentDigest, receipt: result.receipt, result: await ledger.readReference(ledger.authenticate(token), reference.id) });
  }
  const checkpoint = await ledger.health(ledger.authenticate(token));
  await ledger.close(); ledger = undefined;
  const files = [] as Array<{ path: string; sha256: string; bytes: Buffer }>;
  for (const directory of ["protected", "content"]) for (const file of (await readdir(join(folder, directory))).sort()) {
    if (file === "writer.lock") continue;
    const path = join(directory, file), stat = await lstat(join(folder, path)); assert(stat.isFile() && !stat.isSymbolicLink());
    const bytes = await readFile(join(folder, path)); files.push({ path, sha256: bytesHash(bytes), bytes });
  }
  const manifest = { schema: "finnor.recovery.receipts.v1", qualification: "ACTUAL_LEDGER_AND_WITNESS_PROTOCOL_DISPOSABLE_KEYS_SAME_UID_NOT_PRODUCTION_PROTECTION", checkpoint,
    policyDigest: hash(policy), releaseDigest: hash(release), reviewerPublicKeySha256: bytesHash(reviewerRoot), references: references.map(({ id, contentDigest, receipt }) => ({ id, contentDigest, receipt })),
    files: files.map(({ path, sha256, bytes }) => ({ path, sha256, sizeBytes: bytes.length })),
    secretReferences: ["RECOVERY_FIXTURE_LEDGER_SIGNER", "RECOVERY_FIXTURE_LEDGER_SEALED_KEY"], witnessMustSurviveIndependently: true };
  const restoreInput: ProtectedReceiptRestore = { policy, release, reviewerRoot, token, checkpoint,
    references: references.map(({ id, result }) => ({ id, result })), files: files.map(({ path, sha256, bytes }) => ({ path, sha256, base64: bytes.toString("base64") })) };
  return { manifest, receiptFiles: files.map(({ path, bytes }) => ({ path, bytes })), restoreInput,
    secretValues: { RECOVERY_FIXTURE_LEDGER_SIGNER: signerPem, RECOVERY_FIXTURE_LEDGER_SEALED_KEY: sealedKey },
    restore: (destination: string) => restoreProtectedReceipts(restoreInput, destination, manifest),
    setWitnessAvailable: async (available: boolean) => { await writeFile(join(witnessDirectory, "mode.json"), JSON.stringify({ mode: available ? "NORMAL" : "UNAVAILABLE" }), { mode: 0o600 }); },
    close: async () => { try { await ledger?.close(); } finally { await stopWitness(witness); } },
  };
  } catch (error) {
    try { try { await ledger?.close(); } finally { await stopWitness(witness); } }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Receipt fixture setup and owned-child cleanup failed"); }
    throw error;
  }
}
