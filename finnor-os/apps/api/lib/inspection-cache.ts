/** A bounded process-local cache of derived read models. Callers authorize each
 * request before looking up a snapshot, and can reconstruct it after a miss. */
export class InspectionCache<T> {
  private entries = new Map<string, { value: T; weight: number; expires: number }>();
  private weight = 0;

  constructor(private readonly maxWeight: number, private readonly maxEntries: number, private readonly ttlMs: number) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    if (entry.expires <= Date.now()) {
      this.weight -= entry.weight;
      return undefined;
    }
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, weight: number) {
    const previous = this.entries.get(key);
    if (previous) this.weight -= previous.weight;
    this.entries.delete(key);
    if (weight > this.maxWeight) return;
    while (this.weight + weight > this.maxWeight || this.entries.size >= this.maxEntries) {
      const first = this.entries.keys().next().value!;
      this.weight -= this.entries.get(first)!.weight;
      this.entries.delete(first);
    }
    this.entries.set(key, { value, weight, expires: Date.now() + this.ttlMs });
    this.weight += weight;
  }
}
