import { strict as assert } from "node:assert";
import test from "node:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { classify, readOutcome, registered } from "./finite-outcome.mjs";

const w1Dir = "finnor-os/scripts/postz-w1/";
const commonInputs = ["package-lock.json", "finnor-os/package-lock.json", "finnor-os/scripts/p2/run-e2e.mts",
  w1Dir + "requirements-native.txt"];
const fixtureInputs = mode => Object.fromEntries([...commonInputs, w1Dir + (mode === "native" ? "native-run.py" : "owning-suite-run.py")]
  .map((path, i) => [path, String(i + 1).repeat(64)]));

function control(mode = "abc") {
  const native = mode === "native", limit = native ? 300 : 1200;
  const sourceSha = "a".repeat(40), sourceTree = "b".repeat(40);
  const witnessIds = {abc:[], "internal-read-standing":["W003","W012","W013","W004"],
    "internal-pressure":["W006","W015"], "internal-revocation":["W007"],
    "internal-sequential":["W011"], "internal-drift":["W014"]};
  const shutdown=() => ({ complete:true, postgres:{status:"PASS",clusterStopped:true,directoryRemoved:true,remainingProcesses:[],openPids:[]} });
  return { sourceSha, sourceTree, mode, expectedInputSources: fixtureInputs(mode), runId: "31", runAttempt: "1",
    steps: { preflight:"success", owner:"success", preservation:"success" },
    outer: { schema:"finnor.w1.linux-owning-episode.v1", mode, sourceCommit:sourceSha, sourceTree, inputSources:fixtureInputs(mode), status:"PASS",
      limits: {originalBodySeconds:limit, cleanupSeconds:60, initialDiskBytes:4 * 2**30, initialMemoryBytes:4 * 2**30,
        continuousDiskBytes:3 * 2**30, additionalDiskBytes:4 * 2**30}, childExitCode:0 },
    inner: native ? { schema:"finnor.w1.native-bootstrap-runner.v1", status:"PASS_LOCAL_NATIVE_BOOTSTRAP",
      childExitCode:0, limitSeconds:limit, campaignExecuted:true, nativeStoryPresent:true, mountedRequired:false,
      exitCode:0, terminalChildExitCode:0, shutdown:shutdown(), owningArtifactsPass:true, independentOracleStatus:"PASS" } :
      { schema:"finnor.w1.owning-suite-bootstrap.v1", status:mode === "abc" ? "PASS_LOCAL_OWNING_SOURCE_SUITE" :
        "PASS_LOCAL_INTERNAL_OWNING_GROUP", mode, childExitCode:0, limitSeconds:limit, ownedChildStopped:true,
      owningIds:[...registered[mode]], cases:witnessIds[mode].map(id=>({id,status:"PASS",
        reportSha256:"b".repeat(64),independentOracleSha256:"e".repeat(64)})) },
    observed: {status:"PASS_LOCAL", shutdown:shutdown(),
      cases: registered[mode].map(id => ({ id, status:"PASS",failureCodes:[] }))} };
}

for (const mode of Object.keys(registered)) test("retains the entire scoped owner "+mode, () => {
  assert.equal(classify(control(mode)).status, "PASS");
});

for (const [reason, edit] of Object.entries({
  "outer receipt fails after valid inner receipt": c => { c.outer.status="FAIL"; c.outer.cleanupRequiredAfterDriver=1; },
  "wrong source SHA": c => { c.outer.sourceCommit="c".repeat(40); },
  "wrong tree": c => { c.outer.sourceTree = "d".repeat(40); },
  "cross-mode receipt": c => { c.inner.mode="internal-pressure"; },
  "missing observed population": c => { delete c.observed; },
  "wrong registration order": c => { c.observed.cases.reverse(); },
  "duplicate replaces required id": c => { c.observed.cases[2]=c.observed.cases[1]; },
  "failed driver with leftover success": c => { c.steps.owner="failure"; },
  "skipped fixed jail": c => { c.steps.preflight="skipped"; },
  "dirty tree": c => { c.steps.preservation="failure"; },
  "relaxed body bound": c => { c.outer.limits.originalBodySeconds++; },
  "unfinished cluster cleanup": c => { c.observed.shutdown.postgres.directoryRemoved=false; },
  "missing run identity": c => { delete c.runId; },
  "only a partial PostgreSQL census": c => { delete c.observed.shutdown.postgres.remainingProcesses; },
  "signed-off cleanup has running processes": c => { c.observed.shutdown.postgres.remainingProcesses=[{pid:42,kind:"postgres"}]; },
  "signed-off cleanup has open files": c => { c.observed.shutdown.postgres.openPids=[42]; },
  "case both passed and records an error": c => { c.observed.cases[0].failureCodes=["ORIGINAL_ORACLE_FAILURE"]; },
  "incomplete positive case": c => { delete c.observed.cases[0].failureCodes; },
  "contradictory inner failure": c => { c.inner.failureCodes=["ORIGINAL_DRIVER_FAILED"]; },
  "contradictory outer failure": c => { c.outer.failureCodes=["ORIGINAL_DRIVER_FAILED"]; },
})) test("rejects "+reason, () => { const c=control(); edit(c); assert.equal(classify(c).status,"FAIL"); });

for (const [reason, edit] of Object.entries({
  "campaign was not run": c => { c.inner.campaignExecuted=false; },
  "original story absent": c => { c.inner.nativeStoryPresent=false; },
  "native runner has nonzero exit": c => { c.inner.exitCode=1; },
  "owner shutdown census disagrees with outer observation": c => { c.inner.shutdown.postgres.openPids=[42]; },
})) test("rejects inconsistent native receipt: "+reason, () => { const c=control("native"); edit(c); assert.equal(classify(c).status,"FAIL"); });

// Independent of the summary's public W1-internal-pressure row: these are the
// actual child owner's W006 and W015 witnesses, which share report files.
for (const [why, mode, change] of [
  ["missing pressure witnesses","internal-pressure", c=>{c.inner.cases=[];}],
  ["missing missed-population oracle","internal-pressure", c=>{c.inner.cases.pop();}],
  ["duplicate cannot replace W015","internal-pressure", c=>{c.inner.cases[1]=c.inner.cases[0];}],
  ["failed pressure observation","internal-pressure", c=>{c.inner.cases[1].status="FAIL";}],
  ["missing independent observation hash","internal-pressure", c=>{delete c.inner.cases[0].independentOracleSha256;}],
  ["malformed retained report hash","internal-pressure", c=>{c.inner.cases[0].reportSha256="invalid";}],
  ["owner lost original case C","abc", c=>{c.inner.owningIds.pop();}],
  ["other-mode witnesses inside ABC","abc", c=>{c.inner.cases=control("internal-pressure").inner.cases;}],
]) test("refuses conflicting retained owner evidence: "+why, () => {
  const c=control(mode); change(c);
  const outcome=classify(c);
  assert.equal(outcome.status,"FAIL");
  assert(outcome.failureCodes.includes("OWNER_CASE_WITNESSES_MISMATCH"));
});

test("ABC timeout after A and B records C as unknown, not unstarted", () => {
  const c=control();c.inner.status="FAIL";c.inner.failureType="TimeoutExpired";
  c.outer.status="FAIL";c.observed.status="INCOMPLETE";c.observed.shutdown.complete=false;c.observed.cases.pop();
  const s=classify(c);assert.equal(s.status,"FAIL");assert.equal(s.failureType,"TimeoutExpired");
  assert.deepEqual(s.failingCases,[{id:registered.abc[2],status:"UNKNOWN",failureCodes:["NO_TERMINAL_CASE_OBSERVATION"]}]);
});
test("malformed and absent evidence never prints private contents or becomes success", () => {
  const d=mkdtempSync(join(tmpdir(),"w1-finite-control-")); const c=control();
  try {
    assert.equal(readOutcome(d,c).status,"FAIL");
    assert.equal(readOutcome(d,{...c,steps:{...c.steps,owner:"skipped"}}).status,"NOT_RUN");
    writeFileSync(join(d,"receipt.json"),"PRIVATE-RAW-INPUT[");
    const result=readOutcome(d,c);assert.equal(result.status,"FAIL");assert(result.failureCodes.includes("MALFORMED_OWNER_RECEIPT"));
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE-RAW-INPUT/);assert.match(result.receiptSha256["receipt.json"],/^[0-9a-f]{64}$/);
  } finally { rmSync(d,{ recursive:true,force:true }); }
});

test("every tracked Vercel config and release root refuses the exact proof branch only", async () => {
  const { execFileSync } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { resolve } = await import("node:path");
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const files = execFileSync("git",["ls-files","-z","--","vercel.json",":(glob)**/vercel.json"],{cwd:root}).toString().split("\0").filter(Boolean);
  const contract = JSON.parse(readFileSync(resolve(root,"infra/deployment/production.contract.json")));
  const roots = Object.values(contract.topology).filter(x=>x.provider === "vercel").map(x=>x.releaseWorkingDirectory+"/vercel.json");
  for (const file of new Set([...files,...roots])) {
    const policy=JSON.parse(readFileSync(resolve(root,file))).git?.deploymentEnabled;
    assert.equal(policy?.["qualification/v5-w1-proof"], false, file+": missing explicit proof-branch deny");
    // A matching true rule overrides false in Vercel. Conservatively flag any
    // enabled wildcard for inspection; do not claim it cannot affect the gate.
    for (const [rule,value] of Object.entries(policy)) if (value===true) {
      assert.doesNotMatch(rule,/[*?[\]{}!()+@]/,file+": unreviewed enabled pattern");
    }
  }
});

// Exercise the actual CI command and on-disk terminal verdict against a real Git
// object database. Candidate receipts are fixture inputs, never a hosted run.
test("CLI binds the episode's five original inputs to its committed tree", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "w1-committed-input-")), repo = join(tmp, "source"), out = join(tmp, "receipts");
  const driver = w1Dir + "finite-outcome.mjs";
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const inputPaths = [...commonInputs, w1Dir + "native-run.py", w1Dir + "owning-suite-run.py"];
  const git = (...args) => execFileSync("git", ["-c", "user.name=W1 test", "-c", "user.email=w1@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { encoding: "utf8" }).trim();
  try {
    mkdirSync(repo); mkdirSync(out); git("init", "--quiet");
    const inputBytes = Object.fromEntries(inputPaths.map(path => [path, Buffer.from("fixture bytes: " + path + "\n")]));
    for (const [path, bytes] of Object.entries(inputBytes)) {
      mkdirSync(dirname(join(repo, path)), { recursive:true }); writeFileSync(join(repo, path), bytes);
    }
    copyFileSync(new URL("./finite-outcome.mjs", import.meta.url), join(repo, driver));
    git("add", "--", "."); git("commit", "--quiet", "-m", "Fixture cut A");
    const sha = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}");
    const hashes = mode => Object.fromEntries(Object.keys(fixtureInputs(mode)).map(path => [path, hash(inputBytes[path])]));
    const run = (mode, values, cut = sha, cutTree = tree) => {
      const fixture = control(mode), native = mode === "native";
      Object.assign(fixture.outer, { inputSources:values, sourceCommit:cut, sourceTree:cutTree });
      for (const [path, value] of [["receipt.json",fixture.outer],["owning-observations.json",fixture.observed],
        [native ? "w1-runner-receipt.json" : "owning-suite-runner-receipt.json",fixture.inner]]) {
        writeFileSync(join(out, path), JSON.stringify(value));
      }
      const result = spawnSync(process.execPath, [join(repo, driver)], { cwd:repo, encoding:"utf8",
        env:{...process.env,GITHUB_WORKSPACE:repo,GITHUB_SHA:cut,W1_TREE:cutTree,GITHUB_RUN_ID:"31",GITHUB_RUN_ATTEMPT:"1",
          W1_MODE:mode,W1_RECEIPT_ROOT:out,W1_PREFLIGHT:"success",W1_OWNER:"success",W1_PRESERVED:"success"} });
      assert.ifError(result.error); assert.equal(result.signal, null);
      const terminal = JSON.parse(readFileSync(join(out, "terminal-summary.json"), "utf8"));
      assert.deepEqual(terminal, JSON.parse(result.stdout));
      return {status:terminal.status, exit:result.status, codes:terminal.failureCodes};
    };
    const pass = result => assert.deepEqual(result, {status:"PASS",exit:0,codes:[]});
    const denied = (result, code) => { assert.equal(result.status,"FAIL"); assert.equal(result.exit,1); assert(result.codes.includes(code),result.codes); };
    for (const mode of ["native", "abc", "internal-pressure"]) {
      await t.test(mode + " accepts its own complete unordered input map", () => pass(run(mode,Object.fromEntries(Object.entries(hashes(mode)).reverse()))));
    }
    for (const [path] of Object.entries(hashes("abc"))) {
      await t.test("detects a mismatched SHA-256 for "+path, () => {
        denied(run("abc",{...hashes("abc"),[path]:"0".repeat(64)}), "OWNER_INPUT_SOURCES_MISMATCH");
      });
    }
    for (const [label, change] of [
      ["missing map", () => undefined],
      ["missing input", data => { delete data[commonInputs[0]];return data; }],
      ["extra input", data => ({...data, unexpected:"1".repeat(64)})],
      ["other mode's real driver", () => hashes("native")],
    ]) await t.test(label, () => denied(run("abc",change(hashes("abc"))), "OWNER_INPUT_SOURCES_MISMATCH"));
    await t.test("newer checkout cannot bless stale bytes or a tree belonging to another cut", () => {
      const changed = Buffer.from("fixture bytes: changed dependency lock\n"), name = commonInputs[0];
      writeFileSync(join(repo,name), changed); git("add","--",name); git("commit","--quiet","-m","Fixture cut B");
      const nextSha = git("rev-parse","HEAD"), nextTree = git("rev-parse","HEAD^{tree}");
      denied(run("abc",hashes("abc"),nextSha,nextTree),"OWNER_INPUT_SOURCES_MISMATCH");
      denied(run("abc",hashes("abc"),nextSha,tree),"COMMITTED_INPUT_SOURCES_UNAVAILABLE");
      pass(run("abc",{...hashes("abc"),[name]:hash(changed)},nextSha,nextTree));
      // A loose filesystem read sees this third value. The bound commit does not.
      writeFileSync(join(repo,name),Buffer.from("uncommitted local bytes\n"));
      pass(run("abc",{...hashes("abc"),[name]:hash(changed)},nextSha,nextTree));
    });
  } finally { rmSync(tmp,{recursive:true,force:true}); }
});
