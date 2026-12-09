// Source-closure and signature tests use a real PostgreSQL text dump. Protected
// receipt objects here are structural inputs; the S6 ledger/witness owner is
// exercised separately by the replacement-stack rehearsal, not mocked as ready.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { disposablePostgres } from "../../scripts/recovery/disposable-postgres.mjs";
import { dumpAllTables } from "../../packages/db/backup";
import { canonicalRecoveryManifest, recoveryManifestDigest, signRecoveryBundle, verifyRecoveryBundle,
  type RecoveryBundleSources, type SignedRecoveryManifest } from "../../packages/db/recovery-manifest";

const sha=(value:string|Uint8Array)=>createHash("sha256").update(value).digest("hex");
const signer=generateKeyPairSync("ed25519"), wrongSigner=generateKeyPairSync("ed25519");
const selection={backupId:"selected-recovery-point",release:{commit:"a".repeat(40),patchSha256:sha("exact tested source files")}};
const trust={publicKey:signer.publicKey,expectedBackupId:selection.backupId,expectedRelease:selection.release};
const inline=Buffer.from("original inline version"),external=Buffer.from("exact external version");
const content=Buffer.from('{"meaning":"original acknowledged protected result"}');
const checkpoint=sha("fixture-checkpoint"),contentDigest=sha(content);
const receiptBody={schema:"finnor.s6.ledger-receipt.v1",kind:"REFERENCE",identity:"receipt-reference",tenantId:"tenant-a",sequence:1,
  previousCheckpoint:null,checkpointDigest:checkpoint,contentFile:"reference.json",storedDigest:sha(content),references:[{id:"receipt-reference",contentDigest}]};
const receipt={...receiptBody,signature:sign(null,Buffer.from(canonicalRecoveryManifest(receiptBody)),signer.privateKey).toString("base64")};
const receiptFiles=[{path:"content/reference.json",bytes:content},
  {path:"protected/commitments.jsonl",bytes:Buffer.from(JSON.stringify(receipt)+"\n")},
  {path:"protected/head.json",bytes:Buffer.from(JSON.stringify({sequence:1,checkpointDigest:checkpoint}))}];

describe("selected authenticated recovery bundle",()=>{
  let directory:string, cluster:Awaited<ReturnType<typeof disposablePostgres>>, db:pg.Client;
  let sources:RecoveryBundleSources,envelope:SignedRecoveryManifest;
  const copy=():RecoveryBundleSources=>structuredClone(sources);
  beforeAll(async()=>{
    directory=await mkdtemp(join(tmpdir(),"finnor-recovery-manifest-"));
    cluster=await disposablePostgres(directory,"sources");await cluster.start();await cluster.createDatabase();
    db=new pg.Client({connectionString:cluster.url()});await db.connect();
    await db.query(`CREATE SCHEMA finnor_os;
      CREATE TABLE finnor_os.users(id text PRIMARY KEY,tenant_id text,email text,status text);
      CREATE TABLE finnor_os.document_versions(id text PRIMARY KEY,tenant_id text,document_id text,byte_sha256 text,size_bytes int,media_type text);
      CREATE TABLE finnor_os.document_version_contents(version_id text PRIMARY KEY,tenant_id text,sha256 text,size_bytes int,media_type text,storage_backend text,storage_ref text,bytes bytea);
      CREATE TABLE finnor_os.work_events(id text PRIMARY KEY,tenant_id text,event_type text,payload jsonb);
      INSERT INTO finnor_os.users VALUES('employee-a','tenant-a','employee@example.test','active')`);
    for(const [id,bytes,backend] of [["inline-v1",inline,"postgres"],["external-v1",external,"external"]] as const){
      await db.query("INSERT INTO finnor_os.document_versions VALUES($1,'tenant-a','document-a',$2,$3,'text/plain')",[id,sha(bytes),bytes.length]);
      await db.query("INSERT INTO finnor_os.document_version_contents VALUES($1,'tenant-a',$2,$3,'text/plain',$4,$5,$6)",
        [id,sha(bytes),bytes.length,backend,backend==="external"?"object/exact-version-v1":null,backend==="postgres"?bytes:null]);
    }
    await db.query("INSERT INTO finnor_os.work_events VALUES('event-a','tenant-a','recovery_receipts_bound',$1)",
      [JSON.stringify({ledgerCheckpoint:checkpoint,references:[{id:"receipt-reference",digest:contentDigest,receiptDigest:recoveryManifestDigest(receipt)}]})]);
    sources={dump:await dumpAllTables(cluster.url()),preparedImage:null,
      protectedReceipts:{schema:"finnor.recovery.receipts.v1",checkpoint:{sequence:1,checkpointDigest:checkpoint},policyDigest:sha("policy"),releaseDigest:sha("release"),
        references:[{id:"receipt-reference",contentDigest,receipt}],files:receiptFiles.map(file=>({path:file.path,sha256:sha(file.bytes),sizeBytes:file.bytes.length})),
        secretReferences:["LEDGER_SIGNING_KEY","LEDGER_ENCRYPTION_KEY"],witnessMustSurviveIndependently:true},
      receiptFiles,externalArtifacts:[{tenantId:"tenant-a",versionId:"external-v1",storageRef:"object/exact-version-v1",bytes:external}],
      secretVersions:[{name:"LEDGER_SIGNING_KEY",secretId:"fixture/signer",versionId:"version-001"},{name:"LEDGER_ENCRYPTION_KEY",secretId:"fixture/encryption",versionId:"version-002"}],
      identityProvider:{provider:"supabase-protocol-fixture",revision:"identity-revision-1",identities:[{id:"employee-a",tenantId:"tenant-a",email:"employee@example.test"}],
        configuration:{newLoginRequired:true,issuerPolicy:"fresh-loopback-fixture"}},
      dispatchAuthority:{authorityId:"separate-dispatch-owner",systemIdentifier:"independent-cluster-123",retention:"independent-not-restored"}};
    envelope=signRecoveryBundle(selection,sources,signer.privateKey);
  },60_000);
  afterAll(async()=>{await db?.end();await cluster?.stop();if(directory)await rm(directory,{recursive:true,force:true});},30_000);

  it("authenticates the selected source closure after JSON transport",()=>{
    const result=verifyRecoveryBundle(JSON.parse(JSON.stringify(envelope)),trust,sources);
    expect(result).toMatchObject({dumpSha256:sources.dump.sha256,artifactVersions:2,receiptReferences:1});
    expect(envelope.manifest.protectedReceipts.boundWorkEventIds).toEqual(["event-a"]);
    expect(envelope.manifest.artifactVersions.map(version=>version.versionId)).toEqual(["external-v1","inline-v1"]);
    expect(JSON.stringify(envelope)).not.toContain("original inline version");
    expect(JSON.stringify(envelope)).not.toContain("acknowledged protected result");
  });

  it("rejects another signer, changed signed metadata and a valid but unselected older bundle",()=>{
    expect(()=>verifyRecoveryBundle(envelope,{...trust,publicKey:wrongSigner.publicKey},sources)).toThrow("pinned signer");
    const changed=structuredClone(envelope);changed.manifest.dispatchAuthority.authorityId="another-owner";
    expect(()=>verifyRecoveryBundle(changed,trust,sources)).toThrow("pinned signer");
    const older=signRecoveryBundle({...selection,backupId:"older-valid-backup"},sources,signer.privateKey);
    expect(()=>verifyRecoveryBundle(older,trust,sources)).toThrow("operator-selected");
    expect(()=>verifyRecoveryBundle(envelope,{...trust,expectedRelease:{...selection.release,patchSha256:sha("different build")}},sources)).toThrow("replacement build differs");
  });

  it("rejects even a completely valid rechecksummed database cut substituted for the selected one",async()=>{
    await db.query("UPDATE finnor_os.users SET email='changed@example.test' WHERE id='employee-a'");
    const changed=copy();changed.dump=await dumpAllTables(cluster.url());changed.identityProvider.identities[0]!.email="changed@example.test";
    await db.query("UPDATE finnor_os.users SET email='employee@example.test' WHERE id='employee-a'");
    expect(()=>verifyRecoveryBundle(envelope,trust,changed)).toThrow("differs from signed");
  });

  it("rejects omitted or mutated artifact and receipt storage before restore",()=>{
    const missing=copy();missing.externalArtifacts=[];
    expect(()=>verifyRecoveryBundle(envelope,trust,missing)).toThrow("external artifact exact version missing");
    const changed=copy();changed.externalArtifacts[0]!.bytes[0]=changed.externalArtifacts[0]!.bytes[0]!^1;
    expect(()=>verifyRecoveryBundle(envelope,trust,changed)).toThrow("artifact version bytes differ");
    const receiptChanged=copy();receiptChanged.receiptFiles[0]!.bytes[0]=receiptChanged.receiptFiles[0]!.bytes[0]!^1;
    expect(()=>verifyRecoveryBundle(envelope,trust,receiptChanged)).toThrow("receipt file differs");
    const missingReceipt=copy();missingReceipt.protectedReceipts.references=[];
    expect(()=>signRecoveryBundle(selection,missingReceipt,signer.privateKey)).toThrow("Work receipt reference");
  });

  it("requires immutable secret versions, every active identity and retained authority",()=>{
    const missingSecret=copy();missingSecret.secretVersions.pop();
    expect(()=>signRecoveryBundle(selection,missingSecret,signer.privateKey)).toThrow("required managed secret version missing");
    const alias=copy();alias.secretVersions[0]!.versionId="AWSCURRENT";
    expect(()=>signRecoveryBundle(selection,alias,signer.privateKey)).toThrow("immutable version");
    const wrongIdentity=copy();wrongIdentity.identityProvider.identities[0]!.tenantId="tenant-b";
    expect(()=>signRecoveryBundle(selection,wrongIdentity,signer.privateKey)).toThrow("identity provider/database mapping");
    const missingIdentity=copy();missingIdentity.identityProvider.identities=[];
    expect(()=>signRecoveryBundle(selection,missingIdentity,signer.privateKey)).toThrow("active employee identity absent");
    const restoredAuthority=copy();(restoredAuthority.dispatchAuthority as any).retention="restored-with-application";
    expect(()=>signRecoveryBundle(selection,restoredAuthority,signer.privateKey)).toThrow("cannot be restored");
    const omitted=copy();delete(omitted as any).preparedImage;
    expect(()=>signRecoveryBundle(selection,omitted,signer.privateKey)).toThrow("exact recovery source set");
  });

  it("does not accept self-consistent receipt files whose journal loses the referenced commitment",()=>{
    const changed=copy();const journal=changed.receiptFiles.find(file=>file.path==="protected/commitments.jsonl")!;
    journal.bytes=Buffer.alloc(0);const metadata=changed.protectedReceipts.files.find(file=>file.path===journal.path)!;
    metadata.sha256=sha(journal.bytes);metadata.sizeBytes=0;
    expect(()=>signRecoveryBundle(selection,changed,signer.privateKey)).toThrow("journal/head checkpoint differs");
  });

  it("uses deterministic JSON and rejects values that have implicit or ambiguous encodings",()=>{
    expect(canonicalRecoveryManifest({z:1,A:2,a:3})).toBe('{"A":2,"a":3,"z":1}');
    expect(canonicalRecoveryManifest({a:3,z:1,A:2})).toBe(canonicalRecoveryManifest({z:1,A:2,a:3}));
    for(const invalid of [new Date(),{value:undefined},NaN,Array(1)])expect(()=>canonicalRecoveryManifest(invalid)).toThrow("RECOVERY_BUNDLE_INVALID");
    expect(()=>canonicalRecoveryManifest({get value(){return 1;}})).toThrow("accessor");
    const accessor=[1];Object.defineProperty(accessor,0,{get:()=>1});
    expect(()=>canonicalRecoveryManifest(accessor)).toThrow("accessor");
    expect(()=>canonicalRecoveryManifest(Object.assign([1],{extra:"not JSON"}))).toThrow("canonical array");
  });
});
