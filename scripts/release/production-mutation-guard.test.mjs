import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import test from "node:test"
import { assertProductionMutationCapability, authorizationDigest, validateGitHubOidcClaims, validateProductionMutationAuthorization, verifyGitHubOidcJwtSignature } from "./production-mutation-guard.mjs"

const sha = "a".repeat(40)
const now = Date.parse("2026-09-16T10:00:00.000Z")
const operation = "database-migrate"
const contractSha256 = "b".repeat(64)
const contract = {
  schemaVersion: 2,
  canonicalGit: {
    branch: "main",
    repository: "parammm390/finnor-ai",
    repositoryId: "1306076635",
    repositoryOwnerId: "221117685",
  },
  release: {
    mutationAuthorization: {
      schema: "finnor-production-mutation-authorization.v1",
      workflowPath: ".github/workflows/production-release.yml",
      workflowName: "production-release",
      oidcAudience: "finnor-production-mutation.v1",
      maxAgeSeconds: 7200,
      certificationJobs: ["post-merge-certification"],
      allowedOperations: [operation, "vercel-production-deploy"],
    },
  },
}
const context = {
  actions: "true",
  eventName: "push",
  ref: "refs/heads/main",
  sha,
  head: sha,
  remoteMain: sha,
  dirty: "",
  repository: contract.canonicalGit.repository,
  repositoryId: contract.canonicalGit.repositoryId,
  repositoryOwnerId: contract.canonicalGit.repositoryOwnerId,
  runId: "9001",
  runAttempt: "2",
  workflowRef: "parammm390/finnor-ai/.github/workflows/production-release.yml@refs/heads/main",
  environment: "production",
  releaseSource: "github-actions",
}
const oidcClaims = {
  iss: "https://token.actions.githubusercontent.com",
  aud: contract.release.mutationAuthorization.oidcAudience,
  iat: Math.floor((now - 30_000) / 1000),
  nbf: Math.floor((now - 30_000) / 1000),
  exp: Math.floor((now + 5 * 60_000) / 1000),
  sub: "repo:parammm390@221117685/finnor-ai@1306076635:environment:production",
  repository: context.repository,
  repository_id: context.repositoryId,
  repository_owner_id: context.repositoryOwnerId,
  ref: context.ref,
  ref_protected: "true",
  sha,
  run_id: context.runId,
  run_attempt: context.runAttempt,
  event_name: context.eventName,
  environment: context.environment,
  workflow: contract.release.mutationAuthorization.workflowName,
  workflow_ref: context.workflowRef,
  job_workflow_ref: context.workflowRef,
}
const oidcIdentity = validateGitHubOidcClaims({ claims: oidcClaims, context, contract, now })
const job = {
  name: "post-merge-certification",
  id: 7123,
  run_id: Number(context.runId),
  head_sha: sha,
  run_attempt: Number(context.runAttempt),
  completed_at: new Date(now - 10_000).toISOString(),
  status: "completed",
  conclusion: "success",
}
const certification = { name: job.name, id: job.id, runAttempt: job.run_attempt, completedAt: job.completed_at, conclusion: job.conclusion }
const payload = {
  schema: contract.release.mutationAuthorization.schema,
  repository: context.repository,
  repositoryId: context.repositoryId,
  repositoryOwnerId: context.repositoryOwnerId,
  commitSha: sha,
  runId: context.runId,
  runAttempt: Number(context.runAttempt),
  workflowPath: contract.release.mutationAuthorization.workflowPath,
  ref: context.ref,
  eventName: context.eventName,
  environment: context.environment,
  contractSchemaVersion: contract.schemaVersion,
  contractSha256,
  oidcIdentity,
  issuedAt: new Date(now - 1_000).toISOString(),
  expiresAt: new Date(now + 60_000).toISOString(),
  allowedOperations: [...contract.release.mutationAuthorization.allowedOperations],
  certifications: [certification],
}
const authorization = { ...payload, digest: authorizationDigest(payload) }
const live = {
  repo: { id: Number(context.repositoryId), full_name: context.repository, owner: { id: Number(context.repositoryOwnerId) } },
  run: { id: Number(context.runId), run_attempt: Number(context.runAttempt), event: "push", head_branch: "main", head_sha: sha, path: contract.release.mutationAuthorization.workflowPath, status: "in_progress" },
  jobs: [job],
}

function verify(overrides = {}) {
  return validateProductionMutationAuthorization({ authorization, operation, context, contract, contractSha256, live, oidcClaims, now, ...overrides })
}

test("valid certified exact-run authorization permits the allowlisted operation", () => {
  const validatedEvidence = verify()
  assert.deepEqual(validatedEvidence, { ok: true, operation, commitSha: sha, runId: "9001", digest: authorization.digest, oidcSubject: oidcClaims.sub })
  assert.throws(() => assertProductionMutationCapability(validatedEvidence, operation), /certified database-migrate production mutation capability/)
})

test("GitHub OIDC identity is cryptographically verified and exactly release-bound", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(oidcClaims)).toString("base64url")
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${body}`), privateKey).toString("base64url")
  const token = `${header}.${body}.${signature}`
  const jwk = publicKey.export({ format: "jwk" })
  assert.deepEqual(verifyGitHubOidcJwtSignature(token, { keys: [{ ...jwk, kid: "test-key" }] }), oidcClaims)
  assert.throws(() => verifyGitHubOidcJwtSignature(`${header}.${body}.${Buffer.from("tampered").toString("base64url")}`, { keys: [{ ...jwk, kid: "test-key" }] }), /signature is invalid/)
  assert.throws(() => verify({ oidcClaims: { ...oidcClaims, ref_protected: "false" } }), /protected main ref/)
  assert.throws(() => verify({ oidcClaims: { ...oidcClaims, run_id: "9002" } }), /run id/)
})

test("stale and tampered authorization evidence fails closed", () => {
  assert.throws(() => verify({ now: Date.parse(payload.expiresAt) + 1 }), /stale/)
  assert.throws(() => verify({ authorization: { ...authorization, commitSha: "c".repeat(40) } }), /digest/)
  assert.throws(() => verify({ contractSha256: "d".repeat(64) }), /deployment contract/)
})

test("wrong SHA, run, repository, environment, or newly advanced main fails closed", () => {
  assert.throws(() => verify({ context: { ...context, sha: "c".repeat(40), head: "c".repeat(40), remoteMain: "c".repeat(40) } }), /SHA/)
  assert.throws(() => verify({ context: { ...context, runId: "9002" } }), /run id|workflow run/)
  assert.throws(() => verify({ context: { ...context, repositoryId: "7" } }), /repository id/)
  assert.throws(() => verify({ context: { ...context, environment: "preview" } }), /protected production environment/)
  assert.throws(() => verify({ context: { ...context, remoteMain: "e".repeat(40) } }), /current origin\/main/)
})

test("missing or failed exact certification job and unauthorized operations fail closed", () => {
  assert.throws(() => verify({ live: { ...live, jobs: [{ ...live.jobs[0], conclusion: "failure" }] } }), /certification job/)
  assert.throws(() => verify({ live: { ...live, run: { ...live.run, status: "completed" } } }), /active canonical release/)
  assert.throws(() => verify({ operation: "unknown-production-write" }), /not allowlisted/)
  assert.throws(() => verify({ context: { ...context, dirty: " M package.json" } }), /unmodified canonical checkout/)
})

test("retrying failed jobs retains only fresh successful certification of this exact release", () => {
  const priorJob = { ...job, id: job.id - 1, run_attempt: 1 }
  const priorCertification = { ...certification, id: priorJob.id, runAttempt: 1 }
  const retryPayload = { ...payload, certifications: [priorCertification] }
  const retryAuthorization = { ...retryPayload, digest: authorizationDigest(retryPayload) }
  const retry = (jobs, evidence = retryAuthorization) => verify({ authorization: evidence, live: { ...live, jobs } })
  assert.equal(retry([priorJob]).ok, true)
  assert.throws(() => retry([priorJob, { ...job, conclusion: "failure" }]), /certification job is not successful/)
  assert.throws(() => retry([priorJob, { ...job, status: "in_progress", conclusion: null }]), /certification job is not successful/)
  assert.throws(() => retry([priorJob, job]), /does not match the current successful/)
  assert.throws(() => retry([priorJob, { ...priorJob, id: priorJob.id - 1 }]), /certification job is not successful/)
  assert.throws(() => retry([{ ...priorJob, head_sha: "d".repeat(40) }]), /no exact run and SHA/)
  assert.throws(() => retry([{ ...priorJob, run_id: Number(context.runId) + 1 }]), /no exact run and SHA/)
  assert.throws(() => retry([{ ...priorJob, run_attempt: 3 }]), /no exact run and SHA/)
  const stale = new Date(now - (contract.release.mutationAuthorization.maxAgeSeconds * 1000 + 1)).toISOString()
  assert.throws(() => retry([{ ...priorJob, completed_at: stale }]), /outside its valid time window/)
  assert.throws(() => retry([{ ...priorJob, id: priorJob.id - 1 }]), /does not match the current successful/)
  const oldAuthorization = { ...retryPayload, runAttempt: 1 }
  assert.throws(() => retry([priorJob], { ...oldAuthorization, digest: authorizationDigest(oldAuthorization) }), /bound to a different SHA or workflow run/)
})

test("manual dispatch requires the same certified main and matching signed and live event", () => {
  const dispatchedContext = { ...context, eventName: "workflow_dispatch" }
  const dispatchedClaims = { ...oidcClaims, event_name: "workflow_dispatch" }
  const dispatchedPayload = { ...payload, eventName: "workflow_dispatch" }
  const dispatched = {
    context: dispatchedContext,
    oidcClaims: dispatchedClaims,
    authorization: { ...dispatchedPayload, digest: authorizationDigest(dispatchedPayload) },
    live: { ...live, run: { ...live.run, event: "workflow_dispatch" } },
  }
  assert.equal(verify(dispatched).ok, true)
  assert.throws(() => verify({ ...dispatched, context: { ...dispatchedContext, ref: "refs/heads/feature" } }), /requires refs\/heads\/main/)
  assert.throws(() => verify({ ...dispatched, oidcClaims }), /GitHub OIDC event/)
  assert.throws(() => verify({ ...dispatched, live }), /active canonical release/)
  assert.throws(() => verify({ ...dispatched, authorization }), /wrong workflow, ref, event, or environment/)
  assert.throws(() => verify({ ...dispatched, live: { ...dispatched.live, jobs: [] } }), /certification job/)
})

test("local, feature-branch, unrelated-event, and noncanonical workflow contexts never authorize mutation", () => {
  assert.throws(() => verify({ context: { ...context, actions: undefined } }), /restricted to GitHub Actions/)
  assert.throws(() => verify({ context: { ...context, eventName: "pull_request" } }), /requires a push or workflow_dispatch event/)
  assert.throws(() => verify({ context: { ...context, ref: "refs/heads/feature/phase9" } }), /requires refs\/heads\/main/)
  assert.throws(() => verify({ context: { ...context, workflowRef: "parammm390/finnor-ai/.github/workflows/phase9-production-pe-bootstrap.yml@refs/heads/main" } }), /canonical main workflow/)
})
