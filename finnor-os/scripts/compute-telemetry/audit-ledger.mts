import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile,writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

async function readArtifact(path:string) {
  try { return await readFile(path,"utf8"); }
  catch(error) {
    if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
    return gunzipSync(await readFile(path+".gz")).toString("utf8");
  }
}

/** Audit receipts independently of the runner's summarized residual. A missing
 * process at a phase's first census could otherwise be charged from zero later.
 * Non-overlapping phase CPU must fit inside the enclosing cluster CPU interval.
 * This is an integrity audit, not a production performance certification. */
export async function auditLedger(path:string) {
  if(path.endsWith(".gz")) path=path.slice(0,-3);
  assert.ok(path.endsWith("-ledger.json"),"Expected the paired runner's ledger artifact");
  const bytes=await readArtifact(path),report=JSON.parse(bytes);
  const prefix=path.slice(0,-"-ledger.json".length);
  let canonicalPrefix=prefix,immutableBaseline:any=null;
  if(report.baselineReference) {
    const reference=report.baselineReference;
    assert.equal(reference.readOnlyHistoricalComparison,true);
    const referencePath=resolve(dirname(path),reference.ledgerPath).replace(/\.gz$/,"");
    assert.notEqual(referencePath,path,"A candidate cannot reference itself as its baseline");
    assert.ok(referencePath.endsWith("-ledger.json"));
    const referenceBytes=await readArtifact(referencePath);
    assert.equal(createHash("sha256").update(referenceBytes).digest("hex"),reference.ledgerSha256);
    immutableBaseline=JSON.parse(referenceBytes);
    assert.equal(immutableBaseline.smoke,false);assert.equal(immutableBaseline.diagnosticMillion,false);
    assert.equal(immutableBaseline.baselineReference,undefined,"Use the original canonical cohort directly");
    assert.equal(createHash("sha256").update(JSON.stringify(immutableBaseline.protocol)).digest("hex"),reference.protocolSha256);
    assert.equal(report.source.canonicalQuerySha256,immutableBaseline.source.canonicalQuerySha256);
    assert.equal(report.source.claimQuerySha256,immutableBaseline.source.claimQuerySha256);
    canonicalPrefix=referencePath.slice(0,-"-ledger.json".length);
  }
  const independentPhysicalOracle=report.protocol.version>=3;
  const populations=[];
  for(const population of report.populations) {
    if(immutableBaseline) {
      const original=immutableBaseline.populations.find((entry:{population:number})=>entry.population===population.population);
      assert.ok(original,"The immutable canonical cohort lacks this population");
      assert.deepEqual(population.baseline,original.baseline,"The reused canonical cost receipt changed");
      assert.deepEqual(population.claimTail.baseline,original.claimTail.baseline,"The reused canonical native-tail receipt changed");
      assert.equal(population.sourceTransitionTraceSha256,original.sourceTransitionTraceSha256);
    }
    const pressure=JSON.parse(await readArtifact(`${prefix}-${population.population}-pressure.json`));
    const digest=createHash("sha256").update(JSON.stringify(pressure.publications)).digest("hex");
    const count=population.baseline.ticks*report.protocol.classPublicationsPerTick;
    assert.equal(pressure.publications.length,count);
    assert.equal(population.comparison.exactPairedPublications,count);
    for(const hash of [pressure.baselinePressureSha256,pressure.candidatePressureSha256,
      population.baseline.pressureSha256,population.maintained.pressureSha256]) assert.equal(hash,digest);
    const revisions=[];
    for(const revision of [population.baseline,population.maintained]) {
      assert.equal(revision.publications,count);
      assert.equal(revision.control.publicationWrites,count,"The durable control publication workload is incomplete");
      assert.equal(revision.control.leaseRenewals,2*count,"The elected publisher renewal workload is incomplete");
      if(revision.control.backendPlans) {
        const control=revision.control;
        assert.equal(control.leaseAcquisitions,4);
        assert.equal(control.takeoverTick,Math.floor(revision.ticks*3/4));
        assert.equal(control.backendPlans.length,8);
        assert.equal(new Set(control.backendPlans.map((record:{backendPid:number})=>record.backendPid)).size,8);
        const seen=new Set<string>();
        for(const record of control.backendPlans) {
          assert.ok(["REALTIME","INTERACTIVE","BACKGROUND","HEAVY"].includes(record.workloadClass));
          assert.ok(record.generation==="initial"||record.generation==="takeover");
          const key=record.workloadClass+":"+record.generation;assert.equal(seen.has(key),false);seen.add(key);
          assert.deepEqual(record.before,[]);
          const writes=record.generation==="initial"?control.takeoverTick:revision.ticks-control.takeoverTick;
          assert.equal(record.publicationWrites,writes);assert.equal(record.leaseRenewals,2*writes);
          assert.equal(record.after.length,2);
          for(const [hash,offered] of [[control.fenceSqlSha256,writes],[control.renewalSqlSha256,2*writes]] as const) {
            const plan=record.after.find((value:{statement:string})=>
              createHash("sha256").update(value.statement).digest("hex")===hash);
            assert.ok(plan,"A named actual-owner control plan is missing");
            assert.equal(plan.name,"fct_"+hash.slice(0,56));
            assert.equal(Number(plan.generic_plans)+Number(plan.custom_plans),offered);
          }
        }
        for(const [phase,cpuMs] of [["acquisition",control.leaseAcquisitionCpuMs],
          ["publications",control.durablePublicationCpuMs],["renewals",control.leaseRenewalCpuMs]] as const) {
          let phaseNs=0n;
          for(const value of Object.values(control.cpuByProcessIdNs[phase]) as string[]) {
            assert.ok(BigInt(value)>=0n);phaseNs+=BigInt(value);
          }
          assert.equal(Number(phaseNs)/1e6,cpuMs);
        }
      }
      assert.deepEqual(revision.clusterCpu.exitedProcessIds,[]);
      const productionPhaseCpuMs=revision.publicationCpuMs+revision.transitionAndHeartbeatCpuMs
        +revision.repairCpuMs+revision.vacuumCpuMs+revision.takeoverCpuMs
        +revision.control.leaseAcquisitionCpuMs+revision.control.durablePublicationCpuMs+revision.control.leaseRenewalCpuMs;
      const rawUnclassifiedCpuMs=revision.clusterCpu.cpuMs-(independentPhysicalOracle?0:revision.oracleCpuMs)-productionPhaseCpuMs;
      assert.ok(Number.isFinite(rawUnclassifiedCpuMs));
      assert.ok(rawUnclassifiedCpuMs>=-0.001,
        `${population.population}/${revision.revision}: measured phases exceed whole-cluster CPU; reject this ledger`);
      if(independentPhysicalOracle) {
        assert.notEqual(revision.postmasterPid,revision.oraclePostmasterPid);
        const before=revision.processCpuCounters.before as Record<string,string>;
        const after=revision.processCpuCounters.after as Record<string,string>;
        let cpuNs=0n;
        for(const [pid,value] of Object.entries(after)) {
          const delta=BigInt(value)-BigInt(before[pid]??"0");
          assert.ok(delta>=0n);cpuNs+=delta;
        }
        for(const pid of Object.keys(before)) assert.ok(after[pid]!==undefined,"Measured process exited");
        assert.equal(Number(cpuNs)/1e6,revision.clusterCpu.cpuMs);
        const journalPrefix=revision.revision==="canonical"?canonicalPrefix:prefix;
        const journal=await readArtifact(`${journalPrefix}-${population.population}-${revision.revision}-publications.jsonl`);
        assert.equal(createHash("sha256").update(journal).digest("hex"),revision.journalSha256);
        const rows=journal.trim().split("\n").map(line=>JSON.parse(line));
        assert.equal(rows.length,count);
        for(let i=0;i<rows.length;i++) {
          assert.deepEqual(rows[i].actual,rows[i].canonical);
          assert.deepEqual(rows[i].actual,pressure.publications[i]);
          assert.equal(rows[i].exact,true);
          if(revision.revision==="maintained") assert.equal(rows[i].pairedBaselineMatched,true);
        }
      }
      if(revision.sourcePhaseAccounting) {
        const allocation=revision.sourcePhaseAccounting;
        assert.equal(allocation.samples.length,revision.ticks);
        let sourceBackendNs=0n,wholePhaseCpuMs=0;
        for(const [tick,sample] of allocation.samples.entries()) {
          assert.equal(sample.tick,tick);
          const processCounters=sample.cpuByProcessIdNs as Record<string,string>;
          assert.equal(processCounters[String(allocation.sourceBackendPid)],sample.sourceBackendCpuNs);
          let phaseNs=0n;
          for(const value of Object.values(processCounters)) {assert.ok(BigInt(value)>=0n);phaseNs+=BigInt(value);}
          assert.equal(Number(phaseNs)/1e6,sample.wholeClusterCpuMs);
          sourceBackendNs+=BigInt(sample.sourceBackendCpuNs);wholePhaseCpuMs+=sample.wholeClusterCpuMs;
        }
        assert.ok(Math.abs(Number(sourceBackendNs)/1e6-allocation.sourceBackendCpuMs)<0.001);
        assert.ok(Math.abs(wholePhaseCpuMs-revision.transitionAndHeartbeatCpuMs)<0.001);
        assert.ok(Math.abs(allocation.sourceBackendCpuMs+allocation.otherProcessesCpuMs-wholePhaseCpuMs)<0.001);
        assert.ok(allocation.otherProcessesCpuMs>=-0.001);
      }
      revisions.push({revision:revision.revision,clusterCpuMs:revision.clusterCpu.cpuMs,
        cpuComponents:{publicationAndTimedEligibilityCpuMs:revision.publicationCpuMs,
          sourceTransitionAndHeartbeatPhaseCpuMs:revision.transitionAndHeartbeatCpuMs,
          bootstrapCpuMs:revision.bootstrapCpuMs,repairCpuMs:revision.repairCpuMs,
          vacuumAnalyzeAndCheckpointCpuMs:revision.vacuumCpuMs,takeoverCpuMs:revision.takeoverCpuMs,
          leaseAcquisitionCpuMs:revision.control.leaseAcquisitionCpuMs,
          durablePublicationWriteCpuMs:revision.control.durablePublicationCpuMs,
          leaseRenewalCpuMs:revision.control.leaseRenewalCpuMs},
        productionPhaseCpuMs,oraclePhaseCpuMs:revision.oracleCpuMs,rawUnclassifiedCpuMs,
        sourceBackendSupplement:revision.sourcePhaseAccounting?{
          sourceBackendPid:revision.sourcePhaseAccounting.sourceBackendPid,
          sourceBackendCpuMs:revision.sourcePhaseAccounting.sourceBackendCpuMs,
          otherProcessesDuringSourcePhaseCpuMs:revision.sourcePhaseAccounting.otherProcessesCpuMs,
          samples:revision.sourcePhaseAccounting.samples.length,
          usedToAlterOriginalCommonSourceCredit:false}:null,
        historicalReadExceededProofBudget:revision.historicalReadExceededProofBudget});
    }
    const baseline=population.baseline,maintained=population.maintained;
    const fullyChargedBaselineCpuMs=baseline.clusterCpu.cpuMs-baseline.transitionAndHeartbeatCpuMs;
    const fullyChargedMaintainedCpuMs=maintained.bootstrapCpuMs+maintained.clusterCpu.cpuMs
      -Math.min(maintained.transitionAndHeartbeatCpuMs,baseline.transitionAndHeartbeatCpuMs);
    const strictAllDatabaseBaselineCpuMs=baseline.clusterCpu.cpuMs;
    const strictAllDatabaseMaintainedCpuMs=maintained.bootstrapCpuMs+maintained.clusterCpu.cpuMs;
    assert.ok(fullyChargedBaselineCpuMs>0&&fullyChargedMaintainedCpuMs>0);
    const fullyChargedSpeedup=fullyChargedBaselineCpuMs/fullyChargedMaintainedCpuMs;
    const live=population.liveQualification?.receipt;
    let currentTimeSupplement:Record<string,unknown>|null=null;
    if(live) {
      const dense=live.publications.filter((row:{phase:string})=>row.phase==="dense");
      const extraCpuMs=dense.reduce((total:number,row:{extraAttemptCpuMs:number;extraFinalCheckCpuMs:number})=>
        total+row.extraAttemptCpuMs+row.extraFinalCheckCpuMs,0);
      const projection=dense.length?extraCpuMs/dense.length*count:null;
      const faults=live.postMeasurementFaults;
      const faultLowerCpuMs=faults?.candidateAdditionalCpuLowerBoundMs??null;
      const faultUpperCpuMs=faults?.candidateAdditionalCpuUpperBoundMs??null;
      const fullQualificationSurchargeCpuMs=faultUpperCpuMs===null?null:
        live.cpu.candidateTotalCpuMs+faultUpperCpuMs;
      if(live.passed) {
        assert.equal(live.population,population.population);
        assert.equal(live.querySha256.canonical,report.source.canonicalQuerySha256);
        assert.equal(live.querySha256.maintained,report.source.maintainedQuerySha256);
        assert.equal(live.summary.canonicalMismatches,0);
        assert.equal(live.summary.healthyAfterDeadline,0);
        assert.equal(faults.passed,true);
        assert.equal(faults.canonicalMismatches,0);assert.equal(faults.healthyAfterDeadline,0);
        assert.equal(faults.databaseInterruption.degradedPressure,1);
        assert.equal(faults.databaseInterruption.terminatedBackendThreads,1);
        assert.notEqual(faults.databaseInterruption.terminatedBackendPid,faults.databaseInterruption.recoveryBackendPid);
        assert.equal(faults.leaseAndTakeover.expiredDegradedWriteRejected,true);
        assert.equal(faults.leaseAndTakeover.staleHealthyWriteRejected,true);
        assert.ok(faults.leaseAndTakeover.successorFence>faults.leaseAndTakeover.originalFence);
        assert.ok(faultLowerCpuMs>=0&&faultUpperCpuMs>=faultLowerCpuMs);
        for(const row of faults.observations) {
          if(row.status==="healthy") {
            assert.equal(row.databaseProofLive,true);assert.equal(row.databaseLeaseLive,true);
            assert.ok(row.finalMonotonicSlackMs>0);
          }
          if(row.status==="degraded") assert.equal(row.pressure,1);
          for(const attempt of row.snapshots) assert.equal(attempt.canonicalExact,true);
        }
        for(const row of live.publications) {
          if(row.status==="healthy") {
            assert.equal(row.databaseProofLive,true);assert.equal(row.databaseLeaseLive,true);
            assert.ok(row.finalMonotonicSlackMs>0);
            if(row.snapshot.runningJobs>0||row.snapshot.activeSseConnections>0) assert.ok(row.pressure>=1);
          }
          for(const attempt of row.attempts) if(attempt.snapshot) assert.equal(attempt.canonicalExact,true);
        }
        assert.ok(Math.abs(extraCpuMs-live.summary.dense.measuredExtraRetryCpuMs)<0.001);
      }
      currentTimeSupplement={passed:live.passed,failure:live.failure??null,population:live.population,
        opportunities:live.summary.opportunities,healthy:live.summary.healthy,degraded:live.summary.degraded,
        silent:live.summary.silent,canonicalMismatches:live.summary.canonicalMismatches,
        coreCanonicalComparisons:live.summary.canonicalComparisons,
        healthyAfterDeadline:live.summary.healthyAfterDeadline,denseOpportunities:dense.length,
        denseFullAcceptanceP99Ms:live.summary.dense.p99Ms,
        allCoreOpportunitiesP99Ms:live.summary.publicationP99Ms,
        coreContinuousCandidateCpuMs:live.cpu.candidateTotalCpuMs,
        postMeasurementFaultsPassed:faults?.passed??false,
        postMeasurementFaultCanonicalComparisons:faults?.canonicalComparisons??null,
        faultCandidateAdditionalCpuLowerBoundMs:faultLowerCpuMs,
        faultCandidateAdditionalCpuUpperBoundMs:faultUpperCpuMs,
        fullQualificationSurchargeCpuMs,
        measuredDenseExtraRetryCpuMs:extraCpuMs,projectedScheduleExtraRetryCpuMs:projection,
        fullyMaintenanceChargedCpuWithRetryProjectionMs:projection===null?null:fullyChargedMaintainedCpuMs+projection,
        fullyMaintenanceChargedSpeedupWithRetryProjection:projection===null?null:
          fullyChargedBaselineCpuMs/(fullyChargedMaintainedCpuMs+projection),
        strictAllDatabaseSpeedupWithRetryProjection:projection===null?null:
          strictAllDatabaseBaselineCpuMs/(strictAllDatabaseMaintainedCpuMs+projection),
        attributedSpeedupWithRetryProjectionAndFaultUpperBound:projection===null||faultUpperCpuMs===null?null:
          fullyChargedBaselineCpuMs/(fullyChargedMaintainedCpuMs+projection+faultUpperCpuMs),
        strictAllDatabaseSpeedupWithRetryProjectionAndFaultUpperBound:projection===null||faultUpperCpuMs===null?null:
          strictAllDatabaseBaselineCpuMs/(strictAllDatabaseMaintainedCpuMs+projection+faultUpperCpuMs),
        attributedSpeedupWithEntireQualificationSurcharge:fullQualificationSurchargeCpuMs===null?null:
          fullyChargedBaselineCpuMs/(fullyChargedMaintainedCpuMs+fullQualificationSurchargeCpuMs),
        strictAllDatabaseSpeedupWithEntireQualificationSurcharge:fullQualificationSurchargeCpuMs===null?null:
          strictAllDatabaseBaselineCpuMs/(strictAllDatabaseMaintainedCpuMs+fullQualificationSurchargeCpuMs),
        scope:"Measured current-time 1M supplemental stress. The extra-attempt CPU rate is projected onto the fixed main publication count; this is an empirical projection, not another 24-hour live schedule measurement."
      };
    }
    populations.push({population:population.population,matchedSnapshots:count,pressureSha256:digest,revisions,
      originalIncrementalMaintenanceCpuSpeedup:population.comparison.totalTelemetryCpuSpeedup,
      originalIncrementalCostGateMet:population.comparison.target100xMet,
      fullyMaintenanceCharged:independentPhysicalOracle?{
        baselineCpuMs:fullyChargedBaselineCpuMs,maintainedCpuMs:fullyChargedMaintainedCpuMs,speedup:fullyChargedSpeedup,
        historical100xCostGateMet:!report.smoke&&!report.diagnosticMillion&&fullyChargedSpeedup>=100,
        attribution:"Subtract a paired common-source allocation measured over source-transition/heartbeat intervals. Those intervals meter all PostgreSQL processes, so delayed telemetry background work within them cannot be separated retrospectively; this is an attribution assumption, not an exact source-backend-only subtraction. Complete vacuum/checkpoint and all unclassified CPU remain charged. Negative source deltas receive no credit. The strict all-database bound below makes no common-source allocation."
      }:null,
      strictAllDatabase:independentPhysicalOracle?{
        baselineCpuMs:strictAllDatabaseBaselineCpuMs,maintainedCpuMs:strictAllDatabaseMaintainedCpuMs,
        speedup:strictAllDatabaseBaselineCpuMs/strictAllDatabaseMaintainedCpuMs,
        historical100xCostGateMet:!report.smoke&&!report.diagnosticMillion
          &&strictAllDatabaseBaselineCpuMs/strictAllDatabaseMaintainedCpuMs>=100,
        attribution:"No source-phase credit. Includes every measured PostgreSQL process and all common source work, plus the complete maintained bootstrap. Physical oracle and explicitly disclosed fixture preparation remain outside both production intervals."
      }:null,
      currentTimeSupplement,
      liveQualificationAttempted:population.liveQualification!==null&&population.liveQualification!==undefined,
      liveQualificationFailure:population.liveQualification?.error??live?.failure??null,
      nativeClaimP99Held:population.comparison.claimP99Held,
      nativeClaimP99Ms:{baseline:population.claimTail.baseline.claimP99Ms,maintained:population.claimTail.maintained.claimP99Ms},
      nativeClaimMaxMs:{baseline:population.claimTail.baseline.claimMaxMs,maintained:population.claimTail.maintained.claimMaxMs},
      mainAggregateReadP99Ms:{baseline:baseline.publicationP99Ms,maintained:maintained.publicationP99Ms},
      mainAggregateReadP99Held:population.comparison.publicationP99Held,
      overlappingNativeTailReadP99Ms:{baseline:population.claimTail.baseline.publicationP99Ms,
        maintained:population.claimTail.maintained.publicationP99Ms},
      overlappingNativeTailReadP99Held:population.claimTail.maintained.publicationP99Ms<=population.claimTail.baseline.publicationP99Ms});
  }
  return {schema:"finnor.compute-telemetry.ledger-integrity.v1",integrityPassed:true,
    ledgerSha256:createHash("sha256").update(bytes).digest("hex"),baselineReference:report.baselineReference??null,populations,
    productionTarget100xQualified:false,
    qualification:independentPhysicalOracle
      ?"Historical exact-scalar replay with a separate physical canonical oracle and continuous main-cluster CPU. Production 30-second minimum-worker heartbeat cost is included. Live acceptance/retry CPU and the native-claim gate are reported separately; this integrity audit does not certify an unmeasured production deployment."
      :"Historical exact-scalar replay. Oracle phases share buffers and can include coincident background writes; live retry cost and the extra30-second heartbeat cadence require separate evidence. Passing this audit does not certify the100x or claim-p99 gates."};
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const path=resolve(process.argv.find(a=>a.startsWith("--ledger="))?.slice(9)??"verification/compute-telemetry/paired-ledger.json");
  const output=resolve(process.argv.find(a=>a.startsWith("--output="))?.slice(9)??"verification/compute-telemetry/paired-integrity.json");
  try {const result=await auditLedger(path);await writeFile(output,JSON.stringify(result,null,2)+"\n");console.log(JSON.stringify(result));}
  catch(error) {console.error(error);process.exitCode=1;}
}
