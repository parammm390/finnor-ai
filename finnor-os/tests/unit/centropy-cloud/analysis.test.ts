import { it, expect } from "vitest";
import { rankMatchedTrials } from "../../../scripts/centropy-cloud/matched-trials";
import { Assessment, Pricebook, policyKeys, project } from "../../../packages/orchestration/src/centropy-cloud/inputs";
import { randomUUID } from "node:crypto";

const input = {id:"choice",period:"period",slots:1,contribution:"10"};
const digest = "sha256:"+"a".repeat(64);
const method = {id:"method",kind:"stronger_model",evidenceKey:"source",outcomes:[{id:"obs",probability:"1",facts:["status"]}],
  elapsedMs:{queue:1,coldStart:1,reconstruction:0,switching:0,run:2,retry:1,verification:0,review:0},
  costs:{fee:"0.001",delay:"0",displacement:"0",verification:"0"},
  demand:{capability:"logic",inputTokens:12,outputTokens:2}};
function fixture() {
  const tenantId=randomUUID();
  const data=Assessment.parse({schema:"centropy.compute.assessment.v1",purpose:"mission_investigation",
    scope:{tenantId,principalId:randomUUID(),workId:randomUUID(),workInputId:randomUUID(),objectiveLoopId:randomUUID(),
      companyId:randomUUID(),reportingEntityId:"reporting",revision:1,generation:1,policyEpoch:1,sourceDigest:digest},
    issuedAt:1,expiresAt:600,unit:"USD",knownFacts:[],observedKeys:[],capacity:[{period:"period",available:1}],
    opportunities:[{id:"opportunity",choices:[input]}],measurements:[method]});
  const m={provider:"primary",model:"a",capabilities:["logic"],maxInput:12,maxOutput:4,readyUntil:550,
    inputRate:50001,outputRate:100000,fixedMicros:1};
  const prices=Pricebook.parse({schema:"centropy.compute.prices.v1",revision:"prices",validFrom:1,expiresAt:599,
    models:[{...m,provider:"alternative",fixedMicros:3},m]});
  const keys=new Set(prices.models.flatMap(policyKeys));
  return {data,prices,keys};
}

it("bounds total input and output with integer prices, then switches only to a qualified available route",()=>{
  const {data,prices,keys}=fixture();
  const quote=()=>project(data,prices,keys,10,4,14);
  expect(quote()?.models.get("method")).toMatchObject({provider:"primary",upperMicros:2});
  expect(quote()?.frontier.routes[0]?.costs.fee).toBe("0.001002");
  keys.delete("model-provider:primary");
  expect(quote()?.models.get("method")).toMatchObject({provider:"alternative",upperMicros:4});
  expect(project(data,prices,keys,10,3,14)).toBeNull();
  expect(project(data,prices,keys,10,4,13)).toBeNull();
  expect(project(data,prices,keys,545,4,14)).toBeNull();
  prices.models[0]!.capabilities=["other"];
  expect(quote()).toBeNull();
});

it("cannot purchase grants or inject executable instructions through malformed forecasts",()=>{
  const {data,prices,keys}=fixture();
  data.measurements.unshift({...method,id:"untrusted",currentRights:["admin"],url:"localhost"});
  expect(project(data,prices,keys,10,4,50)?.frontier.routes.map(x=>x.id)).toEqual(["method"]);
  expect(Assessment.safeParse({...data,selected:"untrusted"}).success).toBe(false);
  expect(Assessment.safeParse({...data,currentRights:["untrusted"]}).success).toBe(false);
  const {demand:_,...read}=method;
  data.measurements.push({...read,id:"read",kind:"query",costs:{...method.costs,fee:"0"}});
  const ready=project(data,null,new Set(),10,0,0,true);
  expect(ready?.frontier.routes.map(x=>x.id)).toEqual(["read"]);
  expect(ready?.frontier.currentRights).toEqual([]);
});

it("preserves price ordering over unseen model identities, price schedules and input sizes",()=>{
  for(let n=1;n<=85;n++){
    const {data,prices}=fixture();
    const rate=n*31003;
    data.measurements=[{...method,demand:{...method.demand,inputTokens:n}}];
    prices.models=prices.models.map((m,index)=>({...m,provider:randomUUID(),maxInput:n,inputRate:rate,
      fixedMicros:index===n%2 ? 0:100}));
    const keys=new Set(prices.models.flatMap(policyKeys));
    const quote=()=>project(data,prices,keys,10,10000,n+2)?.models.get("method");
    const model=quote();
    expect(model?.upperMicros).toBe(Math.ceil((n*rate+200000)/1000000));
    prices.models.reverse();
    expect(quote()).toEqual(model);
  }
});

const arm=(loss:string)=>({caseId:"case",preconditionsDigest:digest,lostContributionMicros:loss,executionMicros:"1",
  recurringMicros:"0",verifiedBy:"observer",receipt:randomUUID(),outcome:"failed"});
const change=(id:string,effortMinutes:number,benefit:string)=>({id,builder:"builder",effortMinutes,oneTimeCostMicros:"2",
  pairs:[{with:arm("1"),without:arm(benefit)}]});
it("compares recovered loss per scarce minute while retaining adverse outcomes and exact large amounts",()=>{
  const result=rankMatchedTrials({unit:"USD",window:"fixed",eligibleCases:["case"],
    changes:[change("slow",10,"100"),change("fast",1,"19"),change("loss",1,"0"),change("big",1,"9007199254740995")]});
  expect(result.changes.map(x=>x.id)).toEqual(["big","fast","slow","loss"]);
  expect(result.changes[0]?.netMicros).toBe("9007199254740992");
  expect(result.changes.at(-1)).toMatchObject({positive:false,harms:1});
});
it("refuses unmatched, self-judged or incomplete trial populations",()=>{
  const x=change("feature",1,"9");
  const data={unit:"USD",window:"one",eligibleCases:["case"],changes:[x]};
  expect(()=>rankMatchedTrials({...data,eligibleCases:["case","omitted"]})).toThrow("INCOMPLETE_POPULATION");
  x.pairs[0]!.with.verifiedBy="builder";
  expect(()=>rankMatchedTrials(data)).toThrow("NON_INDEPENDENT_RECEIPT");
  x.pairs[0]!.with.preconditionsDigest="sha256:"+"b".repeat(64);
  expect(()=>rankMatchedTrials(data)).toThrow("UNMATCHED_CASE");
});
