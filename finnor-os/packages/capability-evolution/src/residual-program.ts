// A finite dataflow program. Each instruction consumes one byte stream and
// produces another. No literals from examples, indirect jumps, IO, callbacks,
// model route, context, source handles or authority in the instruction set.
export type Step = readonly [distance: number, weight: number];
export type Filter = ReadonlyArray<Step>;

export function validFilter(tape: unknown): tape is Filter {
  return Array.isArray(tape) && tape.length > 0 && tape.length <= 3 &&
    Array.from(tape).every(x => Array.isArray(x) && x.length === 2 &&
      Number.isInteger(x[0]) && x[0] > 0 && x[0] <= 96 &&
      Number.isInteger(x[1]) && x[1] > 0 && x[1] <= 255);
}

// Work backwards so every predecessor is still in the current input layer.
// Arithmetic is on unsigned octets. A partial first stride is literal.
export function residual(tape: Filter, original: Uint8Array) {
  if (!validFilter(tape) || original.length > 12288) throw Error("INVALID_RESIDUAL_FRAME");
  const result = Uint8Array.from(original);
  for (const [d, w] of tape) {
    for (let i = result.length - 1; i >= d; i--) result[i] = result[i]! - w * result[i - d]!;
  }
  return result;
}

// Generate the next instruction from unexplained structure, without even
// seeing the validation frames. Compare aligned observations WITHIN each
// original. Never stitch boundaries. Use identical positions at every lag.
export function extendFilter(samples: readonly Uint8Array[], parent: Filter = []) {
  if (samples.length < 4 || samples.length > 96 || samples.some(s => s.length > 12288) ||
      parent.length >= 3 || (parent.length && !validFilter(parent))) return null;
  const streams = samples.map(s => parent.length ? residual(parent, s) : s);
  const support = streams.reduce((n, s) => n + Math.max(0, s.length - 96), 0);
  if (support < 1536) return null;
  // Equal-mass systematic sampling caps an increment, regardless of payload.
  const n = Math.min(4096, support);
  const at: number[] = [], series: Uint8Array[] = [];
  let start = 0;
  for (const s of streams) {
    const size = Math.max(0, s.length - 96);
    while (at.length < n) {
      const pos = Math.floor((at.length + 0.5) * support / n) - start;
      if (pos >= size) break;
      at.push(96 + pos);
      series.push(s);
    }
    start += size;
  }
  const y = Uint8Array.from(at, (i,j) => series[j]![i]!);
  const x = new Uint8Array(n), counts = new Uint16Array(65536);
  const touched = new Uint16Array(n);
  const log = Float64Array.from({ length: n + 1 }, (_, i) => i ? i * Math.log2(i) : 0);
  let used = 0;
  function tick(key: number) {
    if (!counts[key]) touched[used++] = key;
    counts[key] = counts[key]! + 1;
  }
  function entropy() {
    let bits = log[n]!;
    while (used) {
      const key = touched[--used]!;
      bits -= log[counts[key]!]!;
      counts[key] = 0;
    }
    return bits / n;
  }
  for (const v of y) tick(v);
  const before = entropy();
  if (before < 0.25) return null;
  // A lag must predict more than a mere concentration of symbols.
  // H(current | past) need not assume a linear conditional distribution.
  const rank = [];
  for (let d = 1; d <= 96; d++) {
    for (let j = 0; j < n; j++) {
      x[j] = series[j]![at[j]! - d]!;
      tick(x[j]! * 256 + y[j]!);
    }
    const joint = entropy();
    for (const v of x) tick(v);
    rank.push({ d, conditional: joint - entropy() });
  }
  rank.sort((a,b) => a.conditional - b.conditional || a.d - b.d);
  let best = before, instruction: Step | null = null;
  for (const { d } of rank.slice(0, 2)) {
    for (let j = 0; j < n; j++) x[j] = series[j]![at[j]! - d]!;
    for (let w = 1; w < 256; w++) {
      for (let j = 0; j < n; j++) tick((y[j]! - w * x[j]!) & 255);
      const bits = entropy();
      if (bits < best - 1e-9) { best = bits; instruction = [d, w] }
    }
  }
  // Only a screen. The controller must still compare complete wire costs,
  // challenge every output, and reject regressions on separate populations.
  return { program: instruction && before - best >= 0.2 ? [...parent, instruction] : null,
    before, after: best, samples: n, examined: 96 + 2 * 255 };
}
