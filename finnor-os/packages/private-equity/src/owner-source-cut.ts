import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

interface SourceHash {
  path: string;
  sha256: string;
}
interface ClosedSourceRequest {
  paths: readonly string[];
  resolve: (files: SourceHash[]) => void;
  reject: (error: unknown) => void;
}

const pendingCuts = new Map<string, ClosedSourceRequest[]>();

/** Every caller joins before the first source read. The batch is detached
 * before touching disk, so a later caller always gets a fresh verification.
 * Each owner's complete path list and failure remain independent. */
export function readOwnerSourceCut(root: string, paths: readonly string[]): Promise<SourceHash[]> {
  return new Promise((resolveCut, reject) => {
    const request = { paths, resolve: resolveCut, reject };
    const pending = pendingCuts.get(root);
    if (pending) {
      pending.push(request);
      return;
    }
    const batch = [request];
    pendingCuts.set(root, batch);
    setImmediate(() => {
      pendingCuts.delete(root);
      const reads = new Map<string, Promise<string>>();
      for (const caller of batch) {
        const files = caller.paths.map(async path => {
          let digest = reads.get(path);
          if (!digest) {
            digest = readFile(resolve(root, path)).then(bytes => createHash("sha256").update(bytes).digest("hex"));
            reads.set(path, digest);
          }
          return { path, sha256: await digest };
        });
        void Promise.all(files).then(caller.resolve, caller.reject);
      }
    });
  });
}
