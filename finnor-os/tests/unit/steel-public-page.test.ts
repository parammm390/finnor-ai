import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { expect, it, vi } from "vitest";
import { SteelProvider } from "../../packages/computer/src/steel-provider";

// Run the same callback after serialization. Node's tsx preserves function names
// but Chromium gets neither the module scope nor the helper functions.
function remotePage(callback: () => unknown) {
  const compiled = transformSync(`(${callback.toString()})`, { keepNames: true, target: "es2022" }).code;
  const isolated = runInNewContext(compiled);
  const element = (tag: string, innerText: string, href?: string, shown = true) => ({
    innerText, href, matches: (selector: string) => selector.split(",").includes(tag),
    checkVisibility: () => shown, getBoundingClientRect: () => ({ width: 1, height: 1 }),
  });
  const document = {
    title: " Example Domain ", body: { innerText: "Example Domain\nLearn more" },
    querySelectorAll: () => [
      element("h1", "Hidden", undefined, false), element("h1", "Example Domain"),
      element("a[href]", "Learn more", "https://iana.org/domains/example?private=1#section"),
      element("a[href]", "Unsafe", "javascript:alert(1)"), element("a[href]", "Credentials", "https://a:b@example.org/"),
    ],
  };
  return runInNewContext(`(${isolated.toString()})()`, { document, URL });
}

const target = new URL("https://example.com/");
const session = { sessionRef: "fixture", cdpUrl: "wss://connect.steel.dev", executionMode: "READ_ONLY" as const, downloadLimitBytes: 0 };

function fixture(status: number, contentType: string, released = true) {
  let paused: (event: object) => void;
  const send = vi.fn(async (_command: string, _params: object) => ({}));
  const close = vi.fn(async () => {});
  const evaluate = vi.fn(remotePage);
  const page = {
    evaluate, url: () => target.href,
    goto: async () => {
      const document = { requestId: "main", request: { url: target.href, method: "GET" }, resourceType: "Document" };
      paused(document);
      paused({ ...document, requestId: "second" });
      paused({ ...document, requestId: "script", resourceType: "Script" });
      paused({ ...document, requestId: "post", request: { url: target.href, method: "POST" } });
      paused({ ...document, responseStatusCode: status, responseHeaders: [{ name: "Content-Type", value: contentType }] });
      return { ok: () => true };
    },
  };
  const newContext = vi.fn(async () => ({
    pages: () => [page], newPage: async () => page,
    newCDPSession: async () => ({ send, on: (_: string, cb: typeof paused) => { paused = cb; } }),
  }));
  const provider = new SteelProvider({
    apiKey: "test", connectOverCDP: async () => ({ close, newContext }) as never,
    client: { sessions: { release: async () => ({ success: released }) } } as never,
  });
  return { read: () => provider.readPublicDocument(session, target, Date.now() + 10_000), newContext, send, close, evaluate, provider };
}

it("reads a public document in the isolated page without leaking query strings or executing subrequests", async () => {
  const f = fixture(200, "text/html; charset=utf-8");
  await expect(f.read()).resolves.toEqual({
    title: "Example Domain", heading: "Example Domain", text: "Example Domain\nLearn more",
    links: [{ label: "Learn more", url: "https://iana.org/domains/example" }],
  });
  expect(f.newContext).toHaveBeenCalledWith({ javaScriptEnabled: false, acceptDownloads: false, serviceWorkers: "block" });
  for (const requestId of ["script", "post", "second"])
    expect(f.send).toHaveBeenCalledWith("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
  expect(f.close).toHaveBeenCalledOnce();
});

it.each([[302, "text/html"], [200, "application/octet-stream"], [403, "text/html"]] as const)(
  "rejects a disallowed response (%i, %s) even if the page appears successful", async (status, type) => {
    const f = fixture(status, type);
    await expect(f.read()).rejects.toThrow("STEEL_RESPONSE_FAILED");
    expect(f.evaluate).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledOnce();
  },
);

it("never reports a released browser on a negative provider acknowledgment", async () => {
  const f = fixture(200, "text/html", false);
  await expect(f.provider.release(session)).rejects.toThrow(/release/i);
});
