import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile,writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

async function readArtifact(path:string) {
  try { return await readFile(path,"utf8"); }
  catch(error) {
    if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
    return gunzipSync(await readFile(path+".gz")).toString("utf8");
  }
}

/** Audit receipts independently of the runner's clamped residual. A missing
 * process at a phase's first census could otherwise be charged from zero later.
 * Non-overlapping phase CPU must fit inside the enclosing cluster CPU interval.
 * This is an integrity audit, not a production performance certification. */
export async function auditLedger(path:string) {
  if(path.endsWith(".gz")) path=path.slice(0,-3);
  assert.ok(path.endsWith("-ledger.json"),"Expected the paired runner's ledger artifact");
  const bytes=await readArtifact(path),report=JSON.parse(bytes);
  const prefix=path.slice(0,-"-ledger.json".length);
  const independentPhysicalOracle=report.protocol.version>=3;
  const populations=[];
  for(const population of report.populations) {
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
        const journal=await readArtifact(`${prefix}-${population.population}-${revision.revision}-publications.jsonl`);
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
      revisions.push({revision:revision.revision,clusterCpuMs:revision.clusterCpu.cpuMs,
        productionPhaseCpuMs,oraclePhaseCpuMs:revision.oracleCpuMs,rawUnclassifiedCpuMs,
        historicalReadExceededProofBudget:revision.historicalReadExceededProofBudget});
    }
    populations.push({population:population.population,matchedSnapshots:count,pressureSha256:digest,revisions,
      historicalTotalTelemetryCpuSpeedup:population.comparison.totalTelemetryCpuSpeedup,
      historicalCostGateMet:population.comparison.target100xMet,
      nativeClaimP99Held:population.comparison.claimP99Held,
      publicationReadP99Held:population.comparison.publicationP99Held});
  }
  return {schema:"finnor.compute-telemetry.ledger-integrity.v1",integrityPassed:true,
    ledgerSha256:createHash("sha256").update(bytes).digest("hex"),populations,
    productionTarget100xQualified:false,
    qualification:independentPhysicalOracle
      ?"Historical exact-scalar replay with a separate physical canonical oracle and continuous main-cluster CPU. Production30-second minimum-worker heartbeat cost is included. Live acceptance/retry CPU and the native-claim gate still require their own evidence; this integrity audit does not certify them."
      :"Historical exact-scalar replay. Oracle phases share buffers and can include coincident background writes; live retry cost and the extra30-second heartbeat cadence require separate evidence. Passing this audit does not certify the100x or claim-p99 gates."};
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const path=resolve(process.argv.find(a=>a.startsWith("--ledger="))?.slice(9)??"verification/compute-telemetry/paired-ledger.json");
  const output=resolve(process.argv.find(a=>a.startsWith("--output="))?.slice(9)??"verification/compute-telemetry/paired-integrity.json");
  try {const result=await auditLedger(path);await writeFile(output,JSON.stringify(result,null,2)+"\n");console.log(JSON.stringify(result));}
  catch(error) {console.error(error);process.exitCode=1;}
}
