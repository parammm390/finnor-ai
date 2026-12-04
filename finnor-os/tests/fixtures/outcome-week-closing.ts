import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import { withTenant } from "@finnor/db";
import { createDocument, appendDocumentVersion } from "@finnor/data-platform";
import { createEvidenceSource } from "@finnor/memory";
import { ClosingSpecSchema, type ClosingObservation } from "@finnor/shared-types";
import { closingCanonical, closingDigest } from "../../packages/private-equity/src/closing/compiler";
import type { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";

type Signed = Awaited<ReturnType<typeof browserHttpFixture>>;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export async function startWeekClosing(admin: pg.Client, databaseUrl: string, directory: string, tenant: string,
  employee: string, reviewer: string, company: string, validUntil: string) {
  const scratch = await mkdtemp(join(tmpdir(), "finnor-outcome-check-"));
  const token = randomBytes(32).toString("base64url");
  const tokenPath = join(scratch, "bearer");
  await writeFile(tokenPath, token, { mode: 0o600 });
  const reserved = createServer();
  reserved.listen(0, "127.0.0.1");
  await once(reserved, "listening");
  const address = reserved.address();
  if (!address || typeof address === "string") throw Error("Fixture checker requires a loopback port");
  const port = address.port;
  await new Promise<void>((resolve, reject) => reserved.close(error => error ? reject(error) : resolve()));
  await admin.query("ALTER ROLE finnor_closing_checker LOGIN PASSWORD 'finnor_closing_checker'");
  const checkerUrl = new URL(databaseUrl);
  checkerUrl.username = "finnor_closing_checker";
  checkerUrl.password = "finnor_closing_checker";
  const child = spawn(process.execPath, ["--import=tsx", "packages/epistemic-runtime/src/closing-checker-service.mts"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_ENV: "test", FINNOR_V3_CHECKER_DATABASE_URL: checkerUrl.toString(),
      FINNOR_V3_CHECKER_BEARER: token, FINNOR_V3_CHECKER_PORT: String(port) },
  });
  const checkerOutput: string[] = [];
  child.stderr!.on("data", chunk => checkerOutput.push(String(chunk)));
  const checkerDigest = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(Error("Fixture independent checker did not start")), 15_000);
    child.stdout!.on("data", chunk => {
      output += String(chunk);
      const digest = /"checkerDigest"\s*:\s*"([0-9a-f]{64})"/.exec(output)?.[1];
      if (digest) { clearTimeout(timer); resolve(digest); }
    });
    child.once("exit", code => { clearTimeout(timer); reject(Error(`Independent checker exited with status ${code}: ${checkerOutput.join("").slice(-1200)}`)); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
  }).catch(async error => { child.kill(); await rm(scratch, { recursive: true, force: true }); throw error; });
  process.env.FINNOR_V3_CHECKER_ORIGIN = `http://127.0.0.1:${port}`;
  process.env.FINNOR_V3_CHECKER_CLIENT_TOKEN_FILE = tokenPath;
  const checker = {
    async close() {
      if (child.exitCode === null && !child.killed) {
        child.kill();
        await once(child, "exit");
      }
      await rm(scratch, { recursive: true, force: true });
      await writeFile(join(directory, "closing-checker.log"), checkerOutput.join(""));
    },
  };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const [binding] = (await admin.query(`SELECT to_jsonb(a) assignment,to_jsonb(r) definition
    FROM finnor_os.employee_role_assignments a JOIN finnor_os.employee_roles r ON r.tenant_id=a.tenant_id AND r.id=a.role_id
    WHERE a.tenant_id=$1 AND a.employee_id=$2 AND r.key='outcome-week-owner'`, [tenant, employee])).rows;
  const roleRef = { owner: "@finnor/authority", kind: "role-bound-legal-entity", id: binding.assignment.id,
    version: "1", contentDigest: closingDigest(binding.assignment) };
  const requirement = (key: string, kind: "DOCUMENT_EXECUTION" | "LEGAL_EFFECTIVENESS") => ({
    key, required: true, dependsOn: [], evidence: {
      kind, predicateDigest: hash(key), issuerIds: ["week-reviewer"], channels: ["disposable-contract"], maxAgeMs: 3600_000,
    },
  });
  const issuer = {
    id: "week-reviewer", publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(), actorId: reviewer,
    status: "ACTIVE", qualifiedScopes: ["closing-spec", "legal-effectiveness"],
    kinds: ["LEGAL_SPEC_ACCEPTANCE", "DOCUMENT_EXECUTION", "LEGAL_EFFECTIVENESS"],
    channels: ["disposable-contract"], validUntil, environment: "DEVELOPMENT",
    qualificationRef: { owner: "fixture", kind: "controlled-issuer", id: reviewer, version: "1", contentDigest: hash(reviewer) },
  };
  const profileId = "week-independent-closing";
  const profile = {
    schema: "finnor.closing-profile.v1", environment: "DEVELOPMENT", checkerDigest, legalScope: "DISPOSABLE_NON_PAYMENT_DEALS",
    issuers: [issuer], roleBindings: [{ ref: roleRef, principalId: employee, assignmentId: binding.assignment.id,
      assignmentDigest: closingDigest(binding.assignment), roleDefinitionDigest: closingDigest(binding.definition), legalEntityIds: [company] }],
    providers: [], prerequisiteAdmissions: { V1: null, V2: null }, irreversibleOrdering: "EXPLICIT_DEPENDENCIES_WITH_RETAINED_EXPOSURE_NOT_ATOMIC",
  };
  await admin.query(`INSERT INTO finnor_os.pe_closing_profiles(tenant_id,id,revision,environment,status,body,digest,valid_until)
    VALUES($1,$2,1,'DEVELOPMENT','ACTIVE',$3::jsonb,$4,$5)`,
  [tenant, profileId, JSON.stringify({ ...profile, admission: null }), closingDigest(profile), validUntil]);
  return {
    ...checker, checkerDigest,
    async prepare(http: Signed, dealId: string, termsVersionId: string) {
      const terms = `Fixture ${dealId}: legal effectiveness and signed document only. No monetary settlement or rights transfer.`;
      const termsDigest = hash(terms);
      const source = await createEvidenceSource(tenant, { sourceKey: `week-terms:${dealId}`, sourceType: "independently_accepted_transaction_terms", title: "Approved terms" });
      await admin.query(`INSERT INTO finnor_os.evidence_source_versions(id,source_id,scope,tenant_id,version_number,content_hash,content,snapshot,as_of,retrieved_at,created_at)
        VALUES($1,$2,'tenant',$3,1,$4,$5,'{}',clock_timestamp(),clock_timestamp(),clock_timestamp())`, [termsVersionId, source.id, tenant, termsDigest, terms]);
      const bytes = Buffer.from(terms, "utf8");
      const doc = await withTenant(tenant, async db => {
        const { documentId } = await createDocument(db, { tenantId: tenant, kind: "json", title: "Approved agreement",
          provenance: { sourceSystem: "fixture:outcome-pack-week", createdBy: employee } });
        const version = await appendDocumentVersion(db, { tenantId: tenant, documentId, bytes,
          mediaType: "text/plain", format: "unknown", origin: "manual_upload", actor: employee,
          head: { kind: "current", key: "default", expectedVersionId: null } });
        return { documentId, documentVersionId: version.id, documentDigest: hash(bytes) };
      }, employee);
      const agreement = { ...requirement("agreement", "DOCUMENT_EXECUTION"), ...doc, approvedTermsRevision: termsVersionId,
        signers: [{ principalId: employee, legalEntityId: company, roleRef }] };
      const law = { ...requirement("legal-effectiveness", "LEGAL_EFFECTIVENESS"), jurisdiction: "FIXTURE",
        legalBasisDigest: hash(terms + "legal"), professionalScope: "legal-effectiveness", operationKey: null, dependsOn: [agreement.key] };
      const spec = ClosingSpecSchema.parse({
        schema: "finnor.closing-spec.v1", transactionId: dealId, tenantId: tenant, approvedTermsRevision: termsVersionId,
        approvedTermsDigest: termsDigest, profileId, environment: "DEVELOPMENT",
        originalGrant: { episodeRef: { owner: "fixture", kind: "preapproved-episode", id: dealId, version: "1", contentDigest: termsDigest },
          deadlineAt: validUntil, maxSteps: 24, maxHumanSeconds: 120, maxComputeDataIntegrationUsd: "0" },
        documents: [agreement], conditions: [], legalEffectiveness: [law], fundsFlows: [], rightsTransfers: [],
        funding: [], beneficiaries: [], continuingDuties: [], steps: [], dependencyKeys: [`closing-fixture:${dealId}`],
        assumptions: [terms], unsupportedPredicates: [],
      });
      const specDigest = closingDigest(spec);
      const observation = (factId: string, requirementKey: string, predicateDigest: string, kind: ClosingObservation["kind"],
        scope: string | null, claims: Record<string, unknown>) => {
        const body = { schema: "finnor.closing-observation.v1", factId, tenantId: tenant, transactionId: dealId,
          specDigest, approvedTermsRevision: termsVersionId, requirementKey, predicateDigest, kind, issuerId: issuer.id,
          channel: "disposable-contract", actorId: reviewer, professionalScope: scope, status: "CONFIRMED",
          observedAt: new Date().toISOString(), validUntil, claims, supersedesFactIds: [] };
        return { ...body, signature: sign(null, Buffer.from(closingCanonical(body)), privateKey).toString("base64") };
      };
      const suffix = termsVersionId.slice(-6);
      const submitted = await http.request("closing/submit", {
        spec, expectedSpecDigest: specDigest, acceptedTermsEvidence: { sourceId: source.id, versionId: termsVersionId },
        legalAcceptance: observation(`cb844bbb-04c9-4319-9000-000000${suffix}`, "closing-spec", specDigest, "LEGAL_SPEC_ACCEPTANCE",
          "closing-spec", { accepted: true, specDigest }), idempotencyKey: `week-legal-spec:${dealId}`,
      });
      if (submitted.status !== 202 || submitted.body.status !== "PROPOSED") throw Error(`Closing fixture intake ${submitted.status} ${JSON.stringify(submitted.body)}`);
      const { programmeId, workId } = submitted.body as { programmeId: string; workId: string };
      const observe = async (fact: ReturnType<typeof observation>) => {
        for (let attempt = 1; ; attempt++) {
          const response = await http.request("closing/observe", { programmeId, observation: fact }, "other");
          if (response.status === 200 || response.status === 202) return;
          if (response.status < 500 || attempt === 8) throw Error(`Closing observation ${response.status} ${JSON.stringify(response.body)}`);
          await delay(attempt * 120);
        }
      };
      return {
        programmeId, workId,
        executed: () => observe(observation(`cb844bbb-04c9-4319-9001-000000${suffix}`, agreement.key, agreement.evidence.predicateDigest,
          "DOCUMENT_EXECUTION", null, { ...doc, signers: agreement.signers })),
        effective: () => observe(observation(`cb844bbb-04c9-4319-9002-000000${suffix}`, law.key, law.evidence.predicateDigest,
          "LEGAL_EFFECTIVENESS", "legal-effectiveness", { effective: true, jurisdiction: law.jurisdiction, legalBasisDigest: law.legalBasisDigest })),
      };
    },
  };
}
