// From finnor-os: node --import=tsx scripts/v5/run-supplier-journey.mjs MODE NEW_OUTPUT_DIRECTORY
// Every invocation owns a new, bounded loopback database. No deployment, external account or provider credentials.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import {verifyHistory,verifyPortfolio} from "./independent/portfolio.mjs";
import {supplierPin} from "./independent/conditional.mjs";
import {census} from "./independent/census.mjs";
import {readDispatchLedger,verifyDispatch} from "./independent/dispatch.mjs";
import {verifyJoined,verifyCustody,verifyConflict,verifyFinanceRegistration,verifyCorrelated,verifyReversal} from "./verify-supplier-journey.mjs";

const [mode, outputArg, ...flags] = process.argv.slice(2);
const physicalWorker = flags.includes("--physical-worker");
const [browserFlag] = flags.filter(flag => flag !== "--physical-worker");
if (physicalWorker) {
  assert(["ordinary","conditional","withdrawn"].includes(mode), "Unsupported physical worker case");
  if (mode==="ordinary") assert.notEqual(process.env.FINNOR_V5_CONDITIONAL_SUPPLIER,"1","Use conditional for a signed supplier sender");
  assert.equal(flags.length, browserFlag ? 2 : 1, "Unexpected extra worker flags");
}
const conditional = ["conditional","withdrawn"].includes(mode) || process.env.FINNOR_V5_CONDITIONAL_SUPPLIER === "1";
const deliveredConditional = conditional && mode !== "withdrawn";
if (deliveredConditional) assert(browserFlag==="--mounted","Conditional cases require the original employee screen");
if (conditional) assert(["ordinary","adverse","adverse-100","conditional","withdrawn"].includes(mode), "Unknown conditional case");
if (mode==="withdrawn") assert(!browserFlag, "No accepted receipt after withdrawal");
const sourcing = mode === "sourcing-execute" || mode === "sourcing-crash-absent";
const correlatedBytes = await readFile(new URL("../../tests/integration/fixtures/standing-settlement/correlated-cases.json", import.meta.url));
const r2Bytes = await readFile(new URL("./independent/r2-expected.json", import.meta.url));
const roster = {...JSON.parse(correlatedBytes),...JSON.parse(r2Bytes)};
const correlated = Object.hasOwn(roster,mode) ? roster[mode] : undefined;
assert(!browserFlag || (browserFlag==="--mounted" && (mode==="ordinary" || mode.startsWith("successor") || conditional))
  || (browserFlag==="--mounted-remote" && mode.startsWith("successor")), "Mounted receipt needs a registered ordinary or successor mode");
assert((correlated || sourcing || ["control","ordinary","adverse","adverse-100","custody","successor","successor-100"].includes(mode)) && outputArg,
  "Use a registered supplier mode and a new evidence directory outside the repository");
const output=resolve(outputArg);
const root=execFileSync("git",["rev-parse","--show-toplevel"],{encoding:"utf8"}).trim();
const baseline="6d73961b32493ed0584f8d98058e7421b0d6c151";
const rev=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
assert(!output.startsWith(root+"/") && output !== root,"Keep receipts outside the checkout");
assert.match(process.version,/^v22\.22\.3$/,"Use the frozen Node version");
assert.equal(execFileSync("git",["status","--porcelain"],{encoding:"utf8"}),"","Use a clean committed candidate");
await mkdir(output,{recursive:false,mode:0o700});
// Build the same persistent entry the image installs before accepting any Work.
// Keep the provider interruption, recovery and employee read inside the original deadline.
let workerBuild;
if (physicalWorker) {
  execFileSync(process.execPath, ["scripts/release/build-bounded-worker.mjs", "--persistent"], {stdio:"inherit"});
  const directory = "apps/worker/dist/persistent-runtime";
  const hash = createHash("sha256");
  for (const name of (await readdir(directory)).sort()) hash.update(name).update(await readFile(join(directory, name)));
  workerBuild = {entry:"persistent-runtime/worker.js", sha256:hash.digest("hex")};
}
const profile=JSON.parse(await readFile(new URL("../../tests/integration/fixtures/standing-settlement/offered-cases.json", import.meta.url)));
const profileBytes=JSON.stringify({baseline,revision:rev,mode,original:profile,extraCommits:mode.endsWith("-100")?100:1,
  ...(physicalWorker ? {physicalWorker:true,workerBuild} : {}),
  ...(conditional ? {conditionalSupplier:true} : {}),
  ...(sourcing ? {distinctPath:"Disposable non-binding CRM indication, with separate signed approval and destination owner",fixtureDeadline:"Original native sourcing objective and latest-safe date"} : {}),
  ...(correlated ? {correlated,r2CasesSha256:createHash("sha256").update(r2Bytes).digest("hex"),correlatedCasesSha256:createHash("sha256").update(correlatedBytes).digest("hex")} : {}),
  ...(mode.startsWith("successor") ? {custodyContract:"Pre-enrolled finance principal is distinct from the original approving employee. After confirmed destination acceptance, hand off the same Work, suspend the original, retain historical custody, await canonical Work completion and signed gross posting under the unchanged original 28s cutoff."}:{}),
  joinedCutoff:{from:"original standing Work admission",offsetMillis:28000,
    appliesTo:["durable original Work completion","signed Work with matching receipt","committed signed S7 gross posting","employee read of both confirmed facts"],
    scope:"new prospective joined-fixture delivery gate; does not invent a historical production S7 SLA"},
  finalRead:"original Work + immutable XLSX + independent destination + signed S7 gross AP, no recognition/cash",node:process.version});
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
await writeFile(join(output,"run-input.json"),profileBytes+"\n",{flag:"wx"});
// Keep each caller's credential-bearing configuration outside the fixture process.
const env=Object.fromEntries(["PATH","HOME","TMPDIR","LD_LIBRARY_PATH","LANG","LC_ALL"].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
Object.assign(env,{NODE_ENV:"test",AUTH_DEV_BYPASS:"0",SECRETS_PROVIDER:"env",FINNOR_TEST_MANAGED_EXTENSIONS:"omit",
  LOG_LEVEL:"silent",VITE_CONFIG_NATIVE_IGNORE_WARNING:"true",FINNOR_DB_POOL_MAX:String(profile.dbPoolMax),FINNOR_PE_OBJECTIVE_EVIDENCE_DIR:output});
if (conditional) env.FINNOR_V5_CONDITIONAL_SUPPLIER = "1";
if (physicalWorker) env.FINNOR_SUPPLIER_PHYSICAL_WORKER = "1";
if(browserFlag) Object.assign(env,{FINNOR_V5_MOUNTED_RECEIPT:browserFlag==="--mounted-remote"?"remote":"1",...(process.env.FINNOR_TEST_CHROMIUM ? {FINNOR_TEST_CHROMIUM:process.env.FINNOR_TEST_CHROMIUM}:{})});
Object.assign(process.env,{NODE_ENV:"test",FINNOR_TEST_MANAGED_EXTENSIONS:"omit"});
const socket=createServer();socket.listen(0,"127.0.0.1");await once(socket,"listening");const port=socket.address().port;
await new Promise((ok,no)=>socket.close(e=>e?no(e):ok()));
const directory=await mkdtemp(join(tmpdir(),"finnor-v5-supplier-pg-"));
const db=new EmbeddedPostgres({databaseDir:directory,user:"finnor",password:"finnor",port,persistent:false,
  postgresFlags:["-c","unix_socket_directories=","-c","listen_addresses=127.0.0.1","-c","track_commit_timestamp=on",
    "-c","max_connections="+profile.postgresMaxConnections],onLog(){}});
async function command(args) {
  const child=spawn(process.execPath,args,{env,stdio:"inherit"});
  const timer=setTimeout(()=>child.kill("SIGTERM"),240_000);
  const kill=setTimeout(()=>child.kill("SIGKILL"),245_000);
  try {const [code,signal]=await once(child,"exit");assert.equal(signal,null);assert.equal(code,0,"Child returned "+code);}
  finally{clearTimeout(timer);clearTimeout(kill);}
}
let admin, questionOwner;
try{
  await db.initialise();await db.start();await db.createDatabase("finnor");
  const url=`postgres://finnor:finnor@127.0.0.1:${port}/finnor`;
  const {migrate}=await import("../../packages/db/migrate.ts");
  await migrate(url);
  admin=new pg.Client({connectionString:url});await admin.connect();
  await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker'");
  const server=(await admin.query("SHOW server_version")).rows[0].server_version;
  assert.equal(server,"18.4");
  Object.assign(env,{DATABASE_URL:url,ADMIN_DATABASE_URL:url});
  if(mode==="control") {
    await command(["scripts/standing-settlement/ledger.mjs","freeze",output,join(directory,"control-oracle.pem"),baseline,rev]);
    env.FINNOR_STANDING_SETTLEMENT_ARM="candidate";env.FINNOR_STANDING_SETTLEMENT_FROZEN=join(output,"frozen-workload.json");
  } else env.FINNOR_V5_SUPPLIER_JOURNEY="1";
  if (conditional) {
    const {listenForQuestion}=await import("../../tests/integration/fixtures/conditional-answer.ts");
    questionOwner = await listenForQuestion(admin);
    Object.assign(env,questionOwner.env);
  }
  env.NODE_OPTIONS="--import="+new URL("./independent/observe-destination.mjs",import.meta.url).href;
  const filter=mode==="control"?"delivers the rebate-standing-(healthy|acknowledgement-lost)"
    : sourcing ? `delivers the ${mode} ` : "delivers the rebate-v5-"+mode+" ";
  await command(["node_modules/vitest/vitest.mjs","run","tests/integration/pe-objective-world-scope.test.ts",
    "--maxWorkers=1","--no-file-parallelism","-t",filter]);
  if(!sourcing && mode!=="control") {
    const owners=await census(admin);
    if (conditional) {
      const {DatabaseSync}=await import("node:sqlite");
      const files=(await readdir(output,{withFileTypes:true})).filter(f=>f.isFile() && /^supplier-[a-f0-9-]{36}\.sqlite$/.test(f.name));
      assert.equal(files.length,1);
      const destination=new DatabaseSync(join(output,files[0].name),{readOnly:true});
      try {
        owners.decisions=destination.prepare("SELECT effect,revision,receipt FROM results ORDER BY effect").all();
        owners.withdrawals=destination.prepare("SELECT revision FROM withdrawn ORDER BY revision").all();
        owners.corrections=destination.prepare("SELECT effect,receipt FROM corrections ORDER BY effect").all();
      } finally {destination.close();}
    }
    await writeFile(join(output,"owners.json"),JSON.stringify(owners),{flag:"wx",mode:0o600});
  }
  const receipts=[];
  if (conditional) {
    const trust=questionOwner.trust();
    await writeFile(join(output,"answer-owner.json"),JSON.stringify(trust),{flag:"wx",mode:0o600});
  }
  for(const name of sourcing ? [] : mode==="control" ? ["standing-healthy.json","standing-acknowledgement-lost.json"] : [`v5-${mode}${mode==="custody"?"-settlement":""}.json`]){
    const bytes=await readFile(join(output,name)),record=JSON.parse(bytes);
    assert.equal(record.sourceCut.revision,rev);assert.equal(record.sourceCut.workingPatchSha256,sha(""));
    let pin;
    if (mode !== "control") {
      const s = record.settlement ?? record;
      const arrivals = (await readFile(join(output,"destination.ndjson"),"utf8")).trim().split("\n").map(line=>JSON.parse(line));
      const ledger = await readDispatchLedger(admin,s.tenantId);
      const census = JSON.stringify({revision:rev,mode,tenant:s.tenantId,ledger,arrivals});
      await writeFile(join(output,"dispatch.json"),census,{flag:"wx",mode:0o600});
      verifyDispatch(record,ledger,arrivals,correlated?.authorizedProviderEffects ?? 1);
      if (conditional) pin=supplierPin(JSON.parse(await readFile(join(output,"supplier-issuer.json"),"utf8")),ledger,questionOwner.trust());
      if (mode !== "custody") assert.equal(correlated ? record.caseId : record.mode, mode);
    }
    receipts.push({name,sha256:sha(bytes),workId:record.workId,...(mode==="control"?{}:{
      verified:correlated ? verifyCorrelated(record,correlated,pin) : mode==="custody" ? verifyCustody(record) : verifyJoined(record,pin),
    })});
  }
  if(mode!=="control" && mode!=="custody") {
    const names=(await readdir(output)).filter(n=>/^world-scope-[a-f0-9-]+[.]json$/.test(n));assert.equal(names.length,1);
    const bytes=await readFile(join(output,names[0]));
    const world=JSON.parse(bytes);
    if (sourcing) {
      const outcome = mode==="sourcing-execute" ? "sourcing-provider-independent-readback" : "sourcing-crash-not-found-stays-open";
      const matches = world.observations.filter(witness=>witness.step===outcome);
      assert.equal(matches.length,1);
      const value = matches[0].value, employee = value.employee;
      assert.equal(value.submitted,1);
      assert.equal(employee.work.id,value.workId);
      assert.equal(employee.effect.id,value.effectId);
      assert.equal(employee.effect.semanticHash,employee.command.authorized_effect_hash);
      assert(employee.signedApproval.some(witness=>witness.status===200 && witness.operation.endsWith("/confirm")));
      assert(employee.requests.some(witness=>witness.status===200 && witness.operation.endsWith(value.workId)));
      assert.equal(employee.effect.status,mode==="sourcing-execute"?"verified":"reconciliation_required");
      if(mode==="sourcing-execute") {
        assert.equal(value.receipt.indication,"non_binding_test_only");
        assert.equal(value.receipt.exclusivity,"evidence_hold");
        assert.equal(value.readbacks,1);
      }
      receipts.push({name:names[0],sha256:sha(bytes),workId:value.workId,distinctEffect:value.effectId,
        providerSubmissions:value.submitted, independentReadbacks:value.readbacks, employeeEffectStatus:employee.effect.status});
    } else {
      const d=JSON.parse(await readFile(join(output,`v5-${mode}.json`)));
      if (correlated?.expected !== "hold") {
        assert(d.finalReadbackEvidence && d.financePrincipalId && d.posting.financeSourceIssuer,"Require current signed finance witnesses on this run");
      }
      let corrected;
      if(deliveredConditional) {
        const journal=JSON.parse(await readFile(join(output,"later-reversal.json"),"utf8"));
        const ui=JSON.parse(await readFile(join(output,"mounted-supplier-receipt.json"),"utf8"));
        verifyReversal(d,journal);
        corrected={employeeHistoryMs:verifyHistory(d,world,ui,journal),histories:verifyPortfolio(d)};
      }
      receipts.push({name:names[0],sha256:sha(bytes),
        ...(corrected ? {corrected} : {}),
        ...(correlated?.expected === "hold" ? {} : {registeredFinance:verifyFinanceRegistration(d,world)}),
        ...(deliveredConditional || mode==="ordinary" ? {verifiedConflict:verifyConflict(d,world)} : {})});
    }
  }
  if(browserFlag){
    const name="mounted-supplier-receipt.json",bytes=await readFile(join(output,name)),ui=JSON.parse(bytes);
    assert.equal(ui.revision,rev);assert.equal(ui.status,"PASS");assert.equal(ui.workId,receipts[0].workId);
    assert.equal(ui.downloads,1);assert.equal(ui.checks.length,browserFlag==="--mounted-remote"?6:5);
    if(browserFlag==="--mounted-remote") assert(ui.remoteRevocation.sessionStillPresent && [401,403,404].includes(ui.remoteRevocation.status));
    receipts.push({name,sha256:sha(bytes),workId:ui.workId,qualification:"SIGNED_DESK_MOUNT"});
  }
  await writeFile(join(output,"verdict.json"),JSON.stringify({status:"PASS",mode,revision:rev,postgres:server,
    runInputSha256:sha(profileBytes+"\n"),receipts,qualification:"LOCAL_DISPOSABLE_ONLY_NOT_A_RATIO"},null,2)+"\n",{flag:"wx"});
} catch(error) {
  await writeFile(join(output,"verdict.json"),JSON.stringify({status:"FAIL",mode,revision:rev,error:String(error)},null,2)+"\n",{flag:"wx"});
  throw error;
} finally {questionOwner?.close();await admin?.end();await db.stop();}
