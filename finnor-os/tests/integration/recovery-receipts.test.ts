// Real witness processes: failed setup and an incomplete HTTP request must not
// leave an owned receipt service alive after the disposable rehearsal finishes.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request, type ClientRequest } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { recoveryReceiptFixture } from "../../scripts/recovery/protected-receipts.mjs";

describe("owned recovery receipt witness lifecycle", () => {
  it("stops the actual witness when native ledger setup rejects its policy", async () => {
    const root = await mkdtemp(join(tmpdir(), "finnor-receipt-lifecycle-"));
    let unexpected: Awaited<ReturnType<typeof recoveryReceiptFixture>> | undefined;
    try {
      await expect(recoveryReceiptFixture(root, "", randomUUID()).then(fixture => { unexpected = fixture; }))
        .rejects.toThrow("EXPECTED_BOUNDED_TEXT");
      const config = JSON.parse(await readFile(join(root, "receipt-source/config.json"), "utf8"));
      // The configuration exists only after the witness reported its actual
      // listener; this is a failure after process creation, not a spawn mock.
      await expect(fetch(config.policy.witness.endpoint, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    } finally { await unexpected?.close(); await rm(root, { recursive: true, force: false }); }
  }, 20_000);

  it("terminates its witness after the bounded graceful wait when an HTTP body never finishes", async () => {
    const root = await mkdtemp(join(tmpdir(), "finnor-receipt-lifecycle-"));
    let fixture: Awaited<ReturnType<typeof recoveryReceiptFixture>> | undefined, blocked: ClientRequest | undefined;
    try {
      fixture = await recoveryReceiptFixture(root, randomUUID(), randomUUID());
      const endpoint = fixture.restoreInput.policy.witness.endpoint;
      blocked = request(endpoint + "/commitment", { method: "POST", headers: { "content-length": "100" } });
      blocked.on("error", () => undefined); // Expected reset when the exact child dies.
      await new Promise<void>((yes, no) => blocked!.write("{", error => error ? no(error) : yes()));
      // A second request queues behind the unfinished body, proving that the
      // service is still busy when close attempts its ordinary graceful stop.
      await expect(fetch(endpoint + "/commitment", { method: "POST", body: "{}", signal: AbortSignal.timeout(100) })).rejects.toThrow();
      const began = performance.now(); await fixture.close(); const elapsed = performance.now() - began;
      expect(elapsed).toBeGreaterThanOrEqual(4500); expect(elapsed).toBeLessThan(10000);
      await expect(fetch(endpoint, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    } finally { blocked?.destroy(); await fixture?.close(); await rm(root, { recursive: true, force: false }); }
  }, 20_000);
});
