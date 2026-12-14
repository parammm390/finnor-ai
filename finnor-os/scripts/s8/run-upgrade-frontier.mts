/** New release; retained evidence emitted by the original S6 process. SHADOW ONLY. */
import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {rejectUnconfirmedDeliveries} from './guard-delivery-controls.mjs';
import {startGuardLossProbe} from './guard-lost-reply.mjs';
import {observeRetainedS5} from './assess-retained-s5.mjs';
import {access,readFile, writeFile, mkdir} from 'node:fs/promises';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
import {resolve} from 'node:path';
import {createEconomicLedger} from '../s7/ledger-fixture.mjs';
import {createCapabilityLifecycle} from './lifecycle-fixture.mjs';
import {admitGeneratedLifecycleControl} from './generated-admission-fixture.mjs';
import {canonical, referencePreimageDigest} from '../../packages/governed-execution/src/protocol';
import {requiredCapabilitySourcePaths} from '../../packages/capability-evolution/src/source-closure';
import {byteDigest,digest,makeRef,type CapabilityRevision,type CapabilityRevisionBody} from '../../packages/capability-evolution/src/contracts';
import {corpusDigest, type RetainedCut} from '../../packages/capability-evolution/src/upgrade-frontier';

const here=process.cwd(), original=resolve(process.env.FINNOR_S8_ORIGINAL_OS_ROOT ?? here);
const directory=process.env.FINNOR_S8_EVIDENCE_DIR;
if (!directory) throw Error('FINNOR_S8_EVIDENCE_DIR_REQUIRED');
await mkdir(directory,{recursive:true,mode:0o700});
const fixture=JSON.parse(gunzipSync(await readFile(new URL('./fixtures/retained-allocation-choice.json.gz',import.meta.url))).toString('utf8'));
const path=resolve(directory,'results.json'), tenant=fixture.problem.tenantId, principal=fixture.problem.principalId,
    evaluator=randomUUID(), promoter=randomUUID(), rightsRef=fixture.problem.mandate.rightsRef;
const rev=(root:string)=>execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const cases:any[]=[];
const output:any={schema:'finnor.s8.retained-upgrade-e2e.v1',status:'RUNNING',retainedNativeFixture:{source:fixture.sourceCut,upstreamEvidenceDigest:fixture.upstreamEvidenceDigest,oracleSourceSha256:fixture.oracleSourceSha256,registeredCase:fixture.registeredCase},node:process.version,original:rev(original),challenger:rev(here),cases,
    scope:'Disposable loopback S6/S8, real signatures, retained canonical and native-UTF8 artifacts, generated independent-role allocation admission control. No field authority, profit, or ratio.'};
const save=()=>writeFile(path,JSON.stringify(output,null,2)+'\n',{mode:0o600});
const record=async(id:string,run:()=>Promise<unknown>)=>{const value=await run(); cases.push({id,status:'PASS',value}); await save();};
await save();
process.chdir(original);
let ledger:Awaited<ReturnType<typeof createEconomicLedger>>;
try { ledger=await createEconomicLedger(tenant,principal,evaluator,{capabilityLifecycle:true,financialPrincipal:evaluator,rightsRef}); }
finally { process.chdir(here); }
let lossProbe:Awaited<ReturnType<typeof startGuardLossProbe>>|undefined;
let service:Awaited<ReturnType<typeof createCapabilityLifecycle>>|undefined;
try {
 const publish=async(caseId:string,content:any,native=false):Promise<RetainedCut>=>{
    const basis=native?{digestEncoding:'NATIVE_UTF8_SHA256_V1' as const}:{};
    const original={owner:'S7',id:'retained-fixture:'+caseId,version:'historical-v1',contentDigest:referencePreimageDigest({content,...basis}),...basis};
    const r=await ledger.publish({...original,content});
    return {caseId,original,principalId:principal,receiptDigest:digest(r.body.receipt)};
 };
 const legacyFile=process.env.FINNOR_S8_LEGACY_EVIDENCE_FILE;
 const nativeInput=legacyFile?await readFile(legacyFile,'utf8'):'{ "amount": 100.00, "at": "2003-02-01T00:00:00.000Z", "currency": "USD" }\n';
 const oldest=await publish('oldest-retained-fixture',JSON.parse(nativeInput));
 const raw=await publish('retained-raw-evidence',nativeInput,true);
 assert.notEqual(oldest.original.contentDigest,raw.original.contentDigest);
 const scope={tenantId:tenant,principalId:principal,rightsRef};
 const {ref:problemRef,...problemBody}=fixture.problem;
 assert.equal(referencePreimageDigest({content:problemBody}),problemRef.contentDigest);
 const pres=await ledger.publish({...problemRef,content:problemBody});
 const expected={schema:'finnor.s8.retained-choice-oracle.v1',...scope,problemRef,expected:fixture.expected};
 const oracleRef={owner:'INDEPENDENT_VALUER',id:'exact-choice:'+digest(expected),version:'fixture-s5-fraction-v1',contentDigest:digest(expected)};
 const ores=await ledger.publish({...oracleRef,content:expected});
 const choiceCut:RetainedCut={caseId:'original-covenant-and-finite-choice',original:problemRef,principalId:principal,receiptDigest:digest(pres.body.receipt),
   choiceOracle:{original:oracleRef,principalId:evaluator,receiptDigest:digest(ores.body.receipt)}};
 const firstCut=[oldest,raw,choiceCut];
 const pins=await Promise.all([...new Set(requiredCapabilitySourcePaths)].map(async path=>({path,sha256:byteDigest(await readFile(path))})));
 output.sourceDigests=Object.fromEntries(pins.filter(p=>p.path.endsWith('upgrade-frontier.ts')||p.path.endsWith('/lifecycle.ts')||p.path.endsWith('/protocol.ts')).map(p=>[p.path.slice(here.length+1),p.sha256]));
 for(const file of ['packages/capability-evolution/src/upgrade-frontier-guard.mts','scripts/s8/assess-retained-s5.mts',
    'scripts/s8/run-upgrade-frontier.mts','scripts/s8/guard-delivery-controls.mts','scripts/s8/guard-lost-reply.mts','scripts/s8/fixtures/retained-allocation-choice.json.gz','scripts/s5/reference.py','package-lock.json'])
    output.sourceDigests[file]=byteDigest(await readFile(file));
 output.disposableS6PublicKey=ledger.publicKey;
 output.legacyArtifact={rawSha256:byteDigest(nativeInput),canonicalDigest:oldest.original.contentDigest,originalLedgerRelease:ledger.release.releaseId,provided:!!legacyFile};
 service=await createCapabilityLifecycle({tenant,principal,evaluator,promoter,rightsRef,sourcePins:pins,upgradeFrontier:{
    schema:'finnor.s8.retained-upgrade-policy.v1',issuers:[{owner:'S7',principalId:principal},{owner:'S5',principalId:principal},{owner:'INDEPENDENT_VALUER',principalId:evaluator}],initialCuts:firstCut,maxCuts:12}});
 await record('unsupported-protected-event-owner-refuses-before-opening-any-journal',async()=>{
     const proposed=await createCapabilityLifecycle({tenant,principal,evaluator,promoter,rightsRef,sourcePins:pins,
        protectedEvents:{contract:'S8_CAPABILITY_EVENTS_V1',maxRecoveryEvents:64},upgradeFrontier:service!.policy.upgradeFrontier});
     try {
        await assert.rejects(proposed.start(),/S8_PROTECTED_UPGRADE_FRONTIER_UNQUALIFIED/);
        await assert.rejects(access(resolve(proposed.root,'journal')),{code:'ENOENT'});
     } finally {await proposed.stop();}
     return {status:'REFUSED_BEFORE_ANY_LOCAL_OR_PROTECTED_JOURNAL_WRITE'};
 });
 const s=service, command=async(actor:string,operation:string,body:any,requestId=operation+':'+randomUUID())=>{
    const r=await fetch(s.endpoint()+'/command',{method:'POST',headers:{authorization:'Bearer '+s.tokens[actor],'content-type':'application/json'},
      body:canonical({operation,requestId,body}),signal:AbortSignal.timeout(20000),redirect:'error'});
    return {status:r.status,body:await r.json() as any};
 };
 const relay=await startGuardLossProbe(s.endpoint,s.tokens.promoter!); lossProbe=relay;
 const restart=async()=>{await s.stop();await s.start();};
 const ok=(r:any)=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
 const expect=(r:any,code:string)=>{assert.notEqual(r.status,200);assert.equal(r.body.code,code,JSON.stringify(r)); return {status:r.status,code:r.body.code};};
 const read=async()=>ok(await command('reader','READ',{}));
 const published=async(owner:string,id:string,content:any)=>{const ref={owner,id,version:'frozen-fixture-v1',contentDigest:digest(content)};await ledger.publish({...ref,content});return ref;};
 const experience=await published('S7','history:'+randomUUID(),{knowledgeAt:new Date(Date.now()-20000).toISOString(),outcome:'RETAINED_GENERATED_CASES_ONLY'});
 const allocation=await published('S5','allocation:'+randomUUID(),{schema:'finnor.allocation-certificate.v1',tenantId:tenant,principalId:principal,validUntil:s.until,qualification:'FIXTURE_ONLY_NOT_FINANCIAL_AUTHORITY'});
 function makeRevision(algorithm:'ENUMERATE_EXACT'|'BRANCH_BOUND_EXACT',parents:CapabilityRevision[],wave:string):CapabilityRevision {
    const b:CapabilityRevisionBody={schema:'finnor.capability-revision.v1',tenantId:tenant,principalId:principal,episodeId:'retained-frontier:'+wave,parents:parents.map(p=>p.ref),owningInterface:'s5-joint-finite-v1',payload:{schema:'finnor.s8.allocation-method.v1',algorithm,order:'VALUE_IMPACT',incumbent:'EMPTY_THEN_SEARCH',maxPolicies:8,maximumNodes:511},dependencies:pins,runtime:{node:process.version,platform:process.platform,architecture:process.arch},experience:{refs:[experience],knowledgeCut:new Date().toISOString(),trainingCompanies:['training'],dependenceGroups:['training'],qualification:'AUTHENTICATED_OWNER_HISTORY_NO_CAUSAL_REWARD_ASSUMED'},intendedImprovement:'Exercise registered bounded upgrade; not an external method-gain claim.',domain:{owner:'S5',interface:'s5-joint-finite-v1',maxPolicies:8,maxPeriods:8,maxScenarios:8,strata:['coupled','prior-regime'],rightsRef,validAfter:s.after,validUntil:s.until},envelope:{maxAttempts:8,maxNodes:511,maxWallMs:30000,maxHumanSeconds:900,maxCost:10,maxDecisionLoss:5,maxUses:20},proposedAt:new Date().toISOString()};
    return {...b,ref:makeRef('capability-revision',b)};
 }
 async function qualify(r:CapabilityRevision,prior:CapabilityRevision|null,intercept?:(op:string,body:any)=>Promise<void>) {
    ok(await command('proposer','PROPOSE',r));
    ok(await command('proposer','ATTEMPT',{revisionRef:r.ref,kind:'SEARCH',status:'SUCCEEDED',reservedCost:1,actualCost:1,allocationRef:allocation,modelIdentity:null,modelComputeRef:null,outputDigest:digest(r.payload),error:null}));
    const state=await read(), attempts=state.attempts.filter((a:any)=>a.episodeId===r.episodeId), refs=[];
    const costBody={schema:'finnor.s8.independent-attempt-cost.v1',tenantId:tenant,episodeId:r.episodeId,currency:'USD',attemptId:attempts[0].attemptId,amount:[1,1],basis:'REGISTERED_GENERATIVE_MODEL',knowledgeAt:new Date().toISOString()};
    refs.push(await published('FINANCIAL_SOURCE','attempt-cost:'+digest(costBody),costBody));
    for(const category of ['search','training','evaluation','human','computeData','integration','maintenance','recovery','deployment']){
        const body={schema:'finnor.s8.independent-lifecycle-cost.v1',tenantId:tenant,episodeId:r.episodeId,currency:'USD',category,amount:category==='search'?[1,1]:[0,0],basis:'REGISTERED_GENERATIVE_MODEL',knowledgeAt:new Date().toISOString()};
        refs.push(await published('FINANCIAL_SOURCE','lifecycle-cost:'+digest(body),body));
    }
    let registrationRef:any;
    await admitGeneratedLifecycleControl({revision:r,wave:r.episodeId,service:s,attempts,costRefs:refs,searchCost:1,
        command:async(actor,op,body)=>{
          await intercept?.(op,body);
          if(op==='EVALUATE'){
            const paired=await observeRetainedS5({cut:choiceCut,corpusDigest:state.upgradeFrontier.corpusDigest,registrationRef,candidate:r,incumbent:prior});
            // Negative control: a signed favorable aggregate cannot mask a false
            // observed choice for a retained case. The real result is still intact.
            const wrong={...paired,candidate:{...paired.candidate,choice:{...paired.candidate.choice,objective:'999'}}};
            const wrongRef=await published('INDEPENDENT_VALUER','wrong-choice:'+digest(wrong),wrong);
            expect(await command(actor,op,s.signed({...body.body,retainedChoiceReceipts:[wrongRef]},'evaluator')),'S8_FRONTIER_RETAINED_CHOICE_REGRESSED');
            const observed=await published('INDEPENDENT_VALUER','paired-choice:'+digest(paired),paired);
            body=s.signed({...body.body,retainedChoiceReceipts:[observed]},'evaluator');
          }
          const answer=await command(actor,op,body);if(op==='REGISTER')registrationRef=answer.body.ref;return answer;
        },
        frontier:{generation:state.generation,predecessor:prior,corpusDigest:state.upgradeFrontier.corpusDigest}});
 }
 const activate=(r:CapabilityRevision,generation:number,prior:CapabilityRevision|null)=>command('promoter','ACTIVATE',s.signed({revisionRef:r.ref,expectedGeneration:generation,
    predecessorRef:prior?.ref??null,mode:'SHADOW',maxDecisionLoss:0,maxCost:10,maxUses:20,validUntil:s.until,evidenceRefs:[]},'promoter'));
 const revoke=(r:CapabilityRevision,generation:number,prior:CapabilityRevision|null)=>command('promoter','REVOKE',s.signed({revisionRef:r.ref,expectedGeneration:generation,
    predecessorRef:prior?.ref??null,reason:'RETAINED_PUBLIC_ADVERSE_FIXTURE_ONLY'},'promoter'));
 const add=(cut:RetainedCut,expectedCorpus:string,role='evaluator')=>command(role,'RETAIN_FRONTIER_CUT',s.signed({schema:'finnor.s8.retain-failure-cut.v1',...scope,expectedCorpus,cut},'evaluator'));
 await s.start();
 const componentFile=process.env.FINNOR_S8_COMPONENT_ONLY_INPUT;
 if(componentFile) await record('external-component-result-is-not-signed-matched-admission',async()=>{
    const file=await readFile(componentFile);
    const components=JSON.parse(file.toString());
    // Even signed by the correct local evaluating role, a component observation
    // is not the native registered, matched outcome + cost + independent oracle.
    const rejected=expect(await command('evaluator','EVALUATE',s.signed(components,'evaluator')),'S8_SCHEMA_INVALID');
    assert.equal((await read()).active,null);
    return {sha256:byteDigest(file),rejected};
 });
 const a=makeRevision('ENUMERATE_EXACT',[],'a');
 await record('oldest-original-canonical-and-native-receipts-on-first-shadow',async()=>{
    await qualify(a,null); const decision=ok(await activate(a,0,null)); assert.equal(decision.matched.retained.corpusDigest,corpusDigest(firstCut));
    assert.deepEqual(decision.matched.retained.verified.map((r:any)=>r.receiptDigest),firstCut.map(r=>r.receiptDigest)); return decision.matched;
 });
 const b=makeRevision('BRANCH_BOUND_EXACT',[a],'b');
 const stale=makeRevision('BRANCH_BOUND_EXACT',[a],'stale');
 await qualify(stale,a,async(op,body)=>{if(op!=='REGISTER')return;
    const alt=structuredClone(body.body);
    delete alt.upgradeFrontier;
    expect(await command('evaluator','REGISTER',s.signed(alt,'evaluator')),'S8_FRONTIER_PROTOCOL_CUT_CHANGED');
    const alt2=structuredClone(body.body);
    alt2.baselines[0].payloadDigest=digest('unevaluated-external-method');
    expect(await command('evaluator','REGISTER',s.signed(alt2,'evaluator')),'S8_FRONTIER_ACTUAL_INCUMBENT_OR_RESOURCES_CHANGED');
 });
 const negative=await publish('negative-on-nonempty-hold',{schema:'negative-case',disposition:'HOLD',deadline:'unchanged',observedEffect:false});
 const oldManifest=corpusDigest(firstCut), fullManifest=corpusDigest([...firstCut,negative]);
 await record('retain-new-failure-with-independent-signer-and-original-owner-readback',async()=>{
   const role=expect(await add(negative,oldManifest,'proposer'),'S8_OPERATION_NOT_AUTHORIZED');
   const receipt=expect(await add({...negative,receiptDigest:digest('other-receipt')},oldManifest),'S8_FRONTIER_ORIGINAL_RECEIPT_CHANGED');
   const added=ok(await add(negative,oldManifest));assert.equal(added.corpusDigest,fullManifest);
   const stalePlan=expect(await activate(stale,1,a),'S8_FRONTIER_PROTOCOL_CUT_CHANGED');
   const successor:any=structuredClone(s.policy);delete successor.upgradeFrontier;
   const handoff=expect(await command('promoter','HANDOFF',s.signed({runtimeHandoff:true,expectedGeneration:1,successorPolicy:successor,
       successorPolicyDigest:digest(successor),reason:'MUST_NOT_DROP_KNOWN_CUTS'},'promoter')),'S8_FRONTIER_HANDOFF_WOULD_DROP_HISTORY');
   const current=await read();assert.equal(current.active,a.ref.id);assert.deepEqual(Object.keys(current.upgradeFrontier).sort(),['corpusDigest','cutCount']);
   return {role,receipt,stalePlan,handoff,registeredCorpus:fullManifest};
 });
 await record('new-registration-matches-live-incumbent-and-includes-all-old-cuts',async()=>{
   await qualify(b,a);const approved=ok(await activate(b,1,a));assert.equal(approved.matched.retained.verified.length,4);
   assert.deepEqual(approved.matched.choices[0].candidate.choice,fixture.expected);assert.deepEqual(approved.matched.choices[0].incumbent.choice,fixture.expected);
   assert.deepEqual(approved.matched.predecessorRef,a.ref);return approved.matched;
 });
 const c=makeRevision('ENUMERATE_EXACT',[a,b],'c');
 const use=async()=>ok(await command('consumer','USE',{...scope,owner:'S5',interface:'s5-joint-finite-v1',stratum:'coupled',policyCount:3,periods:2,scenarios:1,inputDigest:digest('one-original-input'),reservedCost:1,maxDecisionLoss:0}));
 let pending:any, otherS8Receipt:unknown;
 await record('superseded-revision-lease-keeps-its-own-identity',async()=>{
   await qualify(c,b);const decision=ok(await activate(c,2,b)); pending=(await use()).lease;otherS8Receipt=decision.receipt;
   assert.deepEqual(pending.revisionRef,c.ref);assert.equal(pending.generation,3);assert.equal(pending.executionAuthorityGranted,false);return {decision:decision.matched,lease:pending.useId};
 });
 await record('restart-replays-the-original-failure-corpus',async()=>{
   await s.stop();await s.start();const state=await read();assert.equal(state.active,c.ref.id);assert.equal(state.upgradeFrontier.corpusDigest,fullManifest);
   assert.equal(state.uses[0].useId,pending.useId);return {active:state.active,corpus:state.upgradeFrontier};
 });
 await record('cannot-select-an-older-qualified-parent-or-rewrite-the-original-use',async()=>{
    const wrong=expect(await revoke(c,3,a),'S8_ROLLBACK_PREDECESSOR_LINEAGE_INVALID');
    assert.equal((await read()).generation,3);
    const tokenPath=resolve(s.root,'guard-promoter.token'),planPath=resolve(s.root,'guard.json');
    const expectedOutputDigest=digest({disposition:'HOLD',observedEffect:false});
    const rollback=s.signed({revisionRef:c.ref,expectedGeneration:3,predecessorRef:b.ref,ifActive:true,ifCorpusDigest:fullManifest,reason:'REGISTERED_RETAINED_OUTCOME_MISMATCH'},'promoter');
    await writeFile(tokenPath,s.tokens.promoter!,{mode:0o600});
    const plan={schema:'finnor.s8.conditional-rollback-plan.v1',...scope,protectionDomain:'DISPOSABLE_TEST_AUTHORITY',
        validAfter:s.after,validUntil:s.until,caseId:negative.caseId,expectedOutputDigest,issuerPrincipalId:evaluator,
        serviceOrigin:relay.origin,promoterTokenPath:tokenPath,promoterTokenSha256:byteDigest(s.tokens.promoter!),revocation:rollback,
        hold:s.signed({revisionRef:c.ref,expectedGeneration:3,predecessorRef:null,ifActive:true,reason:'REGISTERED_REGRESSION_NO_CURRENT_FALLBACK'},'promoter')};
    await writeFile(planPath,JSON.stringify(s.signed(plan,'release')),{mode:0o600});
    const signalBody={schema:'finnor.s8.independent-retained-outcome.v1',...scope,caseId:negative.caseId,expectedOutputDigest,
        generation:3,revisionRef:c.ref,predecessorRef:b.ref,corpusDigest:fullManifest,observedAt:new Date().toISOString()};
    const healthy=await published('INDEPENDENT_VALUER','guard:healthy',{...signalBody,observedOutputDigest:expectedOutputDigest});
    const held=await published('INDEPENDENT_VALUER','guard:other',{...signalBody,generation:2,observedOutputDigest:digest('FAILED')});
    const adverse=await published('INDEPENDENT_VALUER','guard:adverse',{...signalBody,observedOutputDigest:digest({disposition:'INCORRECT_FIXTURE_CONTROL'})});
    const invoke=async(ref:any)=>JSON.parse((await exec(process.execPath,['--import=tsx','packages/capability-evolution/src/upgrade-frontier-guard.mts',JSON.stringify(ref)],{
         env:{...process.env,FINNOR_S8_GUARD_CONFIG:planPath,FINNOR_S8_GUARD_RELEASE_ROOT:s.pub('release')},timeout:25000})).stdout);
    assert.equal((await invoke(healthy)).disposition,'NO_CHANGE');
    await assert.rejects(invoke(held),/S8_FRONTIER_GUARD_OBSERVATION_BINDING_INVALID/);
    assert.equal((await read()).generation,3);
    const recovery=await relay.recover({kind:'rollback',invoke:()=>invoke(adverse),restart,read,generation:4,active:b.ref.id,pendingUse:pending.useId});
    const action=await invoke(adverse); assert.equal(action.disposition,'RECORDED_ROLLBACK');
    const replay=await invoke(adverse);assert.deepEqual(replay,action);
    const restored=action.receipt;assert.deepEqual(restored.restored,b.ref);
    assert.equal(restored.retained.corpusDigest,fullManifest);
    const denied=expect(await command('consumer','RECHECK',{useId:pending.useId,revisionRef:c.ref,inputDigest:pending.inputDigest}),'S8_REVISION_UNADMITTED_REVOKED_OR_EXPIRED');
    const after=await use(); assert.deepEqual(after.lease.revisionRef,b.ref);assert.equal(after.lease.generation,4);
    const state=await read();assert.equal(state.uses.find((u:any)=>u.useId===pending.useId)?.status,'PINNED_PENDING');
    const rejectedDeliveries=await rejectUnconfirmedDeliveries({root:s.root,plan,observation:adverse,genuine:restored,
      otherReceipt:otherS8Receipt,publicKey:s.pub('release'),sign:p=>s.signed(p,'release'),hold:false});
    otherS8Receipt=restored.receipt;
    return {wrong,denied,rejectedDeliveries,postCommitRecovery:recovery,automaticRollback:{requestId:action.requestId,observationRef:action.observationRef,healthy:'NO_CHANGE',otherGeneration:'DENIED',duplicate:'IDEMPOTENT'},restored,restoredUse:{revisionRef:after.lease.revisionRef,generation:after.lease.generation},unresolvedOriginalUse:pending.useId};
 });
 await record('verified-adverse-fact-with-now-unqualified-fallback-produces-durable-hold',async()=>{
   const extra=await publish('new-reconfirmed-hard-case',{scope:'negative',outcome:'MUST_HOLD'});
   const tokenPath=resolve(s.root,'guard-promoter.token'),planPath=resolve(s.root,'hold-plan.json'),generation=4;
   const expectedOutputDigest=digest('retained-certified-choice');
   const plan={schema:'finnor.s8.conditional-rollback-plan.v1',...scope,protectionDomain:'DISPOSABLE_TEST_AUTHORITY',
       validAfter:s.after,validUntil:s.until,caseId:negative.caseId,expectedOutputDigest,issuerPrincipalId:evaluator,
       serviceOrigin:relay.origin,promoterTokenPath:tokenPath,promoterTokenSha256:byteDigest(s.tokens.promoter!),
       revocation:s.signed({revisionRef:b.ref,expectedGeneration:generation,predecessorRef:a.ref,ifActive:true,
               ifCorpusDigest:fullManifest,reason:'REGISTERED_RETAINED_OUTCOME_MISMATCH'},'promoter'),
       hold:s.signed({revisionRef:b.ref,expectedGeneration:generation,predecessorRef:null,ifActive:true,reason:'REGISTERED_REGRESSION_NO_CURRENT_FALLBACK'},'promoter')};
   await writeFile(planPath,JSON.stringify(s.signed(plan,'release')),{mode:0o600});
   const adverse=await published('INDEPENDENT_VALUER','guard:second-adverse',{schema:'finnor.s8.independent-retained-outcome.v1',...scope,
       caseId:negative.caseId,expectedOutputDigest,observedOutputDigest:digest('independent-adverse-control'),generation,
       revisionRef:b.ref,predecessorRef:a.ref,corpusDigest:fullManifest,observedAt:new Date().toISOString()});
   ok(await add(extra,fullManifest));
   const invoke=async()=>JSON.parse((await exec(process.execPath,['--import=tsx','packages/capability-evolution/src/upgrade-frontier-guard.mts',JSON.stringify(adverse)],
      {env:{...process.env,FINNOR_S8_GUARD_CONFIG:planPath,FINNOR_S8_GUARD_RELEASE_ROOT:s.pub('release')},timeout:25000})).stdout);
   const recovery=await relay.recover({kind:'hold',invoke,restart,read,generation:5,active:null,pendingUse:pending.useId});
   const held=await invoke();assert.equal(held.disposition,'RECORDED_HOLD');assert.deepEqual(await invoke(),held);
   await s.stop();await s.start();const state=await read();
   assert.equal(state.active,null);assert.equal(state.generation,5);assert.equal(state.uses.find((u:any)=>u.useId===pending.useId)?.status,'PINNED_PENDING');
   const rejectedDeliveries=await rejectUnconfirmedDeliveries({root:s.root,plan,observation:adverse,genuine:held.receipt,
     otherReceipt:otherS8Receipt,publicKey:s.pub('release'),sign:p=>s.signed(p,'release'),hold:true});
   return {postCommitRecovery:recovery,confirmed:held.disposition,rejectedDeliveries,active:state.active,generation:state.generation,unresolved:pending.useId};
 });
 output.status='PASS'; await save();
} catch(e) {output.status='FAIL'; output.error=String(e);await save();throw e;}
finally {await lossProbe?.close();await service?.stop();await ledger.stop();}
console.log(JSON.stringify({status:output.status,cases:cases.length,output:path}));
