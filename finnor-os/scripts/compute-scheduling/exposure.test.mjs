// Independent integer checks for the replay workload. These facts confer no authority.
import assert from "node:assert/strict";
import test from "node:test";
import { tournament } from "./exposure.mjs";

function rescanning(values) {
  let first = 0;
  function scan() {
    first = 0;
    for (let i=1;i<values.length;i++) if (values[i]>values[first]) first=i;
  }
  scan();
  return {
    result: () => [values[first],first,100-values[first]],
    update(i,value) {
      const before = values[first];
      values[i]=value;
      if (i===first && value<before) scan();
      else if (value>before || (value===before && i<first)) first=i;
    },
  };
}

function run(method,source,changes) {
  const start = performance.now(), results = new Int32Array(changes.length*3);
  const exposure = method(source.slice());
  const built = performance.now();
  for (let i=0;i<changes.length;i++) {
    exposure.update(...changes[i]);
    results.set(exposure.result(),3*i);
  }
  const end = performance.now();
  return { results, buildMs:built-start, repairMs:end-built, ms:end-start };
}

for (const size of [255,4095,65535]) for (const storm of [false,true]) {
  test(`first maximum, signed residual and repairs for ${size} entries, withdrawals=${storm}`, t => {
    const initial = Int32Array.from({length:size},(_,i)=>size-i);
    const oracle = initial.slice(), expected = new Int32Array(8192*3);
    const changes = [];
    let winner = 0;
    // Freeze edits independently. Repeated ties and negative balances are valid.
    for (let k=0;k<8192;k++) {
      const position = storm ? winner : (k*7919+3)%size;
      const value = storm ? -k-1 : (k*617)%size;
      changes.push([position,value]);
      oracle[position] = value;
      winner = 0;
      for (let j=1;j<size;j++) if (oracle[j]>oracle[winner]) winner=j;
      expected.set([oracle[winner],winner,100-oracle[winner]],3*k);
    }
    for (const method of [tournament,rescanning]) {
      const {results,...timings} = run(method,initial,changes);
      assert.deepEqual(results,expected);
      t.diagnostic(JSON.stringify({method:method.name,...timings}));
    }
  });
}

test("a fixed due date can break the floor before a late payment, even with the same final cash", () => {
  // The fourth route incurs its fee only after an irrevocable receipt. No
  // future receipt enters a prefix. Include absent collection explicitly.
  for (const revision of [17,18]) {
    const cash = 180-36-(revision===18 ? 3 : 0);
    const minima = [];
    for (const [cost,fee] of [[60,"none"],[44,"none"],[39,"fixed"],[39,"conditional"]]) {
      const outcomes = ["early","late","absent"].map(receipt => {
        const flows = [-cost];
        if (receipt==="early") flows.push(62);
        if (fee==="fixed") flows.push(-6);
        if (receipt==="late") flows.push(62);
        if (fee==="conditional" && receipt!=="absent") flows.push(-6);
        let balance = cash;
        return Math.min(...flows.map(delta => balance+=delta));
      });
      if (fee==="fixed") assert.deepEqual(outcomes,[cash-39,cash-45,cash-45]);
      if (fee==="conditional") assert.deepEqual(outcomes,[cash-39,cash-39,cash-39]);
      minima.push(Math.min(...outcomes));
    }
    assert.deepEqual(minima,revision===17?[84,100,99,105]:[81,97,96,102]);
  }
});
