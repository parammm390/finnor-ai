// L9. Intercept only the synchronous launch of digest jobs in the test process.
// Every value comes from the native digest of the actual signed HTTP response.
import { strict as assert } from "node:assert";
import { mock } from "node:test";
import { createHash } from "node:crypto";

function* permutations(items: string[]): Generator<string[]> {
  if (!items.length) {
    yield [];
    return;
  }
  for (const item of items) {
    for (const tail of permutations(items.filter((v) => v !== item))) yield [item, ...tail];
  }
}

export async function checkCompletions<T>(
  sources: Record<string, unknown>,
  stage: () => Promise<T>,
  expected: T | null,
) {
  const owners = ["work", "projection", "underwriting", "ic"];
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const labels = new Map(owners.map((name) => [hash(Buffer.from(JSON.stringify(sources[name]))), name]));
  const native = crypto.subtle.digest.bind(crypto.subtle);
  const observed = new Set<string>();
  for (const order of permutations(owners)) {
    const jobs = new Map<string, () => Promise<void>>();
    const hook = mock.method(crypto.subtle, "digest", (algorithm: AlgorithmIdentifier, data: BufferSource) => {
      const pending = native(algorithm, data);
      const owner = data instanceof Uint8Array && labels.get(hash(data));
      if (!owner) return pending;
      return new Promise<ArrayBuffer>((resolve, reject) => {
        jobs.set(owner, async () => {
          await pending.then(resolve, reject);
        });
      });
    });
    let settled = false;
    const result = (() => {
      try {
        return stage();
      } finally {
        hook.mock.restore();
      }
    })();
    void result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    assert.equal(jobs.size, 4);
    for (const key of order) {
      assert(!settled, "A partial decision escaped");
      await jobs.get(key)!();
      await new Promise<void>((done) => setImmediate(done));
    }
    if (expected === null) await assert.rejects(result, /versions could not be verified/);
    else assert.deepEqual(await result, expected);
    observed.add(order.join(","));
  }
  assert.equal(observed.size, 24);
  return observed.size;
}
