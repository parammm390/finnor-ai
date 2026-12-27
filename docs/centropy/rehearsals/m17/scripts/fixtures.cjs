'use strict';
const fs = require('node:fs'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const sha = b=>crypto.createHash('sha256').update(b).digest('hex');
const raw=fs.readFileSync('case.json');
assert.equal(sha(raw),'75252e458c231a117074ceecc7e2439bfbeecad8a6ae4e2ac259c63086ec2501');
const data=JSON.parse(raw);
assert(!raw.includes(13)&&raw.at(-1)===10&&raw.at(-2)!==10);
const money=id=>data.events.find(e=>e[0]===id)[2].match(/\$[0-9,]+/g).map(v=>Number(v.replace(/[$,]/g,'')));
const [gross]=money('settle'),[posted,ordinary,cost]=money('book'),[credit]=money('credit');
const facts={gross,posted,ordinary,cost,credit};
// The labels below are isolated test inputs. No accounts, grants or wall-clock deadlines are asserted.
const work='00000000-0000-4000-8000-000000000017';
const program='00000000-0000-4000-8000-000000000018';
const actor='demo:operator', checker='demo:review';
const deadline=new Date(5*3600*1000).toISOString(); // Relative replay clock origin, not an actual case date.
const tasks=[['readiness',actor],['basis','demo:comparison-author']].map(([id,who])=>({
  id,who,dueAt:deadline,context:{mandate:data.mandate,record:id==='basis'?'book+credit':'R-17'}
}));
const outcome={rootId:work,deadline,tasks,scope:'Partial fixture for a pure digest check, never an intake'};
const canonical=v=>Array.isArray(v)?'['+v.map(canonical).join(',')+']':v && typeof v==='object'?
  '{'+Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,n])=>JSON.stringify(k)+':'+canonical(n)).join(',')+'}':JSON.stringify(v);
const digest=v=>sha(canonical(v));
const bindings={};
for(const [name,task,revision,deliverable] of [
  ['original',tasks[0],1,'Report R-17 readiness under the hour 2 window'],
  ['amended',tasks[0],2,'Report R-17 readiness under the hour 5 window'],
  ['basis',tasks[1],1,'Review ordinary revenue cited at E09 with the original-period change at E10']
]){
  const terms={revision,deliverable,compensation:{value:'0',unit:'demo'},subdelegation:false,expiresAt:deadline};
  const ceiling={capabilities:[],dataScopes:[task.id],purposes:['rehearsal'],effects:[],allowSubdelegation:false};
  const termsDigest=digest({originalOutcomeDigest:digest(outcome),taskId:task.id,actorId:task.who,
    rootId:work,originalDeadline:deadline,dueAt:task.dueAt,terms,ceiling,context:task.context});
  bindings[name]={task,actor:task.who,terms,ceiling,termsDigest,assignmentId:program+':'+task.id+':1'};
}
const fixture={data,facts,bindings,work,program,checker,caseHash:sha(raw)};
module.exports={fixture,outcome,digest,sha};
