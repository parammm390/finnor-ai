#!/usr/bin/env node
// L9. Run from an independently reviewed checkout on an isolated verifier.
// Only Git object identities and private JSON are read from the target.
// No target JS, hooks, signing keys, external commands from evidence or network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  verifyJoined,
  verifyCorrelated,
  verifyConflict,
  verifyFinanceRegistration,
  verifyReversal,
} from "../verify-supplier-journey.mjs";
import { verifyHistory, verifyPortfolio } from "./portfolio.mjs";
import { supplierPin } from "./conditional.mjs";
import { verifyDispatch } from "./dispatch.mjs";
import { verifyCommercial } from "./commercial-oracle.mjs";
import { verifyMount, verifyOwners } from "./owner-audit.mjs";
import { verifySupport } from "./supporting.mjs";
import { adjudicate, unscored, digest } from "./adjudicate.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const originalHash = "9673457ef778b5c0b0f3331f0d7879fcda8f107795e1b4923f72f87449e237d6";
const extraHash = "bc1073e9cfe8c5021b6c00a1219775ca9f7002ea92bf0a53e426494e57064698";
const fixture = (name) =>
  readFileSync(
    new URL("../../../tests/integration/fixtures/standing-settlement/" + name + ".json", import.meta.url),
  );
const original = fixture("offered-cases"),
  extra = fixture("correlated-cases");
assert.equal(sha(original), originalHash);
assert.equal(sha(extra), extraHash);
const r2 = readFileSync(new URL("./r2-expected.json", import.meta.url));
assert.equal(sha(r2), "189f2d3bf575a14577eaf3798559f76a0481e36dbc2ad8a88fb49160c413330a");
const adverse = { ...JSON.parse(extra), ...JSON.parse(r2) };
export const required = ["ordinary", "adverse", "adverse-100", "successor", "successor-100"];

function bytes(root, file) {
  const path = resolve(root, file);
  const stat = lstatSync(path);
  assert(
    path.startsWith(root + sep) &&
      realpathSync(path) === path &&
      stat.isFile() &&
      stat.size <= 64 * 1024 ** 2,
  );
  return readFileSync(path);
}

const json = (root, file) => JSON.parse(bytes(root, file));

export function identityOf(repo, commit, tree) {
  assert(/^[a-f0-9]{40}$/.test(commit) && /^[a-f0-9]{40}$/.test(tree));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "--no-replace-objects",
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-C",
        repo,
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 30000,
        maxBuffer: 16 * 1024 ** 2,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    ).trim();
  assert.equal(git("rev-parse", "HEAD"), commit, "Wrong commit");
  assert.equal(git("rev-parse", "HEAD^{tree}"), tree, "Wrong tree");
  // Avoid git status and clean filters specified by the inspected checkout.
  assert.equal(git("ls-files", "--others", "--exclude-standard"), "", "Untracked sources");
  assert.equal(
    git("diff-index", "--cached", "--no-ext-diff", "--no-textconv", "--name-only", commit, "--"),
    "",
    "Staged delta",
  );
  for (const entry of git("ls-tree", "-rz", commit).split("\0").filter(Boolean)) {
    const [, mode, id, file] = /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/.exec(entry);
    const path = resolve(repo, file),
      stat = lstatSync(path);
    assert(stat.isFile() && path.startsWith(repo + sep) && realpathSync(path) === path);
    assert.equal(Boolean(stat.mode & 64), mode === "100755");
    const h = createHash("sha1")
      .update("blob " + stat.size + "\0")
      .update(readFileSync(path))
      .digest("hex");
    assert.equal(h, id, "Dirty source");
  }
  return { commit, tree };
}

export function verifyCase(directory, mode, commit, integrated = false, conditional = ["conditional", "withdrawn"].includes(mode)) {
  const deliveredConditional = conditional && mode !== "withdrawn";
  const root = realpathSync(directory);
  assert.equal(resolve(directory), root);
  const read = (file) => json(root, file);
  const profile = read("run-input.json");
  assert.equal(profile.mode, mode);
  assert.equal(profile.conditionalSupplier ?? false, conditional);
  assert.equal(profile.baseline, "6d73961b32493ed0584f8d98058e7421b0d6c151");
  assert.equal(profile.revision, commit);
  assert.equal(profile.node, "v22.22.3");
  assert.equal(profile.joinedCutoff.offsetMillis, 28000);
  assert.deepEqual(profile.original, JSON.parse(original));
  assert.equal(profile.extraCommits, mode.endsWith("-100") ? 100 : 1);
  const files = readdirSync(root).filter((f) => /^world-scope-[0-9a-f-]+\.json$/.test(f));
  assert.equal(files.length, 1);
  const world = read(files[0]),
    d = read("v5-" + mode + ".json"),
    s = read("v5-" + mode + "-settlement.json");
  assert.equal(s.offeredCaseSha, originalHash);
  assert.equal(s.sourceCut.revision, commit);
  assert.equal(s.sourceCut.workingPatchSha256, sha(""));
  assert.deepEqual(s.sourceCut.untrackedSources, []);
  assert.deepEqual(world.sourceCut, s.sourceCut);
  assert.equal(world.inputs.tenantId, s.tenantId);
  assert.deepEqual(d.settlement, s);
  assert.equal(d.workId, s.workId);
  assert.equal(d.tenantId, s.tenantId);
  const special = Object.hasOwn(adverse, mode) ? adverse[mode] : null;
  if (special) {
    assert.equal(profile.correlatedCasesSha256, extraHash);
    assert.equal(profile.r2CasesSha256, sha(r2));
    assert.deepEqual(profile.correlated, special);
  } else {
    assert(required.includes(mode) && d.mode === mode && !d.caseId);
  }
  const observation = read("dispatch.json");
  assert.equal(observation.mode, mode);
  assert.equal(observation.revision, commit);
  assert.equal(observation.tenant, s.tenantId);
  assert.deepEqual(
    observation.arrivals,
    bytes(root, "destination.ndjson")
      .toString("utf8")
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s)),
  );
  verifyDispatch(d, observation.ledger, observation.arrivals, special?.authorizedProviderEffects ?? 1);
  const pin = conditional ? supplierPin(read("supplier-issuer.json"), observation.ledger, read("answer-owner.json")) : undefined;
  const result = special ? verifyCorrelated(d, special, pin) : verifyJoined(d, pin);
  if (special?.expected !== "hold") verifyFinanceRegistration(d, world);
  const correction = mode === "adverse" || deliveredConditional ? read("later-reversal.json") : undefined;
  if (correction) verifyReversal(d, correction);
  const financeOwner = read("finance-owner.json");
  const protectedReads = read("protected.json");
  assert.equal(financeOwner.tenant, s.tenantId);
  assert.equal(financeOwner.work, s.workId);
  assert.equal(financeOwner.key, protectedReads.key);
  assert(Date.parse(financeOwner.at) <= Date.parse(s.signedRead.commitment.approvedAt));
  const ownerAudit = verifyOwners(
    mode,
    d,
    world,
    read("owners.json"),
    observation,
    { ...protectedReads, financeOwner },
    correction,
  );
  let mount, fieldStatus;
  if (deliveredConditional || mode === "ordinary") verifyConflict(d, world);
  if (mode === "ordinary") {
    const field = read("field-native-verification.json");
    fieldStatus = "OPEN";
    if (integrated || field.status !== "OPEN") {
      assert.equal(field.sourceRevision, commit, "Field owner not connected");
      assert.equal(field.workId, s.workId);
      assert.equal(field.tenantId, s.tenantId);
      assert.equal(field.effectId, s.effectId);
      assert.equal(field.effectHash, s.effectHash);
      assert.deepEqual(field.reservationRef, d.capacity.reservationRef);
      assert.deepEqual(field.checks, {
        original: true,
        substitutedEffectDigest: false,
        substitutedReservationDigest: false,
        laterShadowStart: false,
        differentPrincipal: false,
      });
      fieldStatus = "CHECKED";
    } else {
      assert.equal(field.workId, s.workId);
      assert.equal(field.reason, "FIELD_OWNER_MISSING");
    }
  }
  if (mode.startsWith("successor") || mode.startsWith("post-acceptance-kill")) {
    const checks = s.faults.filter((e) => e.fault === "reader_downgraded_while_exposed");
    assert.equal(checks.length, 1);
    const change = checks[0].detail;
    assert.equal(change.work, s.workId);
    assert.equal(change.effect, s.effectId);
    assert.equal(change.admission, "FENCED");
    const snapshot = read("inflight-" + d.mode + ".json");
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.generation, 2);
    assert.equal(snapshot.site.reader, 2);
    assert.equal(snapshot.site.finality, "terminal-read");
    assert.equal(snapshot.site.tenant, s.tenantId);
    assert.equal(snapshot.duties.length, change.retained);
    assert.equal(new Set(snapshot.duties.map((r) => r.invocation)).size, change.retained);
    const duty = snapshot.duties.find((r) => r.invocation === s.providerAttempts[0].invocation_id);
    assert.equal(duty.work, s.workId);
    assert.equal(duty.effect, s.effectId);
    assert.equal(duty.operation, d.receipt.operationId);
    assert.equal(duty.reservation, d.capacity.reservationRef.id);
    assert.equal(duty.state, "UNKNOWN_OUTCOME");
    assert.equal(duty.material, change.material);
    assert.equal(Date.parse(duty.deadline), Date.parse(s.originalDeadlineAt));
  }
  let employeeHistoryMs;
  if (deliveredConditional || mode === "ordinary" || mode === "successor") {
    const ui = read("mounted-supplier-receipt.json");
    mount = verifyMount(d, ui, integrated && mode === "successor");
    assert.equal(ui.workId, s.workId);
    assert.equal(ui.effectId, s.effectId);
    assert.equal(ui.revision, commit);
    assert.equal(ui.status, "PASS");
    assert.equal(ui.receiptDigest, d.receipt.receiptDigest);
    assert.equal(ui.sourceVersionId, d.source.versionId);
    assert.equal(ui.sourceSha256, d.source.sha256);
    assert.equal(ui.downloads, 1);
    assert.deepEqual(ui.errors, []);
    if (conditional) {
      assert.equal(verifyPortfolio(d).length,24);
      employeeHistoryMs = verifyHistory(d,world,ui,read("later-reversal.json"));
    }
    verifyDownload(ui, d, integrated && mode === "successor");
    if (integrated && mode === "successor") {
      assert.equal(ui.remoteRevocation.sessionStillPresent, true);
      assert(
        [401, 403, 404].includes(ui.remoteRevocation.status) &&
          [401, 403, 404].includes(ui.remoteRevocation.artifactRefusalStatus),
      );
    }
  }
  // Production of a verdict is necessary but never sufficient.
  const verdict = read("verdict.json");
  assert.equal(verdict.status, "PASS");
  assert.equal(verdict.revision, commit);
  assert.equal(verdict.mode, mode);
  assert.equal(verdict.postgres, "18.4");
  assert.equal(verdict.runInputSha256, sha(bytes(root, "run-input.json")));
  const expectedFiles = ["v5-" + mode + ".json", files[0]];
  if (deliveredConditional || mode === "ordinary" || mode === "successor") expectedFiles.push("mounted-supplier-receipt.json");
  assert.deepEqual(
    verdict.receipts.map((r) => r.name),
    expectedFiles,
  );
  for (const r of verdict.receipts) assert.equal(r.sha256, sha(bytes(root, r.name)));
  const fileHashes = readdirSync(root)
    .sort()
    .filter((f) => /\.(json|ndjson)$/.test(f))
    .map((f) => [f, sha(bytes(root, f))]);
  return {
    evidence: digest(fileHashes),
    ownerAudit,
    mount,
    fieldStatus,
    work: s.workId,
    effect: s.effectId,
    mode,
    ...(conditional ? {employeeHistoryMs} : {}),
    elapsedMs: result.joinedDeliveryElapsedMs ?? null,
    writes: observation.ledger.length,
    expected: special?.expected ?? "settle",
  };
}

export function verifyDownload(ui, d, remote) {
  const doc = "/api/centropy/documents/" + d.source.documentId;
  const work = "/api/centropy/works/" + d.workId;
  const transfer = doc + "?versionId=" + d.source.versionId;
  const confirmation = transfer + "&view=version-access";
  const ok = path => ({ path, status: 200, corrupted: false });
  const expected = [ok(transfer), ok(confirmation), ok(confirmation),
    { ...ok(transfer), corrupted: true }, ok(transfer)];
  if (remote) {
    const event = ui.remoteRevocation;
    assert.equal(event.employeeId, d.settlement.currentOwnerId);
    assert.equal(event.sessionStillPresent, true);
    const deny = status => [401, 403, 404].includes(status);
    assert(deny(event.status) && deny(event.artifactRefusalStatus));
    expected.push(ok(transfer), { ...ok(confirmation), status: event.artifactRefusalStatus });
    assert.equal(ui.calls.filter(c => c.path.split("?")[0] === work).at(-1)?.status, event.status);
    assert(Date.parse(event.committedAt) <= Date.parse(event.artifactRefusalAt)
      && Date.parse(event.artifactRefusalAt) <= Date.parse(event.observedAt));
  }
  assert.deepEqual(ui.calls.filter(c => c.path.startsWith(doc)), expected);
  assert.equal(ui.calls.filter(c => c.corrupted).length, 1);
  assert.equal(ui.downloads, 1);
}

export function verifyBook(root, commit, integrated) {
  const work = new Set(),
    effects = new Set(),
    results = [];
  for (const mode of [...required, ...(integrated ? Object.keys(adverse) : [])]) {
    try {
      const { work: id, effect, ...summary } = verifyCase(join(root, mode), mode, commit, integrated);
      assert(!work.has(id) && !effects.has(effect));
      work.add(id);
      effects.add(effect);
      results.push({ ...summary, status: "PASS" });
    } catch (e) {
      const location = e.stack?.match(/([\w-]+\.mjs:\d+):\d+/)?.[1];
      results.push({ mode, status: e.code === "ENOENT" ? "OPEN" : "FAILED", at: location });
    }
  }
  return results;
}

function main([repo, commit, tree, out, profile, trustFile, ...extra]) {
  assert(["local", "integrated"].includes(profile) && !extra.length);
  const target = realpathSync(repo),
    evidence = realpathSync(out);
  assert(target !== evidence && !evidence.startsWith(target + sep));
  const identity = identityOf(target, commit, tree);
  const integrated = profile === "integrated";
  const cases = verifyBook(evidence, commit, integrated);
  const supportFiles = [];
  const support = {};
  const inspect = (key, fn) => {
    try {
      fn();
      support[key] = "PASS";
    } catch (e) {
      support[key] = e.code === "ENOENT" ? "OPEN" : "FAILED";
    }
  };
  const read = (f) => {
    const b = bytes(evidence, f);
    supportFiles.push([f, sha(b)]);
    return b;
  };
  const calls = [
    ...cases.map((r) => r.mode + ".log"),
    "sites.json",
    "canvas.json",
    "history.json",
    "upgrade.log",
    ...(integrated ? ["authority.log", "watch.json"] : []),
    "regressions.log",
  ];
  inspect("attempts", () => {
    const attempts = read("attempts").toString("utf8").trim().split("\n");
    const costs = read("costs.ndjson")
      .toString("utf8")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    assert.deepEqual(
      costs.map((c) => c.name),
      calls,
    );
    assert.deepEqual(
      attempts,
      costs.map((c) => c.name + " " + c.exit),
    );
    for (const r of costs) {
      assert.deepEqual(r.hashes, [sha(read(r.name)), sha(read(r.name + ".stderr"))]);
      assert(
        r.elapsedMs > 0 && r.cpuSeconds > 0 && r.maxrssKiB > 0 && r.inputBlocks >= 0 && r.outputBlocks >= 0,
      );
    }
    // Retain all attempts even when one sub-check fails.
    support.commands = costs.every((c) => c.exit === 0) ? "PASS" : "FAILED";
  });
  verifySupport((f) => JSON.parse(read(f)), commit, integrated, inspect);
  if (integrated) support.nativeField = cases[0]?.fieldStatus === "CHECKED" ? "PASS" : "OPEN";
  if (integrated) support.conditionalPressure =
    cases.find(r => r.mode === "conditional")?.ownerAudit?.compoundWindow ? "PASS" : "OPEN";
  let commercial;
  if (integrated)
    inspect("commercialControls", () => {
      commercial = verifyCommercial(JSON.parse(read("commercial.json")), identity);
    });
  const ready = Object.values(support).every((x) => x === "PASS") && cases.every((c) => c.status === "PASS");
  const evidenceDigest = ready ? digest([identity, profile, cases, supportFiles]) : null;
  let comparison = unscored("LIVE_X_MISSING");
  if (trustFile && ready && integrated) {
    const path = realpathSync(trustFile);
    assert(!path.startsWith(target + sep) && !path.startsWith(evidence + sep));
    const trust = JSON.parse(readFileSync(path));
    assert.equal(trust.evidenceDigest, evidenceDigest);
    const bundle = json(evidence, "signed-study.json");
    const registry = JSON.parse(readFileSync(new URL("../challengers/registry.json", import.meta.url)));
    comparison = adjudicate(identity, trust, bundle, registry);
  }
  identityOf(target, commit, tree);
  console.log(
    JSON.stringify(
      {
        identity,
        profile,
        cases,
        support,
        evidenceDigest,
        comparison,
        engineeringOnly: true,
        commercial,
        commercialAndCompound: "INDEPENDENT_REVIEW_REQUIRED",
        release: "HOLD",
      },
      (_, v) => (v === Infinity ? "CENSORED" : v),
      2,
    ),
  );
  if (!ready || (integrated && comparison.status !== "MET")) process.exitCode = 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch {
    console.error("HOLD: check identity, evidence and independent authority");
    process.exitCode = 1;
  }
}
