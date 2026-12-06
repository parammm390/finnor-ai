import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readOwnerSourceCut } from "../../packages/private-equity/src/owner-source-cut";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

test("source cuts isolate a missing preimage and verify new bytes on the next request", async () => {
  const root = await mkdtemp(join(tmpdir(), "owner-source-cut-"));
  try {
    await writeFile(join(root, "source.ts"), "original");
    const failed = readOwnerSourceCut(root, ["source.ts", "missing.ts"]);
    const original = readOwnerSourceCut(root, ["source.ts"]);
    const [unavailable, current] = await Promise.allSettled([failed, original]);
    expect(unavailable.status).toBe("rejected");
    expect(current).toEqual({ status: "fulfilled", value: [{ path: "source.ts", sha256: digest("original") }] });
    await writeFile(join(root, "source.ts"), "updated");
    await expect(readOwnerSourceCut(root, ["source.ts"])).resolves.toEqual([{ path: "source.ts", sha256: digest("updated") }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
