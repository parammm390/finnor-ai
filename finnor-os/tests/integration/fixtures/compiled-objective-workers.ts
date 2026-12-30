import { spawn } from "node:child_process";
import { build, transform } from "esbuild";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

// Build the actual worker entry points once per suite, as for an installed
// worker. Every kill and redelivery still starts an independent Node process
// with its own connections, module state and original execution deadline.
export async function compileObjectiveWorkers() {
  const cache = join(process.cwd(), "node_modules", ".cache");
  await mkdir(cache, { recursive: true });
  const outdir = await mkdtemp(join(cache, "objective-workers-"));
  const close = () => rm(outdir, { recursive: true, force: true });
  try {
    await build({
      entryPoints: ["scope2-crash-child", "mission-worker", "mission-heartbeat"].map(name => `tests/integration/fixtures/${name}.ts`),
      outdir, outExtension: { ".js": ".cjs" }, tsconfig: "tsconfig.json",
      platform: "node", target: "node22", format: "cjs", bundle: true, minify: true,
      plugins: [{
        name: "local-worker-sources",
        setup(plugin) {
          // Keep installed drivers, transports and native modules in place.
          plugin.onResolve({ filter: /^[^./]/ }, ({ path }) =>
            path.startsWith("@finnor/") ? undefined : { path, external: true });
          plugin.onLoad({ filter: /\.[cm]?[jt]s$/ }, async ({ path }) => {
            if (path.includes(`${sep}node_modules${sep}`)) return;
            const source = await readFile(path, "utf8");
            if (!source.includes("import.meta")) return;
            const { code } = await transform(source, {
              loader: path.endsWith("ts") ? "ts" : "js", target: "node22",
              define: { "import.meta.url": JSON.stringify(pathToFileURL(path).href),
                "import.meta.dirname": JSON.stringify(dirname(path)) },
            });
            return { contents: code, loader: "js", resolveDir: dirname(path) };
          });
        },
      }],
    });
    return { crash: join(outdir, "scope2-crash-child.cjs"), mission: join(outdir, "mission-worker.cjs"),
      heartbeat: join(outdir, "mission-heartbeat.cjs"), close };
  } catch (error) {
    await close();
    throw error;
  }
}

// This child never claims a job. Disconnect also closes it on an unexpected
// parent exit. The caller still checks real readiness and the drain result.
export async function startFixtureHeartbeat(entry: string) {
  const worker = spawn(process.execPath, [entry], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = new Promise<number | null>(resolve => {
    worker.once("exit", resolve);
    worker.once("error", () => resolve(null));
  });
  const started = new Promise<unknown>(resolve => worker.once("message", resolve));
  async function bounded<T>(operation: Promise<T>) {
    const timer = setTimeout(() => worker.kill("SIGKILL"), 15_000);
    try { return await operation; }
    finally { clearTimeout(timer); }
  }
  if (await bounded(Promise.race([started, exited])) !== "started") {
    if (worker.connected) worker.disconnect();
    await bounded(exited);
    throw new Error("Readiness worker did not start");
  }
  return {
    async markDraining() {
      if (worker.connected) worker.disconnect();
      if (await bounded(exited) !== 0) throw new Error("Readiness worker did not drain cleanly");
    },
  };
}
