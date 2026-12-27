'use strict';
// Negative control: deliberately wrong rules. Exit 1 is the expected failure.
const {fixture,rehearsal}=require('./load.cjs');
const engine=rehearsal(fixture), w=engine.fresh(), finance=engine.session('finance');
const unsafe=(state)=>state.ledger.history.at(-1)?.estimate??null;
engine.advance(w,10);
const before=engine.summary(w,finance);
engine.submit(w,finance,fixture.work,fixture.program,engine.command(before,'VERIFY'));
const after=engine.summary(w,finance);
console.log('E10 historical estimate USD',before.ledger.estimate);
console.log('E11 expected current estimate null after rejection, actual unsafe rule',unsafe(after));
console.log('E11 guarded current estimate',after.ledger.estimate,'historical posting',after.ledger.posting);
if(unsafe(after)===68000&&after.ledger.estimate===null&&after.ledger.posting===150000){
  console.error('EXPECTED FAILURE: displaying the last calculated amount as current retains a withdrawn estimate.');
  process.exitCode=1;
}else{
  console.error('Unexpected control outcome. Recheck inputs.');process.exitCode=2;
}
