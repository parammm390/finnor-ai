import { execFileSync as revisionGit } from "node:child_process";
// L9. Two isolated signed HTTP installations. No live acceptance is issued.
import assert from "node:assert/strict";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { browserHttpFixture } from "../v2/browser-http-fixture.mjs";
import { createNativeOwnerDatabase } from "../s7/native-owner-database.mjs";
import {
  readClosingSource,
  fiscalPeriod,
  siteDigest,
  type Site,
} from "../../packages/capability-evolution/src/site-qualification";

const packId = "deal_to_verified_closing_readiness";
const start = performance.now();
if (process.argv.length === 2) {
  const sites = ["0", "1"].map((id) =>
    JSON.parse(
      revisionGit(process.execPath, ["--import=tsx", process.argv[1]!, id], {
        encoding: "utf8",
        timeout: 150000,
      }),
    ),
  );
  console.log(
    JSON.stringify({
      revision: revisionGit("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      sites,
      elapsedMs: performance.now() - start,
      qualification: "DISPOSABLE_ONLY",
    }),
  );
} else {
  assert(["0", "1"].includes(process.argv[2]!));
  const db = await createNativeOwnerDatabase();
  const { admin } = db;
  const scopes = ["pe:deals:read", "pe:closing:read"];
  const systemId = (await admin.query("SELECT system_identifier::text AS id FROM pg_control_system()"))
    .rows[0].id;
  try {
    const offset = Number(process.argv[2]);
    {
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
        assert.equal(process.env.AUTH_DEV_BYPASS, "0");
        const observations: unknown[] = [];
        const deniedRead = async (who: "actor" | "other") => {
          const response = await http.readResponse("outcome-packs", { dealId }, who);
          const body = await response.json();
          const cache = response.headers.get("cache-control");
          assert.equal(response.status, 404);
          assert.deepEqual(body, { error: "Not found" });
          assert.equal(cache, "private, no-store");
          observations.push([who, response.status, body, cache]);
        };
        const read = async (who: "actor" | "other" = "actor") => {
          const response = await http.readResponse("outcome-packs", { dealId }, who);
          assert.equal(response.status, 200);
          const data = await response.json();
          const current = data.packs.find(
            (p: { installation: { packId: string } }) => p.installation.packId === packId,
          );
          assert(current && !current.installation.readyForActivation);
          const t = current.installation;
          observations.push([
            who,
            t.stage,
            t.sourceChecks[0].status,
            t.permissionCheck.canReview,
            t.sourceChecks[0].reasonCodes,
          ]);
          return t;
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
        const provision = async (client = admin, binding = site) =>
          client.query(
            `INSERT INTO finnor_os.tenant_integrations
        (tenant_id,capability,binding,mode,config,sync_scopes,outcome_packs,health,sync_status,freshness_state,reconciliation_status,source_lag_ms)
        VALUES($1,'private_equity_source',$2,'sandbox',$3::jsonb,$4,$5,'ok','synced','fresh','healthy',10)
        ON CONFLICT(tenant_id,capability) DO NOTHING`,
            [tenant, binding.connector, JSON.stringify(binding), scopes, [packId]],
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
        if (offset) await deniedRead("other");
        else assert.equal((await read("other")).permissionCheck.canReview, true);
        const source = {
          tenant,
          account: site.account,
          grantRevision: 1,
          purpose: "closing",
          currency: site.currency,
          ...(offset
            ? {
                statementId: "s-2",
                valueDate: "2026-03-31",
                credit: "32.00",
                cleared: true,
                reversible: false,
              }
            : { ledgerId: "l-1", day: "2026-03-31", minor: "3200", terminal: true }),
        };
        const observe = async (row: unknown) => {
          const {
            rows: [binding],
          } = await admin.query(
            "SELECT config,sync_scopes,freshness_state FROM finnor_os.tenant_integrations WHERE tenant_id=$1",
            [tenant],
          );
          return binding?.freshness_state === "fresh"
            ? readClosingSource(binding.config, binding.sync_scopes, row)
            : null;
        };
        const mapped = await observe(source);
        assert.deepEqual(mapped, { reference: offset ? "s-2" : "l-1", minor: "3200", period });
        const controls: unknown[] = [];
        const control = async (enabled: boolean, who: "actor" | "other", denied = false) => {
          const response = await http.request("outcome-packs/control", {
            packId, enabled, reason: "Disposable closing installation rehearsal",
          }, who);
          assert.equal(response.status, denied ? 403 : 200);
          const { rows } = await admin.query(
            "SELECT enabled,revision,updated_by FROM finnor_os.tenant_outcome_pack_settings WHERE tenant_id=$1 AND pack_id=$2",
            [tenant, packId],
          );
          assert.equal(rows.length, 1);
          const state = rows[0];
          assert.equal(state.enabled, denied ? !enabled : enabled);
          assert.equal(state.updated_by, !denied && who === "other" ? requester : reviewer);
          controls.push({ who, status: response.status, ...state, requested: enabled });
        };
        // Record the signed operator action, not a fabricated live run.
        await control(true, "actor");
        const firstActionMs = performance.now() - eligible;
        const held = [
          await observe({ ...source, ...(offset ? { reversible: true } : { terminal: false }) }),
          await observe({ ...source, account: randomUUID() }),
        ];
        const provisionMs = performance.now() - eligible;
        const followUp = performance.now();
        await admin.query("UPDATE finnor_os.tenant_integrations SET sync_scopes=$2 WHERE tenant_id=$1", [
          tenant,
          scopes.slice(0, 1),
        ]);
        assert((await read()).sourceChecks[0].reasonCodes.includes("CONNECTION_SCOPE_MISSING"));
        held.push(await observe(source));
        const changed = { ...site, connector: connector + "-v2", grantRevision: 2 };
        const change = await admin.query(
          `UPDATE finnor_os.tenant_integrations SET binding=$2,config=$3::jsonb,
        freshness_state='stale',sync_scopes=$4 WHERE tenant_id=$1 AND binding=$5 RETURNING config`,
          [tenant, changed.connector, JSON.stringify(changed), scopes, connector],
        );
        assert.equal(siteDigest(change.rows[0].config), siteDigest(changed));
        assert.notEqual(siteDigest(site), siteDigest(changed));
        assert((await read()).sourceChecks[0].reasonCodes.includes("SOURCE_STALE"));
        held.push(await observe({ ...source, grantRevision: 2 }));
        await admin.query(
          "UPDATE finnor_os.tenant_integrations SET freshness_state='fresh' WHERE tenant_id=$1 AND binding=$2",
          [tenant, changed.connector],
        );
        assert.equal((await read()).stage, "preview_ready");
        held.push(await observe(source));
        assert.deepEqual(held, [null, null, null, null, null]);
        assert.deepEqual(await observe({ ...source, grantRevision: 2 }), mapped);
        const result = await http.request("outcome-packs/installations/review", {
          packId,
          runId: randomUUID(),
          outcome: "accepted",
          note: "No qualifying run exists",
          expectedTemplateFingerprint: first.templateFingerprint,
        });
        assert([403, 404].includes(result.status), JSON.stringify(result.body));
        await control(false, "other", !!offset);
        if (offset) await control(false, "actor");
        assert.equal((await read()).stage, "preflight_blocked");
        await admin.query("DELETE FROM finnor_os.tenant_integrations WHERE tenant_id=$1", [tenant]);
        assert.equal((await read()).sourceChecks[0].status, "missing");
        assert.equal(await observe(source), null);
        const restored = { ...site, grantRevision: changed.grantRevision + 1 };
        assert.equal((await provision(admin, restored)).rowCount, 1);
        const recovery = [
          await observe(source),
          await observe({ ...source, grantRevision: changed.grantRevision }),
          await observe({ ...source, grantRevision: restored.grantRevision }),
        ];
        assert.deepEqual(recovery, [null, null, mapped]);
        if (offset) {
          // Keep both signed sessions open across a change of operator.
          const changeRole = async (id: string, from: string, to: string) => {
            const result = await admin.query(
              "UPDATE finnor_os.users SET role=$4 WHERE tenant_id=$1 AND id=$2 AND role=$3 AND status='active'",
              [tenant, id, from, to],
            );
            assert.equal(result.rowCount, 1);
          };
          await changeRole(reviewer, "owner", "participant");
          await control(true, "actor", true);
          await control(true, "other", true);
          await deniedRead("actor");
          await deniedRead("other");
          await changeRole(requester, "participant", "owner");
          await control(true, "actor", true);
          assert.equal((await read("other")).stage, "preflight_blocked");
          await control(true, "other");
        } else {
          await control(true, "actor");
        }
        assert.equal((await read(offset ? "other" : "actor")).stage, "preview_ready");
        console.log(
          JSON.stringify({
            systemId,
            site,
            observations,
            reviewer, requester, controls, firstActionMs,
            restored, recovery,
            source,
            mapped,
            held,
            setupMs: eligible - start,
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
          }),
        );
      } finally {
        await http.close();
      }
    }
  } finally {
    await db.stop();
  }
}
