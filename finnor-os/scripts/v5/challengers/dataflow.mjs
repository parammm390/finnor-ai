import {D2,join,output,MessageType} from './.tools/d2/node_modules/@electric-sql/d2ts/dist/index.js';
import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const path=process.argv[2];const inputs=JSON.parse(readFileSync(path+'/dataflow-cases.json','utf8'));const results=[];
for(const c of inputs){const graph=new D2({initialFrontier:0});const source=graph.newInput(),visible=graph.newInput();
 const mult=new Map();let emitted=0;const history=[];
 source.pipe(join(visible),output(m=>{if(m.type!==MessageType.DATA)return;for(const [[id,[version,owner]],inc] of m.data.collection.getInner()){const key=JSON.stringify([id,version,owner]);mult.set(key,(mult.get(key)||0)+inc);emitted+=Math.abs(inc);}}));
 graph.finalize();let clock=0;
 const key=c.source.documentId;const initial=[c.prior.versionId,c.prior.sha256],current=[c.source.versionId,c.source.sha256];
 function tick(changes,grants,want,label){const begin=performance.now(),prior=emitted;
   if(changes.length)source.sendData(clock,changes);if(grants.length)visible.sendData(clock,grants);
   source.sendFrontier(clock+1);visible.sendFrontier(clock+1);graph.run();clock++;
   const answer=[...mult.entries()].filter(([k,n])=>n!==0);const keys=answer.map(([k,n])=>{assert.equal(n,1);return JSON.parse(k)});
   const expected=want?[[key,want,c.work]]:[];assert.deepEqual(keys,expected);history.push({label,entries:keys.length,visibleDeltas:emitted-prior,elapsedMs:performance.now()-begin,watermark:clock});
 }
 tick([[[key,initial],1]],[[[key,c.work],1]],initial,'historical cut');
 tick([[[key,initial],-1],[[key,current],1]],[],current,'material revision');
 const matched=d=>c.source.versionId===d.currentVersionId&&c.source.sha256===d.currentContentHash&&d.pinnedVersionId===d.currentVersionId&&d.pinnedContentHash===d.currentContentHash;
 assert(matched(c.firstSignedDocument));let last=null;let idx=0;
 for(const id of c.unrelated.versions){const change=[];if(last!==null)change.push([[c.unrelated.documentId,last],-1]);change.push([[c.unrelated.documentId,id],1]);tick(change,[],current,'unrelated-'+(++idx));last=id;}
 assert(matched(c.afterSignedDocument));
 tick([],[[[key,c.work],-1]],null,'extra permission negative control');tick([],[[[key,c.work],1]],current,'extra permission restore');
 const ur=history.filter(h=>h.label.startsWith('unrelated-'));assert(ur.every(h=>h.visibleDeltas===0));
 results.push({id:c.id,engine:'Electric D2TS 0.1.8',independentQueryReads:true,unrelatedActualSourceVersions:ur.length,unrelatedVisibleDeltas:ur.reduce((v,h)=>v+h.visibleDeltas,0),matchesFirstAndFinalSignedCuts:true,extraRevocationAndRestoreChecked:true,history});
}
writeFileSync(path+'/incremental.json',JSON.stringify(results,null,2)+'\n');
