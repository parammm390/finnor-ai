import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { createCapitalFixtureBuilder, provisionTestFacilityBacking } from "../v4/owner-fixture.mts";
import { capitalDigest, type SignedEvent, type Terms } from "../../packages/private-equity/src/capital-formation/contracts";
import { capitalProgramme, capitalTx, readCapitalPublicationTx } from "../../packages/private-equity/src/capital-formation/store";

export async function prepareFinancingFixture(t: {
  backend: string; admin: pg.Client; support: ReturnType<typeof import("../s5/owner-fixture.mjs").createUpstreamFixtureSupport>;
  f: any; workInputId: string; lenderEntity: string; children: Set<ChildProcess>;
  request(path: string, body: unknown): Promise<any>; artifact(path: string, value: unknown): Promise<unknown>;
  enrol(f: any): Promise<unknown>; start(): Promise<void>; stop(): Promise<void>;
}) {
  const expires = Date.now() + 360000;
  const remainingCampaign = () => {
    const left = expires - Date.now();
    assert(left > 0, "Financing fixture deadline");
    return left;
  };
  const actor = async (role: string, config: any) => {
    const cp = spawn(process.execPath, [t.backend + "/scripts/v4/fixture-actor.mjs", role],
      { cwd: t.backend, env: { PATH: process.env.PATH, NODE_ENV: "test" }, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    t.children.add(cp);
    cp.once("exit", () => t.children.delete(cp));
    const rpc = (command: string, value: unknown) => new Promise<any>((resolve, reject) => {
      const id = randomUUID();
      const listener = (m: any) => {
        if (m.kind !== "RPC_RESULT" || m.id !== id) return;
        clearTimeout(timer); cp.off("message", listener);
        if (m.error) reject(Error(m.error)); else resolve(m.result);
      };
      const timer = setTimeout(() => { cp.off("message", listener); reject(Error("Actor deadline: " + role)); },
        Math.min(10000, remainingCampaign()));
      cp.on("message", listener);
      cp.send({ id, command, value });
    });
    return { rpc, public: await rpc("INIT", config), cp, role };
  };
  const { fixture } = createCapitalFixtureBuilder({ admin: () => t.admin, remainingCampaign, actor,
    registeredActors: [], http: (_f, route, body) => t.request(route, body), artifact: t.artifact,
    mounted: false, programmeWallMs: 900000 });
  const f = await fixture({ ...t.support, fixture: async () => ({ ...t.f }) }, "native-financing", false, {
    existing: { tenant: t.f.tenant, principal: t.f.principal, root: t.f.root, workId: t.f.workId, workInputId: t.workInputId },
    reserveTranche: true, existingDebtProviderId: t.lenderEntity,
  });
  await t.enrol(f);
  const call = async (op: string, body: unknown) => {
    const reply = await t.request("company-brain/capital-formation-" + op, body);
    assert(reply.status >= 200 && reply.status < 300, JSON.stringify(reply));
    return reply.body;
  };
  const programmeId = f.mandate.programmeId;
  const publication = () => capitalTx(f.ctx, async c => {
    const q = await capitalProgramme(f.ctx, programmeId, c);
    const value = await readCapitalPublicationTx(f.ctx, q, c);
    if (!value) return;
    const { evidence_version_id: evidenceVersionId } = (await c.query(
      "SELECT evidence_version_id FROM finnor_os.v4_publications WHERE tenant_id=$1 AND programme_id=$2 AND publication_id=$3",
      [f.tenant, programmeId, q.current_publication_id],
    )).rows[0];
    return { value, evidenceVersionId };
  });
  const wait = async <T,>(read: () => Promise<T | undefined>) => {
    while (remainingCampaign()) {
      const value = await read(); if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw Error("Financing publication unavailable");
  };
  await call("submit", f.request);
  await t.start();
  const prior = await wait(async () => {
    const current = await publication();
    return current?.value.artifacts.find(a => a.terms.instrument === "CORPORATE_DEBT");
  });
  await t.stop();
  const debt = f.domainActors.CORPORATE_DEBT;
  const original = prior.terms;
  const reserve = f.mandate.tranches.find((v: any) => v.purpose === "RESERVE");
  const terms: Terms = { ...original, conditions: [], covenants: [], executionDigest: capitalDigest("Disposable revised exact terms"),
    timingSchedule: { reserve: { trancheId: reserve.id, fundedBy: reserve.dueAt, releaseNotBefore: reserve.dueAt }, covenantTests: [] } };
  const facilityId = randomUUID();
  const reserveTerms: Terms = { ...original, facilityId, instrumentIdentity: facilityId, conditions: [], covenants: [],
    commitmentIdentity: original.commitmentIdentity + ":reserve", trancheId: reserve.id,
    amount: { ...original.amount, amountMinor: reserve.requiredMinor }, capacityResourceIds: ["reserve-capacity"],
    executionDigest: capitalDigest("Disposable reserve exact terms") };
  async function emit(signer: typeof debt.provider, kind: string, terms: Terms, extra: object = {}): Promise<SignedEvent> {
    const event = await signer.rpc("EVENT", { kind, context: { programmeId, providerEntityId: terms.providerEntityId,
      representativeId: terms.representativeId, instrument: terms.instrument, commitmentIdentity: terms.commitmentIdentity, terms }, extra });
    await call("event", { programmeId, event });
    return event;
  }
  await emit(debt.identity, "IDENTITY_CONFIRMED", reserveTerms, { identity: {
    legalName: "Hypothetical independently administered reserve facility", registryRecord: "DISPOSABLE_RESERVE_" + facilityId,
    jurisdiction: "DISPOSABLE_REGISTERED_DOMAIN", providerEligible: true,
    representativeActs: ["APPROACH", "NEGOTIATE", "EXECUTE_COMMITMENT"], permittedChannels: ["capital-disposable-http-v1"],
  } });
  async function accept(executed: Terms) {
    const execution = await emit(debt.provider, "COMMITMENT_EXECUTED", executed, { terms: executed });
    await emit(debt.professional, "PROFESSIONAL_DETERMINATION", executed, { determination: {
      operativeStatus: "EFFECTIVE", termsDigest: capitalDigest(executed), materialConditionIds: [], unsatisfiedConditionIds: [],
      interpretation: "Exact disposable facility and complete condition scope", legalBasisDigest: f.definition.legalBasisDigests.CORPORATE_DEBT,
      executionEstablished: true, issuerAuthorityEstablished: true, offeringActivityEstablished: true, liabilitiesComplete: true,
    } });
    return execution;
  }
  const execution = await accept(terms), reserveExecution = await accept(reserveTerms);
  const resource = await provisionTestFacilityBacking(t.support, f, execution);
  await provisionTestFacilityBacking(t.support, f, reserveExecution);
  await t.start();
  const exact = await wait(async () => {
    const current = await publication();
    const commitment = current?.value.package.commitments.find(c => c.termsDigest === capitalDigest(terms));
    const artifact = current?.value.artifacts.find(a => a.executed_commitment_terms_digest === capitalDigest(terms));
    if (current && commitment?.timingComparison?.zone === "EXACT_REAPPROVAL_REQUIRED"
      && commitment.eligibleUndrawnMinor === terms.amount.amountMinor && artifact && !current.value.package.conflicts.length
      && !current.value.package.unresolvedClaims.length) return { current, commitment, artifact };
  });
  await t.stop();
  const reference = { programmeId, publicationEvidenceVersionId: exact.current.evidenceVersionId,
    commitmentRef: { owner: "V4", id: exact.artifact.envelope.artifact_id, version: exact.artifact.envelope.schema_revision,
      contentDigest: exact.artifact.envelope.content_digest },
    timingComparisonDigest: capitalDigest(exact.commitment.timingComparison) };
  await t.artifact("financing/exact-checked-publication.json", { testOnly: true, workId: f.workId, workInputId: t.workInputId,
    reference, timingComparison: exact.commitment.timingComparison, execution, reserveExecution, resource });
  const amend = () => {
    const amendment = { ...terms, timingSchedule: { ...terms.timingSchedule!,
      reserve: { ...terms.timingSchedule!.reserve!, fundedBy: new Date(Date.parse(reserve.dueAt) + 1).toISOString() } },
      executionDigest: capitalDigest("Later disposable signed financing amendment") };
    return accept(amendment);
  };
  const waitForAccounting = (event: SignedEvent) => wait(async () => {
    const current = await publication();
    const commitment = current?.value.package.commitments.find(c => c.termsDigest === event.body.termsDigest
      && c.eventIds.includes(event.body.issuerId + ":" + event.body.eventId));
    if (current && commitment) {
      return { evidenceVersionId: current.evidenceVersionId, commitment };
    }
  });
  return { resource, reference, amend, verifyAmendedAccounting: async (effectId: string, amountMinor: string) => {
    const settled = await emit(debt.receiver, "FUNDING_OBSERVATION", terms, { funding: {
      receivingEntityId: terms.amount.legalEntityId, amount: { ...terms.amount, amountMinor },
      observationIdentity: randomUUID(), receiverConfirmed: true, settlementFinal: true, originalDrawEffectId: effectId,
      receivingRecord: "Independent disposable V4 receiving evidence", settlementRecord: "Independent disposable V4 settlement evidence",
    } });
    const before = await waitForAccounting(settled);
    const amendment = await amend();
    const after = await waitForAccounting(amendment);
    await t.artifact("financing-accounting/amended-accounting.json", { effectId, amountMinor, settled, before, amendment, after });
    assert.equal(before.commitment.fundingReceivedMinor, amountMinor);
    assert.equal(after.commitment.fundingReceivedMinor, amountMinor);
    assert.equal(after.commitment.fundingUnknownMinor, "0");
  } };
}
