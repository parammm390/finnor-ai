// L6. Disposable disk fault after a successful fsync but before publication.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { appendFile, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { ExperienceLedger } from "../../packages/governed-execution/src/ledger";
import { canonical } from "../../packages/governed-execution/src/protocol";

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

it("withholds the receipt and keeps the previous head if the synced prefix changed", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "private-proof-"));
  const key = generateKeyPairSync("ed25519"), reviewer = generateKeyPairSync("ed25519");
  const signerPath = join(root,"key"), protectedDirectory = join(root,"protected"), contentDirectory = join(root,"ordinary");
  const fsExt = dirname(createRequire(import.meta.url).resolve("fs-ext/package.json"));
  const paths = ["ledger.ts","ledger-server.mts","protocol.ts","request-verifier.ts","adapter-contract.ts"]
    .map(name => resolve("packages/governed-execution/src", name))
    .concat(["fs-ext.js","build/Release/fs_ext.node","package.json"].map(name => join(fsExt, name)));
  const sourceDigests = await Promise.all(paths.map(async path => ({ path, sha256: digest(await readFile(path)) })));
  const token = randomUUID(), rightsRefs = ["test"];
  const policy = { schema:"finnor.s6.ledger-policy.v1", domain:"DISPOSABLE_TEST_AUTHORITY", maxEntries:3,
    signerPublicKey:key.publicKey.export({format:"pem",type:"spki"}).toString(),
    owners:[{owner:"S1", tenantId:randomUUID(), principalId:randomUUID(), tokenHash:digest(token),
      rightsRefs, append:true, read:true, sealedAppend:false, sealedRead:false}] };
  const body = {schema:"finnor.s6.ledger-release.v2", releaseId:randomUUID(), policyDigest:digest(canonical(policy)),
    sourceDigests, validUntil:new Date(Date.now()+60000).toISOString(),
    runtime:{node:process.version,nodeAbi:process.versions.modules,platform:process.platform,arch:process.arch}};
  const release = {...body,signature:sign(null,Buffer.from(canonical(body)),reviewer.privateKey).toString("base64")};
  await writeFile(signerPath,key.privateKey.export({format:"pem",type:"pkcs8"}),{mode:0o600});
  const config = join(root,"config");
  await writeFile(config,JSON.stringify({signerPath,protectedDirectory,contentDirectory,policy,release}),{mode:0o600});
  const reviewerKey = reviewer.publicKey.export({format:"pem",type:"spki"}).toString();
  const alias = join(root, "alias"), aliasConfig = join(root, "alias-config");
  await symlink(root, alias, "dir");
  await writeFile(aliasConfig, JSON.stringify({signerPath, protectedDirectory: join(alias, "protected"), contentDirectory, policy, release}), {mode:0o600});
  await expect(ExperienceLedger.open(aliasConfig, reviewerKey)).rejects.toThrow("DIRECTORY_SYMLINK_COMPONENT");
  const ledger = await ExperienceLedger.open(config, reviewerKey);
  const journal = join(protectedDirectory,"commitments.jsonl"), head = join(protectedDirectory,"head.json");
  const handle = await open(journal,"r");
  try {
    const before = await readFile(head);
    const proto = Object.getPrototypeOf(handle) as typeof handle;
    const sync = proto.sync;
    let interrupted = false;
    // A single extra byte is enough. A hash measured only after the
    // interruption would silently adopt this uncommitted journal suffix.
    vi.spyOn(proto,"sync").mockImplementation(async function(this: typeof handle) {
      await sync.call(this);
      if (!interrupted && (await handle.stat()).size > 0) {
        interrupted = true;
        await appendFile(journal,"!");
      }
    });
    const owner = ledger.authenticate(token);
    const reference = {id:"fixture",owner:"S1",version:"1",content:{answer:"yes"},contentDigest:digest(canonical({answer:"yes"}))};
    await expect(ledger.registerReference(owner,{reference,rightsRefs})).rejects.toThrow("PROTECTED_HISTORY_CHANGED");
    expect(interrupted).toBe(true);
    expect(await readFile(head)).toEqual(before);
    await expect(ledger.health(owner)).rejects.toThrow("PROTECTED_HISTORY_CHANGED");
  } finally {
    vi.restoreAllMocks();
    await handle.close();
    await ledger.close();
    await rm(root,{recursive:true,force:true});
  }
});
