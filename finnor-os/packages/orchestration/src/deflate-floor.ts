// Lower bound on bytes of a *single*, dictionary-free gzip member.
// No assumptions about compression level, chosen matches or block splits.
// RFC 1951 §§3.2.3–3.2.7 and RFC 1952 §2.3.
const limit = 512;
const prices = [32, 64, 128, 256, 512].map(lambda => {
  // Given f occurrences of a symbol, minimize f*l + lambda/2^l
  // over nonempty code lengths. An optimum occurs at a power-of-two
  // crossover. All summands are integers for these lambda and lengths.
  const price = new Int32Array(limit + 1);
  for (let f = 1; f <= limit; f++) {
    let best = f + lambda / 2;
    for (let l = 2; (1 << l) <= lambda; l++)
      best = Math.min(best, f * l + (lambda >> l));
    price[f] = best;
  }
  return { lambda, price };
});

export function minimumGzipBytes(bytes: Uint8Array) {
  // A DEFLATE match copies at least three bytes. Even with overlapping
  // copies every covered position belongs to a triple seen earlier.
  // Ignore all possible matches, including mutually incompatible ones.
  const marked = new Uint8Array(bytes.length);
  const seen = new Set<number>();
  for (let i = 2; i < bytes.length; i++) {
    const key = (bytes[i - 2]! << 16) | (bytes[i - 1]! << 8) | bytes[i]!;
    if (seen.has(key)) marked[i - 2] = marked[i - 1] = marked[i] = 1;
    seen.add(key);
  }
  const literals = bytes.filter((_, i) => !marked[i]);
  const n = literals.length;
  // Every literal needs at least one bit. Cap the quadratic calculation.
  if (n > limit) return 18 + Math.ceil(n / 8);
  // Any choice of block boundaries partitions this subsequence into
  // consecutive runs. A stored or fixed block costs >=8 bits per literal.
  // A dynamic block needs >=29 header bits before the code lengths.
  // Each nonzero length consumes at least half a bit, even with code 16
  // (at least 3 bits for up to 6 copies). Omit end symbols and matches.
  // Kraft gives sum(f*l) >= sum(min_l(f*l+lambda/2^l)) - lambda.
  // Minimize these lower bounds over *all* partitions, including a
  // possible reset before every literal. Never assume a single tree.
  const dp = new Int32Array(n + 1);
  const counts = new Int32Array(256), sums = new Int32Array(prices.length);
  for (let end = 1; end <= n; end++) {
    counts.fill(0);
    let distinct = 0, best = 8 * end;
    for (let k = 0; k < prices.length; k++) sums[k] = -prices[k]!.lambda;
    for (let start = end - 1; start >= 0; start--) {
      const c = literals[start]!, f = counts[c]!;
      counts[c] = f + 1;
      if (!f) distinct++;
      const m = end - start;
      let lower = m;
      for (let k = 0; k < prices.length; k++) {
        const p = prices[k]!.price;
        const next = sums[k]! + p[f + 1]! - p[f]!;
        sums[k] = next;
        lower = Math.max(lower, next);
      }
      best = Math.min(best, dp[start]! + Math.min(8 * m, 29 + Math.ceil(distinct / 2) + lower));
    }
    dp[end] = best;
  }
  return 18 + Math.ceil(dp[n]! / 8);
}
