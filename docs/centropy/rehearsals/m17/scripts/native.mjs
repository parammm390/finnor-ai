// Optional read-only comparison. No checkout changes and no product dependencies.
import { execFileSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
import { strict as assert } from 'node:assert';
import fixtures from './fixtures.cjs';
const {fixture:f,outcome,digest}=fixtures;
const pinned='89e125b0a3242c83df7f3ffeddd1ec2d076319e7';
const dir='finnor-os/packages/workforce/src/execution-program/';
const url=s=>'data:text/javascript;base64,'+Buffer.from(s).toString('base64');
const source=(file)=>stripTypeScriptTypes(execFileSync('git',['-C',process.argv[2],'show',pinned+':'+dir+file+'.ts'],{encoding:'utf8'}));
const exact=url(source('exact'));
const graph=source('graph').replace("from './exact'", "from '"+exact+"'");
const {workforceAssignmentTermsDigest}=await import(url(graph));
const {workforceDigest}=await import(exact);
assert.equal(workforceDigest(outcome),digest(outcome));
for(const [name,x] of Object.entries(f.bindings)){
  const actual=workforceAssignmentTermsDigest(outcome,x.task,x.actor,x.terms,x.ceiling);
  assert.equal(actual,x.termsDigest);
  console.log(name,'expected',x.termsDigest,'native',actual);
}
assert.notEqual(f.bindings.original.termsDigest,f.bindings.amended.termsDigest);
console.log('PASS 3/3 pinned pure helper comparisons. Only synthetic partial inputs. No compiler, route, grant or schema validation.');
