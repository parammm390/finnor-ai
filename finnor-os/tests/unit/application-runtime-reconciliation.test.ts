import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { controlledWriteReceipts } from "../../scripts/s6/controlled-write-receipts.mts";
import { canonical } from "../../packages/governed-execution/src/protocol";
import { brokerHash } from "../../packages/governed-execution/src/broker-io";
import { describe, expect, it, vi } from "vitest";
import { supplierScope } from "../../apps/worker/src/handlers/standing-supplier-claim";
import { requireApplicationDevelopmentAdapter, requireProtectedAdapter } from "../../packages/governed-execution/src/adapter-contract";
import {
  applicationObservationReadbackDelay,
  classifyNativeApplicationObservation,
} from "../../packages/private-equity/src/application-semantics/runtime";

function observation(overrides: Record<string, unknown> = {}, observedPrincipal = "principal") {
  const before = {
    scope: { application: "app", account: "account" }, target: { id: "record" },
    applicationRevision: "app-v1", schemaDigest: "schema-v1", observationQualification: "LAWFUL_INDEPENDENT_READBACK",
    recordRevision: "1", state: {}, unavailableFields: [], observedAt: "2026-01-01T00:00:00.000Z",
  };
  const after = { ...before, recordRevision: "2", observedAt: "2026-01-01T00:00:02.000Z" };
  const identity = { requestId: "request", effectId: "effect", obligationId: "obligation", idempotencyKey: "key",
    parentId: "parent", deadline: "2026-01-01T00:01:00.000Z" };
  const input = {
    request: { possible_egress: true, body: { wire: { expectedVersion: "1", identity,
      context: { principalId: "principal", applicationVersion: "1", schemaRevision: "schema", semanticRevision: 1 } } } },
    before,
    after,
    observedRequest: { available: true, sourceRef: { layer: "X2", type: "request", id: "source", contentDigest: "digest" },
      body: { applicationId: "app", accountId: "account", recordId: "record", principalId: observedPrincipal, request: identity,
        applicationVersion: "1", schemaRevision: "schema", semanticRevision: 1, status: "RECORDED",
        acceptedAt: "2026-01-01T00:00:01.000Z", completedAt: null } },
    response: null,
    parameters: {},
    ...overrides,
  };
  return classifyNativeApplicationObservation(input as unknown as Parameters<typeof classifyNativeApplicationObservation>[0]);
}

describe("application observation readback reconciliation", () => {
  it("withholds an otherwise identical record transition when the independent request names a different actor", () => {
    expect(observation().disposition).toBe("VERIFIED");
    expect(observation({}, "another-principal")).toMatchObject({
      disposition: "UNKNOWN", reason: "EXACT_REQUEST_SCOPE_UNPROVED",
    });
  });

  it("replays the accepted provider receipt without signing a later record on read", () => {
    const release = generateKeyPairSync("ed25519");
    const recipient = controlledWriteReceipts({ tenantId: randomUUID(), principalId: randomUUID(),
      providerOrigin: "https://127.0.0.1", validUntil: new Date(Date.now() + 60_000).toISOString(),
      releaseKey: release.privateKey });
    const record = { applicationAccountId: randomUUID(), recordKey: "demo", lastOperationId: randomUUID(),
      version: '"v2"', fields: { readiness: 0.15 } };
    expect(recipient.read(record)).not.toHaveProperty("proof");
    recipient.accept(record, '"v1"');
    const result = recipient.read(record);
    if (!("proof" in result)) throw Error("Missing original provider receipt");
    const { signature: issuerSignature, ...issuer } = result.proof.issuer;
    const { signature, ...receipt } = result.proof.receipt;
    expect(verify(null, Buffer.from(canonical(issuer)), release.publicKey, Buffer.from(issuerSignature, "base64"))).toBe(true);
    expect(verify(null, Buffer.from(canonical(receipt)), issuer.publicKey, Buffer.from(signature, "base64"))).toBe(true);
    expect(receipt).toMatchObject({ operationId: record.lastOperationId, beforeVersion: '"v1"', resultVersion: '"v2"',
      changesDigest: brokerHash(record.fields) });
    const edit = { ...record, version: '"v3"' };
    expect(recipient.read(edit)).toEqual({ record: edit, proof: result.proof });
    expect(recipient.read({ ...edit, recordKey: "other" })).not.toHaveProperty("proof");
    expect(recipient.read({ ...edit, applicationAccountId: randomUUID() })).not.toHaveProperty("proof");
    expect(() => recipient.accept(edit, record.version)).toThrow("INVALID_CONTROLLED_ACCEPTANCE");
  });

  it("keeps application and supplier test actions out of protected dispatch", () => {
    try {
      vi.stubEnv("FINNOR_ENVIRONMENT", "staging");
      vi.stubEnv("FINNOR_X2_PROFILE", "ordinary_disposable");
      expect(requireApplicationDevelopmentAdapter("DISPOSABLE_TEST_AUTHORITY").adapter).toBe("APPLICATION_OPERATION_V1");
      expect(() => requireProtectedAdapter("APPLICATION_OPERATION_V1")).toThrow("S6_PROTECTED_EGRESS_ADAPTER_UNADMITTED");
      expect(requireProtectedAdapter("CONDITIONAL_JSON_RECORD_V1").adapter).toBe("CONDITIONAL_JSON_RECORD_V1");
      const input = JSON.stringify({ tenantId: randomUUID(), workId: randomUUID(), rightDigest: "sha256:" + "0".repeat(64) });
      expect(supplierScope(input)).toEqual(JSON.parse(input));
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("FINNOR_ENVIRONMENT", "production");
      expect(() => requireApplicationDevelopmentAdapter("DISPOSABLE_TEST_AUTHORITY")).toThrow("S6_APPLICATION_PROTECTED_DOMAIN_UNADMITTED");
      expect(() => supplierScope(input)).toThrow("Disposable supplier sender outside test installation");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("retries only read-only provider states that can become authoritative", () => {
    expect(applicationObservationReadbackDelay("EXACT_REQUEST_READBACK_UNAVAILABLE", 0, 1_000, 10_000)).toBe(100);
    expect(applicationObservationReadbackDelay("ASYNC_ACCEPTANCE_NOT_COMPLETED", 3, 1_000, 10_000)).toBe(800);
    expect(applicationObservationReadbackDelay("EXACT_REQUEST_SCOPE_UNPROVED", 0, 1_000, 10_000)).toBeNull();
    expect(applicationObservationReadbackDelay("EXACT_POSTCONDITION_COVERAGE_UNAVAILABLE", 0, 1_000, 10_000)).toBeNull();
  });

  it("is finite and never crosses the original deadline", () => {
    expect(applicationObservationReadbackDelay("EXACT_REQUEST_READBACK_UNAVAILABLE", 5, 1_000, 10_000)).toBeNull();
    expect(applicationObservationReadbackDelay("EXACT_REQUEST_READBACK_UNAVAILABLE", 2, 9_700, 10_000)).toBeNull();
    expect(applicationObservationReadbackDelay("EXACT_REQUEST_READBACK_UNAVAILABLE", -1, 1_000, 10_000)).toBeNull();
  });

  it("separates transient readback absence from terminal scope and coverage failures", () => {
    expect(observation({ observedRequest: { available: false, sourceRef: null, body: null } }).reason)
      .toBe("EXACT_REQUEST_READBACK_UNAVAILABLE");
    const wrongScope = observation().reason === "INDEPENDENT_EXACT_REQUEST_AND_RECORD_TRANSITION"
      ? observation({ observedRequest: { available: true, sourceRef: { layer: "X2", type: "request", id: "source", contentDigest: "digest" },
        body: { applicationId: "other" } } }) : null;
    expect(wrongScope?.reason).toBe("EXACT_REQUEST_SCOPE_UNPROVED");
    const base = {
      scope: { application: "app", account: "account" }, target: { id: "record" }, applicationRevision: "app-v1",
      schemaDigest: "schema-v1", observationQualification: "LAWFUL_INDEPENDENT_READBACK", recordRevision: "2",
      state: {}, unavailableFields: ["reporting"], observedAt: "2026-01-01T00:00:02.000Z",
    };
    expect(observation({ after: base }).reason).toBe("EXACT_POSTCONDITION_COVERAGE_UNAVAILABLE");
  });
});
