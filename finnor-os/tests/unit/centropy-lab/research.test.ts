import {expect,it} from "vitest";
import {generateKeyPairSync,randomUUID,sign} from "node:crypto";
import {canonicalJson,sha256} from "../../../packages/planning/src/canonical";
import {adoptionNet,alignMechanisms,compareCapability,diagnoseMiss,Recheck} from "../../../packages/orchestration/src/centropy-lab/capability";
import {dueResearchReviews} from "../../../packages/orchestration/src/centropy-lab/watch";
const routes=["without","build","buy","partner","hire","terms","substitute","stop"];
function opportunities() {
  return {threshold:12,deadline:1000,cashLimit:1000,alternatives:routes.map((route,i)=>({
    route,evidence:sha256(route),leadMs:10,adoptionMs:20,rights:"verified",usableUntil:980,
    successBps:10000,gross:route==="stop"?0:i*100,failureLoss:0,
    cost:{development:0,access:0,adoption:0,rights:0,replication:0,maintenance:0,compute:0,verification:0,delay:0,displacement:0}
  }))};
}
it("reprices all acquisition paths using adoption, expiry, downside, signed rights and displaced opportunities",()=>{
  const request=opportunities(), options=request.alternatives;
  const assess=()=>compareCapability(request,30);
  expect(assess()).toMatchObject({winner:"substitute",executionAuthorityGranted:false});
  options[6]!.cost.displacement=110;
  expect(assess().winner).toBe("terms");
  options[5]!.rights="unresolved";
  options[6]!.adoptionMs=941;
  expect(assess().winner).toBe("hire");
  options[4]!.failureLoss=1001;
  expect(assess().winner).toBe("partner");
  options[3]!.cost.maintenance=110;
  expect(assess().winner).toBe("buy");
  options[3]!.cost.verification=200;
  options[2]!.cost.access=200;
  expect(assess().winner).toBe("build");
  options[1]!.successBps=10;
  options[1]!.failureLoss=1;
  expect(assess().alternatives[1]!.net).toBe("-1");
  expect(assess().winner).toBe("without");
  options[0]!.rights="refused";
  expect(assess().winner).toBe("stop");
  expect(()=>compareCapability({...request,alternatives:options.slice(1)},30)).toThrow();
  options[7]!.gross=1;
  expect(assess).toThrow("LAB_UNSAFE_STOP");
});
it("allows a translated and reordered measurement but vetoes changed incentives or dimensions",()=>{
  const m={mechanism:sha256(1),incentive:sha256(2),purpose:"dispatch",features:[
    {quantity:"mass",unit:"kg",name:"load"},{quantity:"length",unit:"m",name:"run"}]};
  const other={...m,features:[{...m.features[1]!,name:"longueur"},{...m.features[0]!,name:"charge"}]};
  expect(alignMechanisms(m,other)).toEqual([1,0]);
  expect(alignMechanisms(m,{...m,incentive:sha256("piece-rate")})).toBeNull();
  other.features[0]!.unit="inch";
  expect(alignMechanisms(m,other)).toBeNull();
});
it("uses independent reference readings as diagnostics without turning repeated readings into fresh validation",()=>{
  const row={id:"old",cluster:"a",predicted:40,original:19,reference:40,referenceError:1,instrumentError:2};
  const input={instrument:"first",reference:"second",repeated:[row],fresh:[{...row,id:"new",cluster:"b"}],
    selection:sha256(1),referenceSource:sha256(2)};
  expect(diagnoseMiss(input)).toMatchObject({finding:"instrument",newVotes:0});
  row.reference=50;
  expect(diagnoseMiss(input).squaredResiduals?.disputed).toEqual({
    observed:"441",sensorOnly:"961",processOnly:"100",interaction:"-620"
  });
  row.reference=19;
  expect(diagnoseMiss(input).finding).toBe("unresolved");
  input.fresh[0]!.reference=19;
  expect(diagnoseMiss(input).finding).toBe("process");
  input.fresh[0]!.cluster="a";
  expect(diagnoseMiss(input).finding).toBe("unresolved");
  expect(Recheck.safeParse({...input,repeated:[{...row,referenceError:null}]}).success).toBe(false);
  row.referenceError=100;
  input.fresh[0]!.cluster="b";
  expect(diagnoseMiss(input).finding).toBe("unresolved");
});
it("routes the 3/6/12 month decisions on calendar boundaries and scores only a separately resolved prediction",()=>{
  const tenantId=randomUUID();
  const keys=[generateKeyPairSync("ed25519"),generateKeyPairSync("ed25519")];
  const encode=(n:number)=>keys[n]!.publicKey.export({format:"pem",type:"spki"}).toString();
  const signature=(n:number,body:unknown)=>sign(null,Buffer.from(canonicalJson(body)),keys[n]!.privateKey).toString("base64url");
  const forecast={schema:"centropy.technology-watch.v1",tenantId,id:"sample",domain:"compute",
    registeredAt:"2027-01-31T10:00:00Z",resolvesAt:"2028-02-12T00:00:00Z",
    source:{document:sha256(1),publishedAt:"2027-01-15T00:00:00Z",level:"claim"},
    incumbent:sha256(2),candidate:sha256(3),bottleneck:"wait",probabilityBps:7500,baseRateBps:5000,
    event:sha256(4),customerEffect:sha256(5),interface:sha256(6),permission:sha256(7),thesis:sha256(8),fallback:sha256(9),
    evaluationBudgetMicros:5000,expectedEvaluationMicros:5000};
  const env={FINNOR_LAB_FORECAST_KEY:encode(0),FINNOR_LAB_RESOLUTION_KEY:encode(1),FINNOR_LAB_WATCH:""};
  const notice={forecast,signature:signature(0,forecast)};
  env.FINNOR_LAB_WATCH=JSON.stringify([notice]);
  const check=(date:string)=>dueResearchReviews(tenantId,Date.parse(date),env)[0];
  expect(check("2027-04-30T09:59:59Z")).toBeUndefined();
  expect(check("2027-04-30T10:00:00Z")?.details.decision).toBe("compare_bottleneck");
  expect(check("2027-08-01")?.details.decision).toBe("prepare_interface_and_permission");
  expect(check("2028-02-01")?.details.decision).toBe("test_thesis_and_fallback");
  expect(check("2028-02-15")?.details.decision).toBe("await_reference");
  const resolution={forecastDigest:sha256(forecast),observedAt:"2028-02-14T00:00:00Z",eventOccurred:true,
    source:{document:sha256(10),level:"local_replay",publishedAt:"2028-02-13T00:00:00Z"}};
  for(const signer of [0,1]){
    env.FINNOR_LAB_WATCH=JSON.stringify([{...notice,resolution:{...resolution,signature:signature(signer,resolution)}}]);
    expect(check("2028-02-15")?.details.brier).toBe(signer===0?undefined:0.0625);
  }
  expect(dueResearchReviews(randomUUID(),Date.parse("2028-02-15"),env)).toEqual([]);
  forecast.expectedEvaluationMicros++;
  env.FINNOR_LAB_WATCH=JSON.stringify([{forecast,signature:signature(0,forecast)}]);
  expect(check("2027-05-01")?.details.decision).toBe("hold_budget");
});

it("keeps an operating improvement conditional on adoption, including losses at a failed rollout",()=>{
  expect(adoptionNet({successBps:7000,failureLoss:201},1000n,200n)).toBe(439n);
  expect(adoptionNet({successBps:0,failureLoss:540},1000000000000000000n,50n)).toBe(-590n);
});

it("keeps the same acquisition ranking under permutations and withdraws unfunded options",()=>{
  const request=opportunities();
  request.alternatives[6]!.cost.replication=50;
  const input={...request,alternatives:request.alternatives.map(q=>q.route!=="substitute"?q:{...q,
    funding:{committed:40,milestones:sha256(1),rights:sha256(2),failureOwner:"funder",legalReview:sha256(3),independentAcceptance:sha256(4)}})};
  for(let n=0; n<input.alternatives.length;n++){
    input.alternatives.push(input.alternatives.shift()!);
    const result=compareCapability(input,30);
    expect(result.winner).toBe("terms");
    expect(result.alternatives.find(a=>a.route==="substitute")?.reason).toBe("funding");
  }
});

it("transports only a countersigned numeric operand and applies it to reordered inputs",async()=>{
  const {planStudy}=await import("../../../packages/orchestration/src/centropy-lab/protocol");
  const {predictMargin}=await import("../../../packages/capability-evolution/src/search-process");
  const {vi}=await import("vitest");
  const keys=Array.from({length:4},()=>generateKeyPairSync("ed25519"));
  const pins=Object.fromEntries(["history","validation","replication","approval"].map((k,i)=>
    [k,keys[i]!.publicKey.export({type:"spki",format:"pem"}).toString()]));
  vi.stubEnv("FINNOR_LAB_VERIFIERS",JSON.stringify(pins));
  try{
    const scope={schema:"centropy.research.scope.v2",tenant:randomUUID(),work:randomUUID(),input:randomUUID(),owner:randomUUID(),
      company:randomUUID(),entity:"recipient",epoch:1,authority:8,generation:1,sources:[randomUUID(),randomUUID(),randomUUID()]};
    const source={mechanism:sha256(1),incentive:sha256(2),purpose:"routing",
      features:[{name:"mass",quantity:"weight",unit:"kg"},{name:"distance",quantity:"distance",unit:"km"}]};
    const eligibility={...source,features:[{...source.features[1]!,name:"trajet"},{...source.features[0]!,name:"poids"}]};
    const transfer={origin:sha256(6),rights:sha256(7),expiresAt:1200,source,
      program:{scale:1,terms:[[2,0,1],[-1,0,2]] as [number,number,number][]}};
    const signReview=()=>sign(null,Buffer.from(canonicalJson({purpose:"approval",scope,content:{transfer,eligibility}})),keys[3]!.privateKey).toString("base64url");
    const need=opportunities();
    need.alternatives[1]!.gross=5000;
    const history:Parameters<typeof planStudy>[0]={
      schema:"finnor.paired-costs.v2",stage:"history",signature:"",workInputId:scope.input,opportunity:"A",
      terms:{id:"route",unit:"USD",features:["trajet","poids"],volume:32,ticksPerUnit:1,fixedCost:0,materiality:1},
      measurements:{instrument:"a",operator:"b",rows:[],error:0},
      sample:{site:"a",acquiredAt:1,cohort:[],reference:"other",calibration:sha256(9),controls:[]},
      charter:{question:sha256(0),registeredAt:2,priorArt:[sha256(1)],rivals:[sha256(2),sha256(3)],prediction:sha256(4),
        falsifier:sha256(5),fallback:sha256(6),selection:sha256(7),validationRoster:sha256(10),replicationRoster:sha256(11),
        eligibility,transfer:{...transfer,reviewerSignature:signReview()},need:{...need,
          alternatives:need.alternatives.map((r,i)=>({...r,route:(["without","build","buy","partner","hire","terms","substitute","stop"] as const)[i]!,rights:"verified"}))}}};
    const result=planStudy(history,scope,10);
    if(result?.decision!=="study" || !result.prior)throw Error("transfer failed");
    expect(await predictMargin([[11,4],[3,4]],result.prior.program,null,Date.now()+1400)).toBe("-+");
    expect(planStudy(history,{...scope,owner:randomUUID()},10)).toBeNull();
    eligibility.incentive=sha256("changed");
    history.charter.transfer!.reviewerSignature=signReview();
    expect(planStudy(history,scope,10)).toBeNull();
  }finally{vi.unstubAllEnvs()}
});
