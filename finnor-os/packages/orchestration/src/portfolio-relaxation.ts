type Point = { cash: bigint; value: bigint };

const compare = (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;
const slope = (a: Point, b: Point) => compare(a.value * b.cash, b.value * a.cash);

// The concave envelope of each exclusive choice group. Fractionally buying
// its descending marginal segments relaxes integrality but not shared cash.
export function relaxChoices(groups: readonly (readonly Point[])[]) {
  let base = 0n;
  const segments: Point[] = [];
  for (const choices of groups) {
    const hull: Point[] = [{ cash: 0n, value: 0n }];
    for (const p of [...choices].sort((a, b) => compare(a.cash, b.cash) || compare(b.value, a.value))) {
      if (p.value <= hull.at(-1)!.value) continue;
      if (p.cash === 0n) { hull[0] = p; continue; }
      while (hull.length > 1) {
        const a = hull.at(-2)!, b = hull.at(-1)!;
        if (slope({ cash: b.cash - a.cash, value: b.value - a.value },
          { cash: p.cash - b.cash, value: p.value - b.value }) > 0) break;
        hull.pop();
      }
      hull.push(p);
    }
    base += hull[0]!.value;
    for (let i = 1; i < hull.length; i++) segments.push({
      cash: hull[i]!.cash - hull[i - 1]!.cash, value: hull[i]!.value - hull[i - 1]!.value,
    });
  }
  segments.sort((a, b) => slope(b, a));
  return (cash: bigint) => {
    let value = base;
    for (const s of segments) {
      if (cash < s.cash) return value + s.value * cash / s.cash;
      value += s.value;
      cash -= s.cash;
    }
    return value;
  };
}
