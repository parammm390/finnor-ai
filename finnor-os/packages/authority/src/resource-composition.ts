/** Allow grants cover the whole request; a deny applies to each matching target.
 * Keep predicate reads serial on the caller's transaction-bound database client. */
export async function grantResourcesApply<Resource>(
  effect: "allow" | "deny",
  resources: readonly Resource[],
  matches: (resource: Resource) => Promise<boolean>,
): Promise<boolean> {
  for (const resource of resources) {
    const applies = await matches(resource);
    if (effect === "deny" && applies) return true;
    if (effect === "allow" && !applies) return false;
  }
  return effect === "allow";
}
