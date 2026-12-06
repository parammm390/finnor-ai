import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { repo, artifact } from "../../x3/environment.mts";
import { createFixture } from "./fixture.mts";

// Calibrate the actual signed route with no selected Work or evidence. These
// replies do not count as owner commits. The same four lanes and 96 requests
// expose what the unchanged identity and transport cost on this runner.
const output = resolve(process.argv[2] ?? "material-ingress-readback");
const empty = {root:null,selectedObject:null,workId:null};
const fixture = await createFixture(output);
try {
  const counters = async () => (await fixture.admin.query<{kind:string;total:number}>(`
    SELECT CASE WHEN bucket_key LIKE 'ip:%' THEN 'ip' ELSE 'tenant' END AS kind,
           sum(count)::int AS total FROM finnor_os.api_rate_limits
    WHERE bucket_key LIKE 'ip:%' OR bucket_key=$1 GROUP BY kind ORDER BY kind`, ["tenant:"+fixture.tenant])).rows;
  const before = await counters();
  const start = performance.now();
  const lanes = await Promise.all(fixture.employees.map(async (_employee,lane) => {
    const replies = [];
    for(let index=0;index<24;index++){
      const began=performance.now();
      const reply=await fixture.api(lane,"context",empty);
      assert.equal(reply.status,200,JSON.stringify(reply));
      assert.ok(Object.hasOwn(reply.body,"context"));
      replies.push({index,status:reply.status,startedMs:began-start,elapsedMs:performance.now()-began});
    }
    return {lane,replies};
  }));
  const elapsedMs=performance.now()-start;
  const after = await counters();
  for(const channel of ["ip","tenant"]){
    assert.equal(after.find(row=>row.kind===channel)!.total-(before.find(row=>row.kind===channel)?.total??0),96);
  }
  const forged=fixture.employees[0]!.token.split(".");
  forged[2]=(forged[2]!.startsWith("A")?"B":"A")+forged[2]!.slice(1);
  const rejected=await fixture.http.api(forged.join("."),"company-brain","context",empty);
  assert.equal(rejected.status,401);
  await fixture.admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2",
    [fixture.tenant,fixture.employees[0]!.id]);
  const suspended=await fixture.api(0,"context",empty);
  assert.equal(suspended.status,403);
  const result={revision:execFileSync("git",["rev-parse","HEAD"],{cwd:repo,encoding:"utf8"}).trim(),elapsedMs,
    acceptedSignedRepliesPerMinute:96*60_000/elapsedMs,ownerCommits:0,before,after,lanes,
    denialChecks:{invalidSignature:rejected.status,suspendedPrincipal:suspended.status}};
  await artifact(output,"signed-ingress.json",result);
  console.log(JSON.stringify({elapsedMs,acceptedSignedRepliesPerMinute:result.acceptedSignedRepliesPerMinute,ownerCommits:0}));
}finally{await fixture.close();}
