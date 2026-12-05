import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Page } from "playwright";
import pg from "pg";
import { createBlankArtifactBytes, ingestArtifact } from "@finnor/artifacts";
import { closePool, createEmployeeConversationThread, updateEmployeeConversationThreadContext } from "@finnor/db";
import { attachCanonicalDocument, closeIcVoting, createDeal, finalizeIcDecision, recordIcVote } from "@finnor/private-equity";
import { OfficePackage, writeZip } from "@finnor/ooxml";
import { affectsCanvas, stageCanvasCut, type CanvasSelection } from "../../../../src/components/centropy/canvas/canvas-read-cut";
import type { CanvasCutManifest } from "../../../packages/shared-types/src/canvas-cut";
import { startDatabase } from "./database.mts";
import { startApi, startIdentity } from "./transport.mts";

const output = resolve(process.argv[2] ?? "canvas-cut-evidence");
const rounds = Number(process.env.CANVAS_CUT_ROUNDS ?? 24);
const frontend = "http://127.0.0.1:4697";
const rootDir = resolve(import.meta.dirname, "../../../..");
await mkdir(output, { recursive: true, mode: 0o700 });
const traffic: Array<{ path?: string; method?: string; status?: number; ms?: number; signed?: boolean }> = [];
const trace: unknown[] = [];
channel("centropy.canvas.cut").subscribe(message => trace.push(message));
const identity = await startIdentity();
const api = await startApi(resolve(rootDir, "finnor-os/apps/api/app/api"), traffic);
Object.assign(process.env, {
  NODE_USE_ENV_PROXY: "0", NO_PROXY: "127.0.0.1,localhost",
  SUPABASE_URL: identity.origin, FINNOR_AUTH_PROVIDER: "supabase", SUPABASE_SERVICE_ROLE_KEY: "local-canvas-audit",
  AUTH_DEV_BYPASS: "0", FINNOR_DB_POOL_MAX: "1", RATE_LIMIT_IP_PER_MINUTE: "10000", RATE_LIMIT_PER_MINUTE: "10000",
});
const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--webpack", "--hostname", "127.0.0.1", "--port", "4697"], {
  cwd: rootDir, stdio: ["ignore", "inherit", "inherit"], env: {
    ...process.env, NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1",
    FINNOR_OS_API_URL: api.origin, NEXT_PUBLIC_OS_API_URL: api.origin,
    NEXT_PUBLIC_SUPABASE_URL: identity.origin, NEXT_PUBLIC_SUPABASE_ANON_KEY: "local-canvas-audit",
  },
});
const evidence: Record<string, unknown> = { profile: "signed loopback identity, mounted Canvas, canonical owner routes and PostgreSQL",
  rounds, resources: { localAppPoolMaximum: 10, postgresMaxConnections: 18, postgresSharedBuffers: "64MB", browsers: 1, loadWriters: 1 },
  buckets: [], failures: [] };

function workbook(amount: number): Buffer {
  const archive = new OfficePackage(createBlankArtifactBytes("xlsx"));
  const parts = new Map([...archive.parts].map(([name, part]) => [name, part.bytes]));
  const sheet = "xl/worksheets/sheet1.xml";
  parts.set(sheet, Buffer.from(archive.text(sheet).replace('<c r="A1" t="inlineStr"><is><t></t></is></c>', `<c r="A1"><v>${amount}</v></c>`)));
  return writeZip(parts);
}

async function waitFor<T>(step: () => Promise<T | null | false>, ms = 35_000): Promise<T> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const value = await step();
    if (value) return value;
    await delay(20);
  }
  throw Error("Timed out waiting for the expected Canvas frame");
}

function p99(values: number[]) {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * .99) - 1];
}

const drawState = (page: Page) => page.evaluate(() => {
  const canvas = document.querySelector<HTMLElement>(".ct-canvas-document");
  if (!canvas) return null;
  const ic = canvas.querySelector<HTMLElement>('[data-type="ic_governance"]');
  return {
    signature: canvas.dataset.canvasCut ?? "",
    committee: ic?.innerText ?? "",
    underwriting: canvas.querySelector<HTMLElement>('[data-type="underwriting_summary"]')?.innerText ?? "",
    work: canvas.querySelector<HTMLElement>('[data-type="work_execution"]')?.innerText ?? "",
    exactUnderwritingValues: Array.from(canvas.querySelectorAll('[data-type="underwriting_summary"] [title^="Exact source value: "]'))
      .map(node => node.getAttribute("title")!.slice("Exact source value: ".length)),
    workState: canvas.querySelector('[data-type="work_execution"] .ct-canvas-block__lede')?.textContent ?? "",
    votingControl: Boolean(ic?.querySelector('select')),
    officialVoteAvailable: Boolean(ic?.querySelector('.ct-ic-vote select')),
    historical: ic?.innerText.includes("pinned to earlier evidence") ?? false,
  };
});

async function run(multiplier: number, browser: Awaited<ReturnType<typeof chromium.launch>>) {
  const db = await startDatabase();
  const frameFile = resolve(output, "frames-" + multiplier + "x.json");
  const frames: object[] = [];
  const requestStart = traffic.length;
  const traceStart = trace.length;
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const envelopes = new Map<string, { manifest: CanvasCutManifest; sources: Record<string, any>; raw: any; at: number }>();
  page.on("response", async response => {
    if (!response.url().endsWith("/company-brain/canvas-cut") || response.status() !== 200) return;
    const raw = await response.json().catch(() => null);
    if (raw?.signature) envelopes.set(raw.signature, { manifest: raw.manifest, sources: raw.sources, raw, at: performance.now() });
  });
  let writer: pg.Client | undefined;
  try {
    const fixture = db.seedCase();
    process.env.DATABASE_URL = db.appUrl;
    await closePool();
    identity.add(fixture.email, randomUUID());
    const auth = { tenantId: fixture.tenantId, userId: fixture.ownerId, employeeId: fixture.ownerId, role: "owner" as const };
    const actor = { auth };
    const root = { entityType: "pe_deal" as const, entityId: fixture.dealId };
    const selection: CanvasSelection = { workId: fixture.workId, root, icCaseId: fixture.icCaseId };
    const thread = await createEmployeeConversationThread({ tenantId: auth.tenantId, ownerEmployeeId: auth.userId, title: "Signed Canvas review" });
    await updateEmployeeConversationThreadContext({ tenantId: auth.tenantId, ownerEmployeeId: auth.userId, threadId: thread.id,
      activeWorkId: fixture.workId, activeReferences: [root] });
    const original = await ingestArtifact(auth, { title: "Signed review.xlsx", bytes: workbook(100), origin: "manual_upload" });
    await attachCanonicalDocument(actor, { dealId: root.entityId, entity: { entityType: "pe_investment_case", entityId: fixture.investmentCaseId },
      documentId: original.documentId, linkRole: "source" });
    await db.admin.query(
      `INSERT INTO finnor_os.pe_ic_source_links
        (tenant_id,deal_id,investment_case_id,ic_case_id,owner_kind,owner_id,source_kind,document_id,document_version_id,
         anchor_id,anchor_hash,relationship,truth_status,idempotency_key,created_by)
       SELECT c.tenant_id,c.deal_id,c.investment_case_id,c.id,'RECOMMENDATION',c.current_recommendation_id,
         'ARTIFACT_ANCHOR',$3,$4,n->>'id',n->>'hash','SUPPORTS','ATTACHED',$5,$6
       FROM finnor_os.pe_ic_cases c
       JOIN finnor_os.artifact_ir_snapshots s ON s.tenant_id=c.tenant_id AND s.version_id=$4
       CROSS JOIN LATERAL jsonb_array_elements(s.ir->'nodes') n
       WHERE c.tenant_id=$1 AND c.id=$2 AND n->>'hash' ~ '^[a-f0-9]{64}$' LIMIT 1`,
      [auth.tenantId, fixture.icCaseId, original.documentId, original.version.id, randomUUID(), auth.userId]).then(result => assert.equal(result.rowCount, 1));
    const unrelated: string[] = [];
    for (let index = 0; index < 4; index++) {
      const company = randomUUID();
      await db.admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,$3,'other')",
        [company, auth.tenantId, "unrelated-" + index]);
      const deal = await createDeal(actor, { targetOrganizationId: company, name: "Unrelated " + index, dealLeadEmployeeId: auth.userId,
        signedLoiAt: new Date(Date.now() - 86400000), targetClosingAt: new Date(Date.now() + 86400000 * 30) });
      unrelated.push(String(deal.row.id));
    }
    writer = new pg.Client({ connectionString: db.url });
    await writer.connect();
    // Deal graph owners may advance graph_version without rewriting terms
    // or moving the governing Deal through a terminal business transition.
    const advance = async (id: string) => {
      const updated = await writer!.query(
        "UPDATE finnor_os.pe_deals SET graph_version=graph_version+1,updated_at=clock_timestamp() WHERE tenant_id=$2 AND id=$1 RETURNING graph_version",
        [id, auth.tenantId],
      );
      const committedAt = performance.now();
      const current = await writer!.query<{ version: number }>(
        `SELECT entity_version AS version FROM finnor_os.canonical_entity_versions
          WHERE tenant_id=$1 AND entity_type='pe_deal' AND entity_id=$2
            AND (snapshot->>'graph_version')::int=$3 ORDER BY entity_version DESC LIMIT 1`,
        [auth.tenantId, id, updated.rows[0].graph_version],
      );
      assert.equal(current.rowCount, 1, "Deal graph advance must create durable source history");
      return { version: current.rows[0]!.version, committedAt };
    };

    await page.goto(frontend + "/centropy/login", { timeout: 120_000 });
    await page.locator('input[type="email"]').fill(fixture.email);
    await page.locator('input[type="password"]').fill(identity.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL(frontend + "/centropy");
    const canvasUrl = frontend + "/centropy/investigations/" + thread.id + "?icCaseId=" + fixture.icCaseId;
    await page.goto(canvasUrl, { timeout: 120_000 });
    await page.locator('[data-type="underwriting_summary"]').scrollIntoViewIfNeeded({ timeout: 60_000 });
    await page.locator('[data-type="ic_governance"]').scrollIntoViewIfNeeded({ timeout: 60_000 });

    let previous: string | null = null;
    let headVersion = original.version.id;
    let voteCount = 0;
    const frame = async (label: string, minimumVersion: number) => {
      const rendered = await waitFor(async () => {
        const display = await drawState(page);
        if (!display || display.signature === previous || !display.committee || !display.underwriting || !display.work) return false;
        const envelope = envelopes.get(display.signature);
        const rootVersion = envelope?.manifest.versions.projection?.records.find(record => record.entityId === root.entityId);
        const workbookHead = envelope?.manifest.versions.projection?.documents.find(doc => doc.documentId === original.documentId);
        if (!envelope || !rootVersion || rootVersion.entityVersion < minimumVersion || workbookHead?.versionId !== headVersion) return false;
        if (voteCount === 0 && !display.officialVoteAvailable) return false;
        if (envelope.sources.ic.votes.length !== voteCount || (voteCount === 3 && !envelope.sources.ic.decision)) return false;
        return { display, envelope, rootVersion, paintedAt: performance.now() };
      });
      const { manifest, sources } = rendered.envelope;
      const { work, projection, underwriting, ic } = manifest.versions;
      assert(work && projection && underwriting && ic && ic.evidence && ic.pinnedRun, JSON.stringify(manifest.unavailable));
      const [world, workEvent, run, committee, memo, document, linkedVersions, storedWork] = await Promise.all([
        db.admin.query(`SELECT snapshot_hash,snapshot->>'name' name FROM finnor_os.canonical_entity_versions
          WHERE tenant_id=$1 AND entity_type='pe_deal' AND entity_id=$2 AND entity_version=$3`,
          [auth.tenantId, root.entityId, rendered.rootVersion.entityVersion]),
        db.admin.query("SELECT max(seq) AS seq FROM finnor_os.work_events WHERE tenant_id=$1 AND work_id=$2", [auth.tenantId, work.id]),
        db.admin.query("SELECT investment_case_id,model_version_id,input_hash,result_hash,result FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=$2", [auth.tenantId, ic.pinnedRun.id]),
        db.admin.query(`SELECT snapshot,snapshot_hash FROM finnor_os.canonical_entity_versions
          WHERE tenant_id=$1 AND entity_type='pe_ic_case' AND entity_id=$2 AND entity_version=$3`,
          [auth.tenantId, ic.caseId, ic.caseRecordVersion]),
        db.admin.query("SELECT document_version_id,underwriting_run_id FROM finnor_os.pe_ic_memos WHERE tenant_id=$1 AND id=$2", [auth.tenantId, ic.memoId]),
        db.admin.query(`SELECT h.version_id,v.byte_sha256 FROM finnor_os.document_version_heads h
          JOIN finnor_os.document_versions v ON (v.tenant_id,v.id)=(h.tenant_id,h.version_id)
          WHERE h.tenant_id=$1 AND h.document_id=$2 AND h.kind='current' AND h.head_key='default'`,
          [auth.tenantId, original.documentId]),
        db.admin.query(`SELECT count(*)::int matched FROM finnor_os.canonical_entity_versions v
          JOIN jsonb_to_recordset($2::jsonb) r("entityType" text,"entityId" uuid,"entityVersion" integer,"snapshotHash" text)
            ON (v.entity_type,v.entity_id,v.entity_version,v.snapshot_hash)=(r."entityType",r."entityId",r."entityVersion",r."snapshotHash")
          WHERE tenant_id=$1`, [auth.tenantId, JSON.stringify(projection.records)]),
        db.admin.query("SELECT status,initial_instruction FROM finnor_os.works WHERE tenant_id=$1 AND id=$2", [auth.tenantId, work.id]),
      ]);
      const liveRun = run.rows[0], liveIc = committee.rows[0]?.snapshot;
      const recordedPin = ic.evidence.documents.find(doc => doc.documentId === original.documentId);
      assert.equal(world.rows[0]?.snapshot_hash, rendered.rootVersion.snapshotHash);
      assert.equal(workEvent.rows[0]?.seq, work.eventSequence);
      assert.equal(liveRun.investment_case_id, underwriting.investmentCaseId);
      assert.equal(liveRun.model_version_id, ic.pinnedRun.modelVersionId);
      assert.equal(liveRun.input_hash, ic.pinnedRun.inputHash);
      assert.equal(liveRun.result_hash, ic.pinnedRun.resultHash);
      assert.equal(linkedVersions.rows[0]?.matched, projection.records.length);
      assert.equal(storedWork.rows[0]?.status, sources.work.work.status);
      assert(rendered.display.work.includes(storedWork.rows[0]?.initial_instruction));
      const exact = Object.values(liveRun.result.outputs as Record<string, { value: unknown }>).map(({ value }) =>
        typeof value === "object" && value !== null ? Object.entries(value).map(([key, item]) => key + ": " + item).join(" · ").slice(0, 300) : String(value));
      assert.deepEqual([...new Set(rendered.display.exactUnderwritingValues)].sort(), [...new Set(exact)].sort());
      assert.equal(committee.rows[0]?.snapshot_hash, ic.caseRecordHash);
      assert.equal(liveIc.version, ic.caseVersion);
      assert.equal(liveIc.vote_set_version, ic.voteSetVersion);
      assert.equal(liveIc.current_memo_id, ic.memoId);
      assert.equal(liveIc.current_recommendation_id, ic.recommendationId);
      assert.equal(memo.rows[0]?.underwriting_run_id, ic.pinnedRun.id);
      assert.equal(sources.ic.votes.length, voteCount);
      assert.equal(recordedPin?.pinnedVersionId, original.version.id);
      assert.equal(recordedPin?.currentVersionId, document.rows[0]?.version_id);
      assert.equal(recordedPin?.currentContentHash, document.rows[0]?.byte_sha256);
      const eligible = liveIc.state === "VOTING" && voteCount === 0;
      assert.equal(rendered.display.officialVoteAvailable, eligible);
      assert.equal(rendered.display.historical, original.version.id !== headVersion);
      if (eligible) assert(rendered.display.committee.includes(ic.pinnedRun.id) && rendered.display.committee.includes(ic.memoId!));
      if (liveIc.final_decision_id) assert(/persisted decision/i.test(rendered.display.committee), rendered.display.committee);
      previous = rendered.display.signature;
      const evidenceEntry = { label, display: rendered.display, manifest, expected: {
        dealVersion: rendered.rootVersion.entityVersion, dealHash: world.rows[0].snapshot_hash, workEvent: workEvent.rows[0].seq,
        run: { id: ic.pinnedRun.id, resultHash: liveRun.result_hash, exact }, verifiedGraphRecordCount: linkedVersions.rows[0].matched, committee: liveIc, evidence: recordedPin, eligible, votes: voteCount,
      } };
      frames.push(evidenceEntry);
      return { ...rendered.envelope, paintedAt: rendered.paintedAt };
    };

    const first = await frame("signed initial review", 1);
    const initial = await stageCanvasCut(first.raw, selection);
    const unrelatedFanout = unrelated.filter(id => affectsCanvas(selection, initial, "deals/" + id + "/changes")).length;
    const selectedFanout = affectsCanvas(selection, initial, "documents/" + original.documentId + "/versions");

    const request = async (path: string, body?: unknown) => {
      const result = await fetch(frontend + "/api/centropy/" + path, { method: body ? "POST" : "GET",
        headers: { authorization: "Bearer " + identity.issue(fixture.email), "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: result.status, body: await result.json() as any };
    };
    // Run the previous four-call critical path at ordinary load against the same
    // signed proxy, fixture and fixed local connection pool. Case discovery still waits
    // for the graph. The two reads above that boundary are genuinely concurrent.
    const legacy: number[] = [];
    if (multiplier === 1) for (let round = 0; round < rounds; round++) {
      const start = performance.now();
      const [work, graph] = await Promise.all([request("works/" + fixture.workId), request("company-brain/projection", { root })]);
      const [underwriting, ic] = await Promise.all([request("investment-cases/" + fixture.investmentCaseId + "/underwriting"), request("private-equity/ic/cases/" + fixture.icCaseId)]);
      assert([work, graph, underwriting, ic].every(item => item.status === 200));
      legacy.push(performance.now() - start);
    }

    const refresh = page.getByRole("button", { name: "Refresh Canvas sources" });
    const freshness: number[] = [];
    const readyToAct: number[] = [];
    let selectedCommits = 0, unrelatedCommits = 0;
    for (let round = 0; round < rounds; round++) {
      const { version, committedAt } = await advance(root.entityId);
      selectedCommits++;
      const writes = (async () => {
        for (let i = 0; i < multiplier; i++) {
          await advance(unrelated[i % unrelated.length]!);
          unrelatedCommits++;
          if (i + 1 < multiplier) {
            await advance(root.entityId);
            selectedCommits++;
          }
        }
      })();
      const started = performance.now();
      await refresh.click();
      const { paintedAt } = await frame("interleaved source commits " + round, version);
      readyToAct.push(paintedAt - started);
      freshness.push(paintedAt - committedAt);
      await writes;
    }

    await page.getByLabel("Your choice").selectOption("APPROVE");
    await page.getByRole("button", { name: "Review official vote" }).click();
    const reviewed = await frameAfterLocalReview(page, envelopes);
    const second = await ingestArtifact(auth, { documentId: original.documentId, title: "Signed review.xlsx",
      bytes: workbook(130), origin: "manual_upload", expectedHead: original.version.id, parentVersionId: original.version.id });
    headVersion = second.version.id;
    const stale = await request("private-equity/ic/cases/" + fixture.icCaseId + "/votes", {
      recommendationId: reviewed.recommendationId, memoId: reviewed.memoId, underwritingRunId: reviewed.pinnedRun?.id,
      expectedVotingBasisVersion: reviewed.votingBasisVersion, expectedEvidenceRevision: reviewed.evidence?.revision,
      choice: "APPROVE", idempotencyKey: randomUUID(),
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    // Invert delivery of the four legacy reads. A mixed set of owner payloads
    // cannot authenticate against the previously accepted cut manifest.
    const delivered: string[] = [];
    const oldPaths = {
      work: "works/" + fixture.workId, projection: "company-brain/projection",
      underwriting: "investment-cases/" + fixture.investmentCaseId + "/underwriting", ic: "private-equity/ic/cases/" + fixture.icCaseId,
    } as const;
    const pending = Object.entries(oldPaths).map(async ([owner, path], index) => {
      const response = await request(path, owner === "projection" ? { root } : undefined);
      assert.equal(response.status, 200);
      return { owner, value: owner === "work" ? response.body.work : response.body, index };
    });
    const replies = await Promise.all(pending);
    const mixed = { ...first.raw, sources: { ...first.raw.sources } };
    for (const reply of replies.sort((a, b) => b.index - a.index)) {
      delivered.push(reply.owner);
      mixed.sources[reply.owner] = reply.value;
    }
    await assert.rejects(stageCanvasCut(mixed, selection), /could not be verified/);
    await refresh.click();
    await frame("new workbook during review", 1);
    assert.equal(await page.getByRole("button", { name: "Record my vote" }).count(), 0);
    await page.getByRole("button", { name: "Review official vote" }).click();
    await page.getByLabel("I reviewed the pinned basis").check();
    await page.getByRole("button", { name: "Record my vote" }).click();
    voteCount = 1;
    await frame("reviewer records exact pinned vote", 1);
    const persisted = await db.admin.query("SELECT choice,underwriting_run_id FROM finnor_os.pe_ic_votes WHERE tenant_id=$1 AND ic_case_id=$2", [auth.tenantId, fixture.icCaseId]);
    assert.deepEqual(persisted.rows, [{ choice: "APPROVE", underwriting_run_id: fixture.underwritingRunId }]);

    const members = await db.admin.query<{ employee_id: string }>("SELECT employee_id FROM finnor_os.pe_ic_committee_membership_versions WHERE tenant_id=$1 AND committee_config_version_id=$2 AND employee_id<>$3 ORDER BY employee_id", [auth.tenantId, reviewed.configId, auth.userId]);
    for (const [index, member] of members.rows.entries()) {
      await recordIcVote({ auth: { ...auth, userId: member.employee_id, employeeId: member.employee_id } }, {
        icCaseId: fixture.icCaseId, recommendationId: reviewed.recommendationId!, memoId: reviewed.memoId!,
        underwritingRunId: reviewed.pinnedRun!.id, expectedVotingBasisVersion: reviewed.votingBasisVersion!,
        choice: index ? "REJECT" : "APPROVE", idempotencyKey: randomUUID(),
      });
    }
    voteCount = 3;
    const current = (await db.admin.query("SELECT version,vote_set_version FROM finnor_os.pe_ic_cases WHERE tenant_id=$1 AND id=$2", [auth.tenantId, fixture.icCaseId])).rows[0];
    const closed = await closeIcVoting(actor, { icCaseId: fixture.icCaseId, expectedCaseVersion: current.version,
      expectedVoteSetVersion: current.vote_set_version, idempotencyKey: randomUUID() });
    const final = await finalizeIcDecision(actor, { icCaseId: fixture.icCaseId, decisionProposalId: String(closed.proposal.id),
      expectedCaseVersion: Number(closed.case.version), title: "Pinned committee decision", rationale: "Both matched profiles retained the originally reviewed basis.", idempotencyKey: randomUUID() });
    await refresh.click();
    const historical = await frame("historical approval retains its original version", 1);
    assert.equal(historical.manifest.versions.ic?.decisionId, final.decision.id);
    await page.getByText("Persisted Decision", { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(output, "historical-" + multiplier + "x.png") });
    return {
      multiplier, selectedCommits, unrelatedCommits, frames: frames.length, incompatible: 0, missingEligible: 0,
      reversedComponentDelivery: delivered, staleVoteHttp: stale.status,
      outcome: historical.sources.ic.decision.decision, votes: voteCount,
      p99Ms: { freshness: p99(freshness), readyToAct: p99(readyToAct), ordinaryLegacyReadPath: legacy.length ? p99(legacy) : null },
      samplesMs: { freshness, readyToAct, legacy },
      invalidation: { unrelatedEligibleSignals: unrelatedFanout, selectedDocumentSignal: selectedFanout },
      cutAttempts: traffic.slice(requestStart).filter(row => row.path?.endsWith("/company-brain/canvas-cut")).length,
      cutRetriesFromTransportFailure: traffic.slice(requestStart).filter(row => row.path?.endsWith("/company-brain/canvas-cut") && row.status! >= 500).length,
      ownerTrace: trace.slice(traceStart),
    };
  } finally {
    if (writer) await writer.end();
    if (!frames.length) {
      await page.screenshot({ path: resolve(output, "failure.png") }).catch(() => {});
      await writeFile(resolve(output, "last-frame-" + multiplier + "x.json"), JSON.stringify({
        dom: await drawState(page).catch(() => null), latest: [...envelopes.values()].at(-1)?.manifest,
        controls: [...envelopes.values()].at(-1)?.sources.ic?.controls,
      }, null, 2));
    }
    await writeFile(frameFile, JSON.stringify(frames) + "\n");
    await context.close();
    await closePool();
    await db.close();
  }
}

async function frameAfterLocalReview(page: Page, envelopes: Map<string, { manifest: CanvasCutManifest }>) {
  const painted = await drawState(page);
  const basis = painted && envelopes.get(painted.signature)?.manifest.versions.ic;
  assert(basis?.evidence?.revision);
  return basis;
}

try {
  await waitFor(async () => fetch(frontend + "/centropy/login").then(result => result.ok).catch(() => false), 120_000);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CANVAS_CHROMIUM,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
  try {
    for (const load of [1, 100]) {
      console.log("Running", load + "x", "with", rounds, "measured rounds");
      (evidence.buckets as unknown[]).push(await run(load, browser));
      await writeFile(resolve(output, "summary.json"), JSON.stringify(evidence, null, 2) + "\n");
    }
  } finally { await browser.close(); }
} catch (error) {
  (evidence.failures as unknown[]).push(error instanceof Error ? error.stack : String(error));
  throw error;
} finally {
  next.kill();
  await api.close();
  await identity.close();
  await writeFile(resolve(output, "summary.json"), JSON.stringify(evidence, null, 2) + "\n");
  await writeFile(resolve(output, "signed-traffic.json"), JSON.stringify(traffic, null, 2) + "\n");
}
