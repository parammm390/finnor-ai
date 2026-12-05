import assert from "node:assert/strict";
import { access, mkdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { CANONICAL_COMPUTE_TELEMETRY_SQL, MAINTAINED_COMPUTE_TELEMETRY_SQL } from "../../packages/db/compute-telemetry.ts";
import { actualClaimSql, createOwnerFixture, sha256 } from "./fixture.mts";
import { withLocalPostgres, measuredDatabase } from "./local-postgres.mts";
import { auditLedger } from "./audit-ledger.mts";
import { FROZEN_PROTOCOL, durableJson, seed, runRevision, claimTail,
  type ActualControlCostMeasure, type Publication, type Transition } from "./paired-pressure-cost.mts";

type JsonObject = Record<string,any>;
type CandidateOptions = {output:string;baselineLedger:string;baselineSha256:string;label:string;
  controlModule?:string;liveModule?:string;smoke?:boolean};

async function readArtifact(path:string) {
  if(path.endsWith(".gz")) return gunzipSync(await readFile(path)).toString("utf8");
  try { return await readFile(path,"utf8"); }
  catch(error) {
    if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
    return gunzipSync(await readFile(path+".gz")).toString("utf8");
  }
}

async function requireAbsent(path:string) {
  try { await access(path); }
  catch(error) { if((error as NodeJS.ErrnoException).code==="ENOENT") return;throw error; }
  throw new Error(`Refusing to overwrite an existing candidate receipt: ${path}`);
}

function frozenFunction(source:string,name:string,next:string) {
  const start=source.indexOf(`function ${name}(`);
  assert.ok(start>=0,`Missing frozen offered-work function: ${name}`);
  const end=new RegExp(`\\n(?:export )?(?:async )?function ${next}\\(`).exec(source.slice(start));
  assert.ok(end,`Missing frozen offered-work boundary: ${next}`);
  return source.slice(start,start+end.index).trim();
}

/** Reuses the immutable, independently audited canonical measurement. Only the
 * candidate is measured again; every candidate publication still receives a
 * fresh canonical query in a second physical PostgreSQL cluster. */
export async function pairedCandidateCost(options:CandidateOptions) {
  const output=resolve(options.output),baselinePath=resolve(options.baselineLedger.replace(/\.gz$/,""));
  assert.ok(baselinePath.endsWith("-ledger.json"));
  const baselinePrefix=baselinePath.slice(0,-"-ledger.json".length);
  assert.notEqual(output,baselinePrefix,"A successor must never overwrite the original evidence");
  assert.match(options.baselineSha256,/^[a-f0-9]{64}$/);
  const baselineBytes=await readArtifact(baselinePath);
  assert.equal(sha256(baselineBytes),options.baselineSha256,"The immutable baseline ledger changed");
  const baselineReport=JSON.parse(baselineBytes) as JsonObject;
  assert.equal(baselineReport.smoke,false);assert.equal(baselineReport.diagnosticMillion,false);
  assert.deepEqual(baselineReport.protocol,FROZEN_PROTOCOL,"The offered original protocol changed");
  const baselineAudit=await auditLedger(baselinePath);
  assert.equal(baselineAudit.integrityPassed,true);
  assert.equal(baselineReport.source.canonicalQuerySha256,sha256(CANONICAL_COMPUTE_TELEMETRY_SQL));
  const archivedRunner=gunzipSync(await readFile(new URL(
    "../../verification/compute-telemetry/bootstrap-profile-evidence/original-runner.mts.gz",import.meta.url))).toString("utf8");
  assert.equal(sha256(archivedRunner),"9f50a443b91ece581718d2043876522e7da30f8ffb6db0223292f9e41203c730");
  const currentRunner=await readFile(new URL("./paired-pressure-cost.mts",import.meta.url),"utf8");
  const unchangedOfferedFunctionSha256:Record<string,string>={};
  for(const [name,next] of [["publication","seed"],["seed","beats"],["beats","claim"],["claim","transitions"],
    ["transitions","vacuumAll"],["vacuumAll","controlWriteCosts"],["claimTail","runRevision"]]) {
    const original=frozenFunction(archivedRunner,name!,next!);
    assert.equal(frozenFunction(currentRunner,name!,next!),original,`The offered ${name} program changed`);
    unchangedOfferedFunctionSha256[name!]=sha256(original);
  }
  const archivedFixture=gunzipSync(await readFile(new URL(
    "../../verification/compute-telemetry/bootstrap-profile-evidence/fixture.mts.gz",import.meta.url))).toString("utf8");
  assert.equal(sha256(archivedFixture),"08b85b424184124ba3a7927799bcf5d019e6cacb004dea55d87bc947aedce026");
  assert.equal(await readFile(new URL("./fixture.mts",import.meta.url),"utf8"),archivedFixture,
    "The original focused source-owner fixture changed");
  const claimOwner=await actualClaimSql();
  assert.equal(claimOwner.querySha256,baselineReport.source.claimQuerySha256,"The native claim program changed");
  const controlModulePath=resolve(options.controlModule??fileURLToPath(new URL("./actual-control-costs.mts",import.meta.url)));
  const liveModulePath=resolve(options.liveModule??fileURLToPath(new URL("./qualify-current-time.mts",import.meta.url)));
  const sources=new Map<string,string>();
  const projectRoot=fileURLToPath(new URL("../../",import.meta.url));
  for(const path of [
    fileURLToPath(import.meta.url),fileURLToPath(new URL("./paired-pressure-cost.mts",import.meta.url)),
    fileURLToPath(new URL("./local-postgres.mts",import.meta.url)),fileURLToPath(new URL("./fixture.mts",import.meta.url)),
    fileURLToPath(new URL("./audit-ledger.mts",import.meta.url)),
    fileURLToPath(new URL("./control-owner-adapter.mts",import.meta.url)),
    fileURLToPath(new URL("../../packages/db/migrations/0207_compute_telemetry_aggregate.sql",import.meta.url)),
    fileURLToPath(new URL("../../packages/db/migrations/0138_scope3_compute_plane.sql",import.meta.url)),
    fileURLToPath(new URL("../../packages/db/migrations/0090_phase5_production_connection_reliability.sql",import.meta.url)),
    fileURLToPath(new URL("../../packages/db/compute-telemetry.ts",import.meta.url)),
    fileURLToPath(new URL("../../packages/db/compute-contract.ts",import.meta.url)),
    fileURLToPath(new URL("../../packages/db/compute-control.ts",import.meta.url)),controlModulePath,liveModulePath,
    fileURLToPath(new URL("../../apps/worker/src/queue.ts",import.meta.url)),
    fileURLToPath(new URL("../../apps/worker/src/telemetry.ts",import.meta.url)),
    fileURLToPath(new URL("../../../infra/aws/finnor-production.yaml",import.meta.url)),
  ]) sources.set(path,sha256(await readFile(path,"utf8")));
  async function assertSourcesUnchanged() {
    for(const [path,digest] of sources) assert.equal(sha256(await readFile(path,"utf8")),digest,
      `A candidate source changed during measurement: ${relative(projectRoot,path)}`);
  }
  const sourceSha256=Object.fromEntries([...sources].map(([path,digest])=>[relative(projectRoot,path),digest]));
  const controlModule=await import(pathToFileURL(controlModulePath).href);
  assert.equal(typeof controlModule.measureActualControlCosts,"function");
  const measureControl=controlModule.measureActualControlCosts as ActualControlCostMeasure;
  const smoke=options.smoke===true;
  const wallBudgetMs=smoke?180_000:45*60_000,deadlineMs=performance.now()+wallBudgetMs;
  const checkBudget=()=>assert.ok(performance.now()<deadlineMs,
    "Candidate wall budget exceeded; no shortened publication schedule is accepted as a complete score");
  const protocol={...FROZEN_PROTOCOL,version:4,candidateLabel:options.label,
    ...(smoke?{population:[10_000],publicationTicks:12,claimTailSamples:16}:{}),
    revisionReason:"Candidate-only replay against the immutable complete V3 canonical measurement. The full offered publication, source, heartbeat, repair and native-claim programs remain unchanged; the candidate uses actual exported control helpers. Every new publication is checked against a separate physical canonical oracle and the saved exact baseline pressure. Per-source-backend CPU is supplementary and never retroactively attributed to the original baseline.",
    baselineMeasurement:"Immutable previously completed V3 canonical cost and native-tail receipts; not newly measured or relabeled as a contemporaneous crossover.",
    controlCostProgram:"Actual exported acquire, fenced publication and renew helpers routed through one explicit queryable adapter. Each class uses its own original reader backend before the frozen takeover tick and its own successor backend afterward, so both generations pay for cold named control plans. Historical snapshot payloads receive an explicitly cost-only fresh lease/proof envelope; they are not live emissions.",
    sourcePhaseAccounting:"Additional per-PID deltas from the same phase CPU censuses identify the candidate source backend. The old common-source phase allocation and strict no-credit bound remain comparable and unchanged.",
    wallBudgetMs,wallBudgetChecks:"Every historical tick and phase boundary. An already-running fixed native/live phase finishes before the next check; this is not a process-kill deadline. Budget exhaustion rejects the overall score and retains prior exact checkpoints.",
    smokeQualification:smoke?"Harness smoke only; no full-schedule speedup or native p99 claim is computed.":null};
  const baselineReference={ledgerPath:relative(dirname(output),baselinePath),ledgerSha256:options.baselineSha256,
    protocolSha256:sha256(JSON.stringify(baselineReport.protocol)),readOnlyHistoricalComparison:true};
  await mkdir(dirname(output),{recursive:true});
  await requireAbsent(output+"-protocol.json");await requireAbsent(output+"-ledger.json");
  await requireAbsent(output+"-binding.json");
  await durableJson(output+"-protocol.json",protocol);
  await durableJson(output+"-binding.json",{
    schema:"finnor.compute-telemetry.candidate-binding.v1",candidateLabel:options.label,
    protocolSha256:sha256(JSON.stringify(protocol)),baselineReference,sourceSha256,unchangedOfferedFunctionSha256,
    archivedRunnerSha256:sha256(archivedRunner),archivedFixtureSha256:sha256(archivedFixture),
    canonicalQuerySha256:sha256(CANONICAL_COMPUTE_TELEMETRY_SQL),
    maintainedQuerySha256:sha256(MAINTAINED_COMPUTE_TELEMETRY_SQL),nativeClaimQuerySha256:claimOwner.querySha256,
    coldNamedControlPlans:{classes:4,backendGenerations:2,takeoverTick:Math.floor(protocol.publicationTicks*3/4),
      originalAndSuccessorReaderBackendsCharged:true},
    offeredPerPopulation:{publications:protocol.publicationTicks*4,leaseAcquisitions:4,
      durableControlWrites:protocol.publicationTicks*4,leaseRenewals:protocol.publicationTicks*8,
      nativeClaimSamples:protocol.claimTailSamples},
  });
  await durableJson(output+"-baseline-integrity.json",baselineAudit);
  const report=await withLocalPostgres(async db=>withLocalPostgres(async oracleDb=>{
    assert.equal(db.version,baselineReport.postgres);assert.equal(oracleDb.version,baselineReport.oraclePostgres);
    // The original driver was allowed CPUs0-8. Preserve that envelope for the
    // unchanged native-tail guard instead of silently improving driver affinity.
    assert.deepEqual(db.settings,baselineReport.settings,"Subject database/driver resource envelope changed");
    assert.deepEqual(oracleDb.settings,baselineReport.oracleSettings,"Oracle resource envelope changed");
    const admin=await db.client(),oracleAdmin=await oracleDb.client(),populations:JsonObject[]=[];
    try {
      for(const population of protocol.population) {
        checkBudget();
        const baseline=baselineReport.populations.find((entry:JsonObject)=>entry.population===population);
        assert.ok(baseline,"The immutable baseline lacks this population");
        const sourceTracePath=`${baselinePrefix}-${population}-source-trace.json`;
        const traceBytes=await readArtifact(sourceTracePath),savedTrace=JSON.parse(traceBytes) as {base:string;trace:Transition[]};
        assert.equal(sha256(JSON.stringify(savedTrace.trace)),baseline.sourceTransitionTraceSha256);
        const pressureBytes=await readArtifact(`${baselinePrefix}-${population}-pressure.json`);
        const savedPressure=JSON.parse(pressureBytes) as {publications:Publication[]};
        assert.equal(sha256(JSON.stringify(savedPressure.publications)),baseline.baseline.pressureSha256);
        const trace=savedTrace.trace.slice(0,protocol.publicationTicks),expected=savedPressure.publications.slice(0,protocol.publicationTicks*4);
        const database=`telemetry_candidate_${population}`,oracleDatabase=`telemetry_oracle_${population}`;
        await Promise.all([admin.query(`CREATE DATABASE ${database}`),oracleAdmin.query(`CREATE DATABASE ${oracleDatabase}`)]);
        const loader=await db.client(database),oracleLoader=await oracleDb.client(oracleDatabase);
        const [setup,oracleSetup]=await Promise.all([createOwnerFixture(loader,false),createOwnerFixture(oracleLoader,false)]);
        assert.deepEqual(setup,baseline.sourceSetup.baseline.schema);
        assert.deepEqual(oracleSetup,baseline.sourceSetup.baseline.oracleSchema);
        console.log(JSON.stringify({phase:"candidate-loading-source",population,physicalClusters:2,label:options.label}));
        const [seedCost,oracleSeedCost]=await Promise.all([
          measuredDatabase(db,()=>seed(loader,population,savedTrace.base)),
          measuredDatabase(oracleDb,()=>seed(oracleLoader,population,savedTrace.base)),
        ]);
        const currentTrace=(await loader.query<Transition>(`SELECT id,tenant_key,run_at::text FROM jobs
          WHERE workload_class='INTERACTIVE' AND type='process_instruction' AND protocol_version=1
            AND required_compute_epoch<=3 AND status='queued' AND tenant_key<>'__missing_tenant__'
            AND run_at<=$1::timestamptz+$2::int*interval '60 seconds'
          ORDER BY run_at,id LIMIT $2`,[savedTrace.base,protocol.publicationTicks])).rows;
        assert.deepEqual(currentTrace,trace,"The candidate fixture does not reproduce the exact frozen source trace");
        await durableJson(output+`-${population}-source-trace.json`,{base:savedTrace.base,trace,
          immutableFullTraceSha256:sha256(traceBytes)});
        await Promise.all([loader.end(),oracleLoader.end()]);
        console.log(JSON.stringify({phase:"candidate-source-ready",population,seedCpuMs:seedCost.cpuMs,
          oracleSeedCpuMs:oracleSeedCost.cpuMs,baselinePressureSha256:baseline.baseline.pressureSha256}));
        await assertSourcesUnchanged();
        checkBudget();
        const measured=await runRevision(db,oracleDb,database,oracleDatabase,true,population,
          protocol.publicationTicks,savedTrace.base,trace,output,expected,
          {controlCosts:measureControl,sourceBackendAccounting:true,deadlineMs});
        await assertSourcesUnchanged();
        checkBudget();
        const tail=await claimTail(db,database,true,claimOwner.sql,protocol.claimTailSamples);
        await durableJson(output+`-${population}-maintained-native-tail.json`,tail);
        console.log(JSON.stringify({phase:"native-tail-checkpoint",population,revision:"maintained",
          path:output+`-${population}-maintained-native-tail.json`,claimP99Ms:tail.claimP99Ms,claimMaxMs:tail.claimMaxMs,
          repairOverlapObserved:tail.repairOverlapObserved}));
        let liveQualification:JsonObject|null=null;
        checkBudget();
        if(population===1_000_000||smoke) {
          // Deliberately import AFTER actual-owner cost replay. The smoke proves
          // cached owner imports still route through the live pool's adapter.
          try {
            const liveModule=await import(pathToFileURL(liveModulePath).href);
            assert.equal(typeof liveModule.qualifyMaintainedDatabase,"function");
            const receipt=await liveModule.qualifyMaintainedDatabase({db,oracleDb,database,oracleDatabase,population,
              outputPrefix:output,poolMax:1});
            assert.equal(receipt.selectedPoolMax,1,"The live qualifier did not use the selected single-connection publisher pool");
            liveQualification={sourceSha256:sources.get(liveModulePath),receipt};
          } catch(error) { liveQualification={passed:false,error:error instanceof Error?error.stack:String(error)}; }
          await durableJson(output+(smoke?"-live-smoke.json":"-live-million.json"),liveQualification);
          console.log(JSON.stringify({phase:"live-qualification-checkpoint",population,
            path:output+(smoke?"-live-smoke.json":"-live-million.json"),passed:liveQualification.receipt?.passed??false}));
        }
        await assertSourcesUnchanged();
        checkBudget();
        const maintained=measured.result;
        const writeDelta=maintained.transitionAndHeartbeatCpuMs-baseline.baseline.transitionAndHeartbeatCpuMs;
        const maintenanceDelta=maintained.vacuumCpuMs+maintained.backgroundAndUnclassifiedCpuMs
          -baseline.baseline.vacuumCpuMs-baseline.baseline.backgroundAndUnclassifiedCpuMs;
        const control=maintained.control,baselineControl=baseline.baseline.control;
        const canonicalTelemetryCpuMs=baseline.baseline.publicationCpuMs+baseline.baseline.takeoverCpuMs
          +baselineControl.durablePublicationCpuMs+baselineControl.leaseRenewalCpuMs+baselineControl.leaseAcquisitionCpuMs;
        const maintainedTelemetryCpuMs=maintained.publicationCpuMs+maintained.bootstrapCpuMs+maintained.repairCpuMs
          +maintained.takeoverCpuMs+control.durablePublicationCpuMs+control.leaseRenewalCpuMs+control.leaseAcquisitionCpuMs
          +Math.max(0,writeDelta)+Math.max(0,maintenanceDelta);
        const entry={population,sourceTransitionTraceSha256:sha256(JSON.stringify(trace)),
          sourceSetup:{baseline:baseline.sourceSetup.baseline,maintained:{schema:setup,oracleSchema:oracleSetup,
            seedCpuMs:seedCost.cpuMs,seedWallMs:seedCost.wallMs,oracleSeedCpuMs:oracleSeedCost.cpuMs}},
          baseline:baseline.baseline,maintained,claimTail:{baseline:baseline.claimTail.baseline,maintained:tail},liveQualification,
          comparison:smoke?null:{canonicalTelemetryCpuMs,maintainedTelemetryCpuMs,
            addedTransitionAndHeartbeatCpuMs:writeDelta,addedVacuumAndBackgroundCpuMs:maintenanceDelta,
            negativeDeltasChargedAsZero:true,totalTelemetryCpuSpeedup:canonicalTelemetryCpuMs/maintainedTelemetryCpuMs,
            readOnlyCpuSpeedup:baseline.baseline.publicationCpuMs/maintained.publicationCpuMs,
            target100xMet:canonicalTelemetryCpuMs/maintainedTelemetryCpuMs>=100,productionTarget100xQualified:false,
            liveRetryCpuIncluded:false,exactPairedPublications:expected.length,
            claimP99Held:tail.claimP99Ms!<=baseline.claimTail.baseline.claimP99Ms,
            publicationP99Held:maintained.publicationP99Ms!<=baseline.baseline.publicationP99Ms,
            completeProcessCpuAccounting:maintained.clusterCpu.exitedProcessIds.length===0
              &&maintained.backgroundAndUnclassifiedCpuMs>=-0.001}};
        populations.push(entry);
        await durableJson(output+`-${population}-pressure.json`,{protocolSha256:sha256(JSON.stringify(protocol)),
          publications:expected,candidatePressureSha256:maintained.pressureSha256,
          baselinePressureSha256:sha256(JSON.stringify(expected))});
        await durableJson(output+"-partial.json",{protocol,baselineReference,sourceSha256,populations});
        await Promise.all([admin.query(`DROP DATABASE ${database}`),oracleAdmin.query(`DROP DATABASE ${oracleDatabase}`)]);
        console.log(JSON.stringify({phase:"candidate-population-complete",population,smoke,comparison:entry.comparison}));
      }
      return {protocol,baselineReference,sourceSha256,smoke,diagnosticMillion:false,
        postgres:db.version,settings:db.settings,oraclePostgres:oracleDb.version,oracleSettings:oracleDb.settings,
        source:{claimQuerySha256:claimOwner.querySha256,canonicalQuerySha256:sha256(CANONICAL_COMPUTE_TELEMETRY_SQL),
          maintainedQuerySha256:sha256(MAINTAINED_COMPUTE_TELEMETRY_SQL)},populations,
        limitations:[...baselineReport.limitations,
          "The canonical cost/native-tail cohort is reused from the immutable earlier V3 measurement; this is not a contemporaneous randomized crossover. Its exact bytes, source program, resource envelope, source trace and pressure hashes are checked before measurement.",
          "Candidate per-PID source accounting is supplementary. Original baseline source intervals contain all PostgreSQL processes; no exact baseline backend-only CPU is invented or inferred.",
          "The original native-tail guard remains unchanged: aggregate SQL reads overlap native claim transactions, without the fenced publication inside those read transactions. Full collector/fence/acceptance freshness requires the separate live and selected-contract receipts.",
          "The supplemental live qualifier requests a pool maximum of one; its receipt must explicitly confirm the selected pool setting. Core historical pressure rows are never relabeled as accepted live metrics."]};
    } finally { await Promise.allSettled([admin.end(),oracleAdmin.end()]); }
  },{cpuAffinity:protocol.oraclePostgresCpuAffinity}),{cpuAffinity:protocol.measuredPostgresCpuAffinity});
  await assertSourcesUnchanged();
  if(smoke) {
    await durableJson(output+"-harness-smoke.json",report);
    assert.equal(report.populations[0]?.liveQualification?.receipt?.passed,true,"The actual-owner then live-pool routing smoke failed");
  } else {
    await durableJson(output+"-ledger.json",report);
    await durableJson(output+"-integrity.json",await auditLedger(output+"-ledger.json"));
  }
  return report;
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const argument=(name:string)=>process.argv.find(arg=>arg.startsWith(`--${name}=`))?.slice(name.length+3);
  try {
    for(const name of ["output","baseline-ledger","baseline-sha256","label"]) assert.ok(argument(name),`--${name}= is required`);
    await pairedCandidateCost({output:argument("output")!,baselineLedger:argument("baseline-ledger")!,
      baselineSha256:argument("baseline-sha256")!,label:argument("label")!,controlModule:argument("control-module"),
      liveModule:argument("live-module"),smoke:process.argv.includes("--smoke")});
  } catch(error) { console.error(error);process.exitCode=1; }
}
