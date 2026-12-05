import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { registerHooks } from "node:module";
import type pg from "pg";

/** Fixture dependency injection only. The production control owner needs query;
 * it never receives a synthetic implementation of its own lease/write methods. */
export type ControlQueryable = Pick<pg.Pool, "query">;
type ControlOwner = typeof import("../../packages/db/compute-control.ts");

const selectedQueryable = new AsyncLocalStorage<ControlQueryable>();
let ownerPromise: Promise<ControlOwner> | undefined;

/** Both the paired cost driver and live qualifier enter this same context. An
 * async operation retains its own queryable even while another fixture awaits. */
export function withControlQueryable<T>(queryable: ControlQueryable, run: () => Promise<T>): Promise<T> {
  return selectedQueryable.run(queryable, run);
}

/** This exact getter replaces only the owner's ./index import. There is no
 * ambient/global fallback and no production DATABASE_URL is consulted. */
export function getPool(): ControlQueryable {
  const queryable = selectedQueryable.getStore();
  assert.ok(queryable, "Compute control fixture requires an explicit queryable context");
  return queryable;
}

/** A single harness-side owner loader is shared by driver and qualifier. The
 * cached owner therefore always imports the same AsyncLocalStorage getter.
 * Helpers, SQL, parameters, fences and deadlines execute their actual owner
 * source; only its pool dependency is adapted for disposable fixtures. */
export function loadComputeControlOwner(): Promise<ControlOwner> {
  ownerPromise ??= (async () => {
    const ownerUrl = new URL("../../packages/db/compute-control.ts", import.meta.url).href;
    const adapterUrl = import.meta.url;
    const hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL === ownerUrl && (specifier === "./index" || specifier === "./index.ts")) {
          return { url: adapterUrl, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
    });
    try { return await import(ownerUrl) as ControlOwner; }
    finally { hook.deregister(); }
  })();
  return ownerPromise;
}
