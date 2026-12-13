import { execFileSync as revisionGit } from "node:child_process";
// L9. Two isolated signed HTTP installations. No live acceptance is issued.
import assert from "node:assert/strict";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { browserHttpFixture } from "../v2/browser-http-fixture.mjs";
import { createNativeOwnerDatabase } from "../s7/native-owner-database.mjs";
import {
  fiscalPeriod,
  siteDigest,
  type Site,
} from "../../packages/capability-evolution/src/site-qualification";

const packId = "deal_to_verified_closing_readiness";
const start = performance.now();
const db = await createNativeOwnerDatabase();
const { admin } = db;
const scopes = ["pe:deals:read", "pe:closing:read"];
const receipts = [];
try {
  for (const offset of [0, 1]) {
    const tenant = randomUUID(),
      reviewer = randomUUID(),
      requester = randomUUID(),
      dealId = randomUUID();
    const eligible = performance.now();
    const connector = offset ? "fixture-statement" : "fixture-ledger";
    const permission = offset ? "participant" : "owner";
    await admin.query(
      "INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Synthetic installation')",
      [tenant, randomUUID()],
    );
    await admin.query(
      `INSERT INTO finnor_os.users(id,tenant_id,email,role,status)
      VALUES($1,$2,$3,'owner','active'),($4,$2,$5,$6,'active')`,
      [reviewer, tenant, reviewer + "@site.invalid", requester, requester + "@site.invalid", permission],
    );
    const http = await browserHttpFixture(admin, tenant, reviewer, requester);
    try {
      const read = async (who: "actor" | "other" = "actor") => {
        const response = await http.readResponse("outcome-packs", { dealId }, who);
        assert.equal(response.status, 200);
        const data = await response.json();
        const current = data.packs.find(
          (p: { installation: { packId: string } }) => p.installation.packId === packId,
        );
        assert(current && !current.installation.readyForActivation);
        return current.installation;
      };
      const first = await read();
      assert.equal(first.sourceChecks[0].status, "missing");
      const site: Site = {
        tenant,
        connector,
        account: randomUUID(),
        template: first.templateFingerprint,
        reader: 2,
        fiscalStartMonth: offset ? 4 : 1,
        grantRevision: 1,
        currency: offset ? "INR" : "USD",
        purpose: "closing",
        finality: offset ? "settled-statement" : "terminal-read",
      };
      const period = fiscalPeriod(site, "2026-03-31");
      assert.deepEqual(period, offset ? { year: 2025, period: 12 } : { year: 2026, period: 3 });
      const provision = async (client = admin) =>
        client.query(
          `INSERT INTO finnor_os.tenant_integrations
        (tenant_id,capability,binding,mode,config,sync_scopes,outcome_packs,health,sync_status,freshness_state,reconciliation_status,source_lag_ms)
        VALUES($1,'private_equity_source',$2,'sandbox',$3::jsonb,$4,$5,'ok','synced','fresh','healthy',10)
        ON CONFLICT(tenant_id,capability) DO NOTHING`,
          [tenant, site.connector, JSON.stringify(site), scopes, [packId]],
        );
      // Disconnect the independent provisioning session before commit.
      // The database must discard it without an explicit rollback request.
      const session = new pg.Client({
        host: "127.0.0.1",
        port: db.port,
        database: "finnor",
        user: "finnor",
        password: "finnor",
      });
      await session.connect();
      try {
        await session.query("BEGIN");
        assert.equal((await provision(session)).rowCount, 1);
        assert.equal((await read()).stage, first.stage);
      } finally {
        await session.end();
      }
      assert.equal((await read()).stage, first.stage);
      assert.equal((await provision()).rowCount, 1);
      assert.equal((await provision()).rowCount, 0);
      const active = await read();
      assert.equal(active.sourceChecks[0].status, "ready");
      assert.equal(active.stage, "preview_ready");
      assert.equal((await read("other")).permissionCheck.canReview, !offset);
      const provisionMs = performance.now() - eligible;
      const followUp = performance.now();
      await admin.query("UPDATE finnor_os.tenant_integrations SET sync_scopes=$2 WHERE tenant_id=$1", [
        tenant,
        scopes.slice(0, 1),
      ]);
      assert((await read()).sourceChecks[0].reasonCodes.includes("CONNECTION_SCOPE_MISSING"));
      const changed = { ...site, connector: connector + "-v2", grantRevision: 2 };
      const change = await admin.query(
        `UPDATE finnor_os.tenant_integrations SET binding=$2,config=$3::jsonb,
        freshness_state='stale',sync_scopes=$4 WHERE tenant_id=$1 AND binding=$5 RETURNING config`,
        [tenant, changed.connector, JSON.stringify(changed), scopes, connector],
      );
      assert.equal(siteDigest(change.rows[0].config), siteDigest(changed));
      assert.notEqual(siteDigest(site), siteDigest(changed));
      assert((await read()).sourceChecks[0].reasonCodes.includes("SOURCE_STALE"));
      await admin.query(
        "UPDATE finnor_os.tenant_integrations SET freshness_state='fresh' WHERE tenant_id=$1 AND binding=$2",
        [tenant, changed.connector],
      );
      assert.equal((await read()).stage, "preview_ready");
      const result = await http.request("outcome-packs/installations/review", {
        packId,
        runId: randomUUID(),
        outcome: "accepted",
        note: "No qualifying run exists",
        expectedTemplateFingerprint: first.templateFingerprint,
      });
      assert([403, 404].includes(result.status), JSON.stringify(result.body));
      await admin.query(
        "INSERT INTO finnor_os.tenant_outcome_pack_settings(tenant_id,pack_id,enabled) VALUES($1,$2,false)",
        [tenant, packId],
      );
      assert.equal((await read()).stage, "preflight_blocked");
      await admin.query("DELETE FROM finnor_os.tenant_integrations WHERE tenant_id=$1", [tenant]);
      assert.equal((await read()).sourceChecks[0].status, "missing");
      receipts.push({
        connector,
        period,
        permission,
        finality: site.finality,
        interrupted: 1,
        provisionMs,
        followUpMs: performance.now() - followUp,
        elapsedMs: performance.now() - eligible,
        requests: http.observed.apiRequests.length,
        refused: result.status,
        liveAccepted: 0,
        supportHours: null,
      });
    } finally {
      await http.close();
    }
  }
  console.log(
    JSON.stringify({
      revision: revisionGit("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      sites: receipts,
      elapsedMs: performance.now() - start,
      qualification: "DISPOSABLE_ONLY",
    }),
  );
} finally {
  await db.stop();
}
