// Exercise the production S5 entry, including malformed retained evidence.
import assert from 'node:assert/strict';
import { verifyCanonicalResourceSchedules as check } from '../../packages/epistemic-runtime/src/allocation-resource-check.ts';
import { portfolioWire, hydrate } from './held-portfolio-fixture.mjs';

const sample = () => portfolioWire({ periods: 1, held: 1, ordinary: true });
const w = sample();
w.outstanding[0].status = 'UNKNOWN_OUTCOME';
assert(!check(hydrate(w)).feasible);
w.outstanding[0].envelopes = [];
assert(!check(hydrate(w)).feasible, 'An unknown debit without its envelope cannot fund a new claim');
for (const field of ['validUntil', 'knowledgeAt', 'asOf']) {
  const cut = sample();
  cut.outstanding = [];
  cut.resources[0][field] = 'missing';
  assert(!check(hydrate(cut)).feasible, field);
}
for (const kind of ['OCCUPANCY', 'STOCK']) {
  const cut = portfolioWire({ periods: 1, held: 1, ordinary: true, kinds: [kind] });
  const prior = cut.outstanding[0].envelopes[0];
  prior.minimumQuantities = prior.quantities = ['-1','0'];
  assert(!check(hydrate(cut)).feasible, 'A negative hold cannot create capacity');
}
const large = sample();
large.paths = Array.from({ length: 512 }, (_, i) => ({ ...large.paths[0], id: String(i) }));
assert.throws(() => check(hydrate(large)), error => error.code === 'LIMIT_EXCEEDED');
