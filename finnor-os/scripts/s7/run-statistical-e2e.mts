/** Preauthored independent known-potential-outcome statistical system challenge.
 * Supplied resolution descriptors isolate inference; owner E2E separately owns
 * their authentication. Generated episodes cannot qualify field H2. */
import {strict as assert} from 'node:assert';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {ECONOMIC_COST_CATEGORIES} from '../../packages/shared-types/src/economic-attribution';
const output=resolve(process.env.FINNOR_S7_EVIDENCE_DIR??'../scope-7/scope-evidence/statistical-'+Date.now());await mkdir(output,{recursive:true});
const sources=['packages/epistemic-runtime/src/economic-attribution.ts','packages/shared-types/src/economic-attribution.ts','scripts/s7/run-statistical-e2e.mts','scripts/s7/economic-fixtures.mts'];
const snapshots=()=>Promise.all(sources.map(async path=>({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')})));
const before=await snapshots();const runtime=await import('../../packages/epistemic-runtime/src/economic-attribution');
const {economicFixture:fixture,profitTrial}=await import('./economic-fixtures.mjs');
const R=(id:string,owner='S2')=>({owner,id,version:'generated-source-v1',contentDigest:createHash('sha256').update(id).digest('hex')});
const results:any[]=[];function prng(seed:number){let x=seed>>>0;return()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return(x>>>0)/4294967296;};}
async function record(id:string,fn:()=>any){try{results.push({id,status:'PASS',observed:await fn()});}catch(error){results.push({id,status:'FAIL',error:String(error)});}await writeFile(join(output,'partial-results.json'),JSON.stringify({results,before,qualification:'INCOMPLETE_RUN_UNTIL_FINAL_SOURCE_FREEZE'},null,2));console.log(JSON.stringify({id,status:results.at(-1).status,error:results.at(-1).error}));}
const covered=(a:any,truth:number)=>a.contrasts[0]!.interval&&Number(a.contrasts[0]!.interval!.lower)<=truth&&Number(a.contrasts[0]!.interval.upper)>=truth;
function experiment(n: number, effect: number) {
    const base = fixture(n, effect, undefined, () => 1);
    const treatment = fixture(n, effect, undefined, () => 0);
    const prepared = runtime.prepareGeneratedEconomicTrials(base.input, treatment.input);
    const weights: number[] = base.input.estimand.clusters.map((cluster: { weight: string }) => Number(cluster.weight));
    const choices = Array.from({ length: n }, (_, index) => index % 2 === 0);
    let index = 0;
    const ordinary = runtime.assessEconomicAttribution(fixture(n, effect, undefined, () => choices[index++] ? 0 : 1).input);
    assert.deepEqual(prepared.evaluate(choices), ordinary.contrasts[0], 'A mixed trial must match the ordinary assessment');
    assert.deepEqual(prepared.population, ordinary.population);
    assert.equal(prepared.supportedHorizon, ordinary.supportedHorizon);
    return {
        truth: base.truth,
        population: prepared.population,
        supportedHorizon: prepared.supportedHorizon,
        evaluate(draw: boolean[]) {
            const contrast = prepared.evaluate(draw);
            const oracle = base.potential.reduce((total: number, row: { finnor: number; bau: number }, i: number) =>
                total + weights[i]! * (draw[i] ? row.finnor / .5 : -row.bau / .5), 0);
            const score = (Number(contrast.scoreInterval.lower) + Number(contrast.scoreInterval.upper)) / 2;
            assert.equal(contrast.identification, 'DESIGN_BASED_CONDITIONAL');
            assert(Math.abs(score - oracle) < 1e-9, 'Independent assignment-score oracle disagreed');
            const covered = Number(contrast.interval.lower) <= base.truth && Number(contrast.interval.upper) >= base.truth;
            return { contrast, score, oracle, covered };
        },
    };
}

for (const effect of [0, 30, -30]) await record('exact-256-assignments-effect-' + effect, () => {
    const trial = experiment(8, effect);
    if (effect === 0) {
        const control = fixture(8, 0, 0).input;
        const differentEvidence = fixture(8, 0, 255).input;
        differentEvidence.evidence[0].signatureVerified = false;
        assert.throws(() => runtime.prepareGeneratedEconomicTrials(control, differentEvidence), /GENERATED_TRIAL_FIXED_CONTEXT_MISMATCH/);
        const differentOwner = fixture(8, 0, 255).input;
        differentOwner.accounting[0].items[0].ownerBoundaryRef = R('other-owner', 'BUSINESS_OWNER');
        assert.throws(() => runtime.prepareGeneratedEconomicTrials(control, differentOwner), /GENERATED_TRIAL_ALTERNATIVE_MISMATCH/);
        assert.throws(() => trial.evaluate([true]), /GENERATED_TRIAL_POPULATION_MISMATCH/);
    }
    let coverage = 0, meanScore = 0;
    const rows = [];
    for (let mask = 0; mask < 256; mask++) {
        const draw = Array.from({ length: 8 }, (_, index) => ((mask >> index) & 1) === 1);
        const { contrast, score, oracle, covered } = trial.evaluate(draw);
        assert.equal(trial.population.excludedClusters, 0);
        assert.equal(trial.population.retainedClusters, 8);
        assert.equal(trial.supportedHorizon, 'H1');
        coverage += covered ? 1 : 0;
        meanScore += score;
        rows.push({ mask, interval: contrast.interval, truth: trial.truth, score, independentScore: oracle });
    }
    assert(Math.abs(meanScore / 256 - effect) < 1e-9);
    assert(coverage / 256 >= .95);
    return { coverage: coverage / 256, meanScore: meanScore / 256, exactAssignmentBias: meanScore / 256 - effect, assignments: 256, rows };
});
await record('observational-confounding-never-becomes-positive-credit',()=>{const f=fixture(8,0,255);f.input.estimand.assignment={kind:'OBSERVATIONAL_UNIDENTIFIED',protocolRef:{...f.input.estimand.assignment.protocolRef,id:'observational'},exposureMappingRef:f.input.estimand.assignment.exposureMappingRef,reasons:['TREATMENT_SELECTED_BY_HIDDEN_U']};f.input.assignments.forEach((a:any)=>a.protocolRef=f.input.estimand.assignment.protocolRef);const a=runtime.assessEconomicAttribution(f.input);assert.equal(a.contrasts[0]!.identification,'UNIDENTIFIED');assert(Number(a.contrasts[0]!.interval!.lower)<=0);return a;});
await record('informative-missingness-retains-adverse-cohort',()=>{const f=fixture(8,-30,15);f.input.accounting=f.input.accounting.slice(4);const a=runtime.assessEconomicAttribution(f.input);assert.equal(a.population.retainedClusters,8);assert(!a.completeCosts);assert(covered(a,f.truth));return a;});
await record('financial-conservation-independent-statement-oracle',()=>{const f=fixture(8,0,15),s=f.input.accounting[0],e=f.input.estimand;e.clusters[0].openingWealth='1000';const prototype=s.items[0];s.items=[['cash','CASH_OWNER','200','200'],['capital','ADDITIONAL_CAPITAL','50','50'],['equity','RESIDUAL_EQUITY','1100','1140'],['liability','EXTRA_LIABILITY','10','20'],['cost','COST_ONCE','15','25']].map(([canonicalId,destination,lower,upper])=>({...prototype,canonicalId,destination,sourceRef:R(canonicalId!,destination==='RESIDUAL_EQUITY'?'INDEPENDENT_VALUER':'FINANCIAL_SOURCE'),amount:{lower,upper},costCategory:destination==='COST_ONCE'?'INTERVENTION':null}));s.sourceTotals=s.items.map((v:any)=>({sourceRef:v.sourceRef,destination:v.destination,itemIds:[v.canonicalId],total:v.amount}));s.costCoverage[0].itemIds=['cost'];s.costCoverage[0].zeroCostEvidenceRef=null;s.valuations[0].itemId='equity';s.valuations[0].signedAssessmentRef=s.items[2].sourceRef;const refs:any[]=[];const add=(v:any)=>{if(v&&typeof v==='object'){if(v.owner&&v.contentDigest&&v.id)refs.push(v);for(const x of Object.values(v))add(x);}};add(s);for(const ref of refs)if(!f.input.evidence.some((v:any)=>v.ref.id===ref.id))f.input.evidence.push({...f.input.evidence[0],ref});const a=runtime.reconcileEconomicAccounting(e,s,f.input.evidence,f.input.tenantId);assert.deepEqual(a.wealth,{lower:'205',upper:'265'});s.items[0].amount={lower:'0',upper:'0'};s.items[2].amount={lower:'1300',upper:'1340'};s.sourceTotals=s.items.map((v:any)=>({sourceRef:v.sourceRef,destination:v.destination,itemIds:[v.canonicalId],total:v.amount}));const b=runtime.reconcileEconomicAccounting(e,s,f.input.evidence,f.input.tenantId);assert.deepEqual(b.wealth,a.wealth);return {distributed:a,retained:b,oracle:'independent frozen equation [205,265]'};});
await record('interacting-contingent-regime-is-not-additive-action-credit',()=>{const f=fixture(8,30,15);f.input.assignments.forEach((a:any,i:number)=>a.stages=[{stage:i%2?'OVERRIDDEN':'FAILED',ref:R('joint-stage-'+i,'S6')}]);const a=runtime.assessEconomicAttribution(f.input);assert(covered(a,f.truth));assert.equal(a.population.excludedClusters,0);assert.equal(a.aggregateCredit.actionCreditsIdentified,false);return {truth:f.truth,assessment:a,oracle:'Complete two-decision regime effect +30; within-cluster interaction retained, no individual action effect identified'};});
await record('unsupported-interference-and-horizon-forgery-cannot-earn-H2',()=>{const f=fixture(8,30,15);f.input.estimand.assumptions.find((a:any)=>a.id==='NO_BETWEEN_CLUSTER_INTERFERENCE').status='UNKNOWN';const a=runtime.assessEconomicAttribution(f.input);assert.equal(a.contrasts[0]!.identification,'UNIDENTIFIED');assert.equal(a.supportedHorizon,'H1');assert.equal(a.population.retainedClusters,8);return a;});
await record('registered-looks-wide-support-and-budget-refusals',()=>{const f=fixture(8,0,15);assert.throws(()=>runtime.assessEconomicAttribution({...f.input,lookAt:'2023-12-01T00:00:00.000Z'}),/UNREGISTERED_OR_EARLY_LOOK/);f.input.estimand.budgets.maximumInputBytes=1024;assert.throws(()=>runtime.assessEconomicAttribution(f.input),/INPUT_BUDGET_EXCEEDED/);return {unregisteredLookRefused:true,inputExhaustionRefused:true};});
await record('self-value-missing-cost-and-duplicate-items-do-not-become-wealth',()=>{const f=fixture(8,30,15);for(const v of f.input.evidence)if(v.ref.owner==='INDEPENDENT_VALUER')v.independent=false;let a=runtime.assessEconomicAttribution(f.input);assert(a.accounting.every((v:any)=>v.wealth===null));assert.equal(a.supportedHorizon,'H1');const g=fixture(8,30,15);g.input.accounting[0].costCoverage=g.input.accounting[0].costCoverage.filter((c:any)=>c.category!=='HUMAN');a=runtime.assessEconomicAttribution(g.input);assert.equal(a.completeCosts,false);assert.equal(a.accounting[0]!.wealth,null);const h=fixture(8,30,15);h.input.accounting[0].items.push(structuredClone(h.input.accounting[0].items[0]));assert.throws(()=>runtime.assessEconomicAttribution(h.input),/DUPLICATE_ECONOMIC_ITEM/);return {selfValuationMissing:true,missingHumanCostPropagates:true,duplicateRefused:true};});
await record('registered-medium-population-compute-domain',()=>{const seed=2026100403,f=fixture(256,30,undefined,prng(seed)),start=performance.now(),a=runtime.assessEconomicAttribution(f.input),elapsedMs=performance.now()-start;assert.equal(a.population.retainedClusters,256);assert(covered(a,f.truth));assert(elapsedMs<=f.input.estimand.budgets.maximumElapsedMs);return {seed,clusters:256,elapsedMs,inputBytes:Buffer.byteLength(JSON.stringify(f.input)),rss:process.memoryUsage().rss,interval:a.contrasts[0]!.interval,qualification:'ONE_BOUNDED_GENERATED_LOAD_CASE_NOT_SYSTEM_REACH_GATE'};});
for (const n of [24, 64]) for (const effect of [0, 30, -30]) await record('monte-carlo-' + n + '-' + effect, () => {
    const seed = n === 24 ? 2026100401 : 2026100402, random = prng(seed);
    const trial = experiment(n, effect);
    let coverage = 0, positiveCredit = 0, width = 0, scoreTotal = 0;
    const trials = 2000;
    for (let t = 0; t < trials; t++) {
        const draw = Array.from({ length: n }, () => random() < .5);
        const { contrast, score, covered } = trial.evaluate(draw);
        scoreTotal += score;
        coverage += covered ? 1 : 0;
        positiveCredit += Number(contrast.interval.lower) > 0 ? 1 : 0;
        width += Number(contrast.interval.upper) - Number(contrast.interval.lower);
    }
    const p = coverage / trials;
    const clopperPearson = coverage === trials ? {
        lower: Math.pow(.025, 1 / trials), upper: 1,
        method: 'EXACT_BINOMIAL_INVERSION_ALL_SUCCESSES_TWO_SIDED_95', numeric: 'IEEE754_DISPLAY_OF_CLOSED_FORM_0.025_POW_1_OVER_N',
    } : null;
    const r = Math.sqrt(Math.log(40) / (2 * trials));
    assert(p - r >= .93);
    if (clopperPearson) assert(clopperPearson.lower >= .93);
    return { seed, n, effect, trials, coverage: p, clopperPearson95: clopperPearson,
        monteCarlo95: { lower: Math.max(0, p - r), upper: Math.min(1, p + r), method: 'HOEFFDING_BINOMIAL_CONSERVATIVE' },
        meanScore: scoreTotal / trials, empiricalBias: scoreTotal / trials - effect, biasMonteCarlo95Radius: 400 * r,
        averageWidth: width / trials, positiveCreditRate: positiveCredit / trials,
        truth: 'withheld generated potential outcomes; no field evidence' };
});
await record('V1-simultaneous-ceiling-and-weight-concentration',()=>{
    const e=fixture(2,0,1).input.estimand;
    assert.equal(runtime.assessBenchmarkFeasibility(runtime.parseOutcomeEstimand(e)).reason,'REQUIRED_REGIMES_ABSENT');
    const roles=['PINNED_CURRENT_FINNOR','FRONTIER_SPECIALIST','MUSE','DOTS','EXPERT_PE'];
    e.controllers.push(...roles.map(role=>({...e.controllers[1],role,id:role})));
    e.assignment.probabilities=Object.fromEntries(e.controllers.map((c:{id:string})=>[c.id,c.id==='bau'?'0.16':'0.14']));
    e.clusters=Array.from({length:4096},(_,i)=>({...e.clusters[0],id:String(i),weight:'0.000244140625',
        sourceManifestRef:R('manifest-'+i,'FINANCIAL_SOURCE')}));
    const check=()=>runtime.assessBenchmarkFeasibility(runtime.parseOutcomeEstimand(e));
    const observational={...e,assignment:{kind:'OBSERVATIONAL_UNIDENTIFIED',reasons:['selection'],
        protocolRef:e.assignment.protocolRef,exposureMappingRef:e.assignment.exposureMappingRef}};
    assert.equal(runtime.assessBenchmarkFeasibility(runtime.parseOutcomeEstimand(observational)).reason,'UNIDENTIFIED_ASSIGNMENT');
    const equal=check(), oracle=Math.sqrt(4096/(8*Math.log(240)));
    assert.equal(equal.status,'IMPOSSIBLE');
    assert(Number(equal.conservativeMultipleUpper)>=oracle && Number(equal.conservativeMultipleUpper)-oracle<1e-12);
    const p=e.clusters[0];
    p.weight='0.999999995905';
    for(const c of e.clusters.slice(1)) c.weight='0.000000000001';
    const concentrated=check();
    assert.equal(concentrated.designMultipleUpper,'1');
    e.analysis.registeredLooks.push('2023-12-01T00:00:00.000Z');
    e.outcomeAccessNotBefore=e.analysis.registeredLooks[1];
    assert(Number(check().conservativeMultipleUpper)<oracle);
    for (const c of e.clusters) c.wealthSupport={lower:'0',upper:'0'};
    assert.equal(check().reason,'NO_POSITIVE_SUPPORT');
    return {equal,concentrated,oracle};
});
const gains=[0,8700,-110,38,17,42,7];
const evaluate=(f:ReturnType<typeof profitTrial>)=>{
    const result=runtime.reviewProfitBenchmarkV2(f.trial,f.assignment,f.close,f.pages);
    const simultaneous=result.intervals.every((v,i)=>BigInt(v.lowerMinor)<=f.truth[i]! && BigInt(v.upperMinor)>=f.truth[i]!);
    assert.equal(result.claimGranted,false);
    assert.equal(result.promotionGranted,false);
    return {result,truthMinor:f.truth.map(String),simultaneous};
};
await record('V2-same-random-draws-frozen-predictions-vs-unadjusted',()=>{
    const seed=28647,n=81920;
    const start=performance.now();
    // Frozen imperfect predictors. The two designs use identical draws.
    const f=profitTrial(n,gains,[0,8600,-90,35,10,40,19],seed);
    const measured=evaluate(f);
    assert(measured.simultaneous);
    assert.equal(measured.result.numerical100x,'PASS');
    assert.equal(measured.result.absoluteTarget,'FAIL');
    assert.equal(measured.result.commercialTenPercent,'PASS');
    assert.equal(measured.result.strongestUpper.controller,'regime-5');
    assert.equal(measured.result.retained,n);
    assert(measured.result.bytes>8*1024*1024);
    assert.equal(measured.result.productivity100x,'PASS');
    const reopened=evaluate({...f,close:{...f.close,noUnresolvedCorrections:false}});
    assert.equal(reopened.result.numerical100x,'INCONCLUSIVE');
    assert.deepEqual(reopened.result.problems,['REOPEN_CLOSE']);
    const removed=evaluate({...f, close:{...f.close,gates:f.close.gates.filter(g=>g.regime!==measured.result.strongestUpper.controller)}});
    assert.equal(removed.result.numerical100x,'INCONCLUSIVE');
    assert.equal(removed.result.commercialTenPercent,'PASS');
    const immaterial={...f.trial,materialMinor:String(n*100)};
    const reassigned={...f.assignment,trialDigest:runtime.economicHash(immaterial)};
    const insufficient=evaluate({...f,trial:immaterial,assignment:reassigned,
        close:{...f.close,drawDigest:runtime.economicHash(reassigned)}});
    assert.equal(insufficient.result.material,false);
    assert.equal(insufficient.result.numerical100x,'INCONCLUSIVE');
    const costly=evaluate({...f,close:{...f.close,gates:f.close.gates.map((g,i)=>i===1 ?
      {...g,loadedSpendMinor:String(1000*n)}:g)}});
    assert.equal(costly.result.numerical100x,'PASS');
    assert.equal(costly.result.productivity100x,'FAIL');
    const unadjusted=evaluate(profitTrial(n,gains,gains.map(()=>0),seed));
    assert.equal(unadjusted.result.numerical100x,'INCONCLUSIVE');
    assert(unadjusted.simultaneous);
    assert(Number(unadjusted.result.intervals[1]!.radiusMinor)>Number(measured.result.intervals[1]!.radiusMinor));
    return {seed,measured,unadjusted,reopened:reopened.result.problems,removed:removed.result.problems,highCost:costly.result.productivity100x,elapsedMs:performance.now()-start};
});
await record('V2-known-truth-family-calibration',()=>{
    // Both sides of 100, null, negative rivals and concentrated weights.
    const families=[[0,0,0,0,0,0,0],[0,4199,-2,20,42,7,5],[0,4201,8,3,42,3,10],[0,900,-110,-40,-70,-100,-30]];
    return families.map((g,j)=>{
        let covered=0,passes=0;
        const trials=80,n=512;
        for(let i=0;i<trials;i++) {
            const observed=evaluate(profitTrial(n,g,g,175931+i*371+j,(p,o)=>{
                if (i%10===0 && o===0) p.enrollment[0]![2]='100000000000000000001';
            }));
            if(observed.simultaneous) covered++;
            if(observed.result.numerical100x==='PASS') passes++;
        }
        assert(covered/trials>=.95);
        assert.equal(passes,0);
        return {gains:g,covered,trials,passes,n};
    });
});
await record('V2-negative-and-reopened-controls',()=>{
    const losses=[0,-500,50,100,600,150,750];
    const adverse=evaluate(profitTrial(4096,losses,losses,9343));
    assert.equal(adverse.result.numerical100x,'FAIL');
    assert(adverse.simultaneous);
    const small=profitTrial(256,gains,gains,73423);
    const short=structuredClone(small);
    short.close.operations[1].pop();
    assert(evaluate(short).result.problems.includes('OPERATIONAL_WINDOW_UNVERIFIED'));
    const alias=structuredClone(small);
    alias.trial.institutions[1]=alias.trial.institutions[0];
    alias.assignment.trialDigest=runtime.economicHash(alias.trial);
    alias.close.drawDigest=runtime.economicHash(alias.assignment);
    assert.throws(()=>evaluate(alias),/DUPLICATE_V2_INSTITUTION/);
    const repeated=structuredClone(small);
    repeated.trial.looks.push('2023-04-01T00:00:00.000Z');
    repeated.assignment.trialDigest=runtime.economicHash(repeated.trial);
    repeated.close.drawDigest=runtime.economicHash(repeated.assignment);
    assert(BigInt(evaluate(repeated).result.intervals[1]!.radiusMinor)>BigInt(evaluate(small).result.intervals[1]!.radiusMinor));
    assert.equal(evaluate(small).result.powerAtForecast,'INSUFFICIENT_POWER_AT_FORECAST');
    const incomplete=profitTrial(512,gains,gains,245,(page,i)=>{ if(i===0) page.outcomes[0]![3]=null; });
    const uncertain=evaluate(incomplete);
    assert.equal(uncertain.result.missing,1);
    const costGap=structuredClone(small);
    costGap.close.gates[1]!.completeCosts=false;
    assert(evaluate(costGap).result.absoluteProblems.includes('UNQUALIFIED_REGIME'));
    assert.equal(uncertain.result.retained,512);
    assert(uncertain.simultaneous);
    const held=[];
    for(const flag of ['independentClusters','noInterference','disjointClaims','noUnresolvedCorrections','fullPeriodAndTail'] as const){
        const c=structuredClone(small); c.close[flag]=false;
        const result=evaluate(c).result;
        assert(result.problems.length && result.numerical100x==='INCONCLUSIVE');
        held.push(...result.problems);
    }
    const incompleteGate=structuredClone(small);
    incompleteGate.close.gates.splice(5,1);
    assert(evaluate(incompleteGate).result.problems.includes('INCOMPLETE_GATES'));
    for(const key of ['enrollment','assignments','outcomes'] as const) {
        const c=structuredClone(small); c.pages[0]![key].reverse();
        assert.throws(()=>evaluate(c),/V2_MANIFEST_MISMATCH/);
        assert.throws(()=>evaluate(profitTrial(512,gains,gains,12,(page,offset)=>{
            if(offset) page[key][0]![key==='outcomes'?2:1]=key==='enrollment'?'cause-0000000':key==='assignments'?'draw-0000000':'statement-0000000';
        })),/V2_DUPLICATE_OR_UNMATCHED_CLUSTER/);
    }
    assert.throws(()=>evaluate({...small,pages:[]}),/V2_POPULATION_INCOMPLETE/);
    assert.throws(()=>evaluate({...small,close:{...small.close,look:small.trial.start}}),/V2_PROSPECTIVE_CUT_MISMATCH/);
    return {adverse,uncertain,held};
});
const after=await snapshots(),unchanged=JSON.stringify(before)===JSON.stringify(after);await writeFile(join(output,'results.json'),JSON.stringify({results,before,after,sourcesUnchanged:unchanged,resources:process.resourceUsage(),node:process.version,qualification:'GENERATED_KNOWN_EFFECT_DESIGN_CONDITIONAL_INFERENCE_ONLY',rerun:'FINNOR_S7_EVIDENCE_DIR=<new-dir> node --import=tsx scripts/s7/run-statistical-e2e.mts'},null,2)+'\n');process.exitCode=results.some(v=>v.status==='FAIL')||!unchanged?1:0;
