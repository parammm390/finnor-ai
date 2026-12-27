import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { relative } from "node:path";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Estimate test-body time and include the per-file cost of isolated Vitest
// imports. Discovery supplies the entire file set, including new tests.
// Rounded medians from Actions runs 49340743164, 48971933849 and 48948676602.
// The setup estimate includes imports, teardown and reporter overhead.
const isolatedFileSetupMs = 1_200;
const suiteWeightsMs = new Map(Object.entries({
  // Seven isolated queues, migrated databases, real workers and a replay after SIGKILL.
  "tests/integration/mandate-destination.test.ts": 520_000,
  "tests/integration/pe-objective-world-scope.test.ts": 199_000,
  "tests/integration/economic-attribution-owner.e2e.test.ts": 58_000,
  "tests/integration/scope2-crash-matrix.test.ts": 29_000,
  "tests/integration/private-equity-p5-ic-runtime.test.ts": 22_000,
  "tests/integration/computer-execution-fabric.test.ts": 16_000,
  "tests/performance/underwriting-performance.test.ts": 14_000,
  "tests/integration/capability-discovery-http.test.ts": 13_000,
  "tests/integration/vapi-status-update-notify.test.ts": 10_000,
  "tests/integration/artifact-os.test.ts": 10_000,
  "tests/integration/production-protected-runtime-probe.test.ts": 10_000,
  "tests/integration/private-equity-phase4.test.ts": 10_000,
  "tests/integration/backup-restore.test.ts": 9_000,
  "tests/integration/private-equity-p7-upgrade.test.ts": 7_000,
  "tests/integration/private-equity-p4-underwriting.test.ts": 6_000,
  "tests/integration/private-equity-phase2.test.ts": 6_000,
  "tests/integration/private-equity-upgrade.test.ts": 6_000,
  "tests/integration/private-equity-scope4-digital-twin.test.ts": 6_000,
  "tests/integration/recovery-receipts.test.ts": 5_000,
  "tests/integration/runtime-database-role-isolation.test.ts": 5_000,
  "tests/integration/phase7-performance.test.ts": 5_000,
  "tests/integration/field-test-attribution-ledger.e2e.test.ts": 5_000,
  "tests/integration/scope1-orchestration-concurrency.test.ts": 5_000,
  "tests/integration/single-action-runtime-bridge.test.ts": 5_000,
}));

class BackendSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;

    const scheduled = files.map((file) => {
      const path = relative(root, file.moduleId).replaceAll("\\", "/");
      return { file, path, weight: isolatedFileSetupMs + (suiteWeightsMs.get(path) ?? 500) };
    });
    scheduled.sort((a, b) => b.weight - a.weight || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const groups = Array.from({ length: shard.count }, () => ({ total: 0, files: [] as TestSpecification[] }));
    for (const suite of scheduled) {
      const group = groups.reduce((least, current) => current.total < least.total ? current : least);
      group.files.push(suite.file);
      group.total += suite.weight;
    }
    return groups[shard.index - 1]!.files;
  }
}

// Vite's bare string aliases also match subpaths. Put canonical package exports
// first so @finnor/memory/evidence never becomes src/index.ts/evidence, etc.
const ownerSubpaths = Object.fromEntries(
  ["computer", "memory", "orchestration", "workflow-runtime", "tools"].flatMap((owner) => {
    const manifest = JSON.parse(readFileSync(r(`./packages/${owner}/package.json`), "utf8"));
    return Object.entries(manifest.exports as Record<string, { import: string }>)
      .filter(([subpath]) => subpath.startsWith("./"))
      .map(([subpath, target]) => {
        if (typeof target.import !== "string") throw new Error(`Missing runtime owner export: ${owner}${subpath}`);
        return [`${manifest.name}/${subpath.slice(2)}`, r(`./packages/${owner}/${target.import}`)];
      });
  }),
);

export default defineConfig({
  // finnor-os is a backend monorepo with zero CSS of its own, but Vite's CSS plugin
  // eagerly resolves a postcss config at server-init time regardless of `test.css` --
  // `postcss-load-config`'s searchPath starts at finnor-os and, finding no config here,
  // walks UP into the marketing site's postcss.config.js at the true repo root
  // (finnor-os/ lives nested inside it), which needs `tailwindcss` -- a dependency this
  // workspace's own `npm ci` never installs. Worked locally by accident only because the
  // repo root's own node_modules (installed separately for marketing-site work) happened
  // to already have it; crashed for real on a clean CI checkout with `Cannot find module
  // 'tailwindcss'`, the first real signal from this repo's first-ever green CI run.
  // Passing a literal (empty) postcss config here bypasses the filesystem search
  // entirely -- verified by reproducing the exact CI crash locally (temporarily hiding
  // node_modules/tailwindcss) before and after this fix.
  css: { postcss: { plugins: [] } },
  resolve: {
    alias: {
      ...ownerSubpaths,
      "@finnor/shared-types/src": r("./packages/shared-types/src"),
      "@finnor/shared-types": r("./packages/shared-types/src/index.ts"),
      "@finnor/policy-schema": r("./packages/policy-schema/src/index.ts"),
      // Deep subpath imports (apps/api's admin/migrate route uses these two) — must
      // come before the bare "@finnor/db" entry below since Vite's object-form alias
      // resolves in listed order and a bare key would otherwise never get reached for
      // these more specific ones if it matched first.
      "@finnor/db/migrate": r("./packages/db/migrate.ts"),
      "@finnor/db/seed": r("./packages/db/seed.ts"),
      "@finnor/db/migrations-bundle": r("./packages/db/migrations-bundle.ts"),
      "@finnor/db/compute-governor": r("./packages/db/compute-governor.ts"),
      "@finnor/db": r("./packages/db/index.ts"),
      "@finnor/authority": r("./packages/authority/src/index.ts"),
      "@finnor/computer": r("./packages/computer/src/index.ts"),
      "@finnor/data-platform": r("./packages/data-platform/src/index.ts"),
      "@finnor/import-engine": r("./packages/import-engine/src/index.ts"),
      "@finnor/workflow-runtime": r("./packages/workflow-runtime/src/index.ts"),
      "@finnor/memory": r("./packages/memory/src/index.ts"),
      "@finnor/security": r("./packages/security/src/index.ts"),
      "@finnor/tools/llm": r("./packages/tools/src/llm.ts"),
      "@finnor/tools/registry": r("./packages/tools/src/registry.ts"),
      "@finnor/tools/firecrawl": r("./packages/tools/src/firecrawl.ts"),
      "@finnor/tools": r("./packages/tools/src/index.ts"),
      "@finnor/orchestration": r("./packages/orchestration/src/index.ts"),
      "@finnor/read-models": r("./packages/read-models/src/index.ts"),
      "@finnor/private-equity/src": r("./packages/private-equity/src"),
      "@finnor/private-equity": r("./packages/private-equity/src/index.ts"),
      "@finnor/underwriting": r("./packages/underwriting/src/index.ts"),
      "@finnor/provider-microsoft365": r("./packages/provider-microsoft365/src/index.ts"),
      "@finnor/ooxml": r("./packages/ooxml/src/index.ts"),
      "@finnor/spreadsheet-ir": r("./packages/spreadsheet-ir/src/index.ts"),
      "@finnor/document-ir": r("./packages/document-ir/src/index.ts"),
      "@finnor/presentation-ir": r("./packages/presentation-ir/src/index.ts"),
      "@finnor/artifacts/src": r("./packages/artifacts/src"),
      "@finnor/artifacts": r("./packages/artifacts/src/index.ts"),
      "@finnor/plugins-shared": r("./packages/domain-plugins/shared/plugin-interface.ts"),
    },
  },
  test: {
    // Keep package-local contract tests in the default suite. Restricting discovery
    // to tests/ silently skipped the orchestration trace sanitizer and ops-overview
    // plugin tests even though `npm test` appeared green.
    include: ["tests/**/*.test.ts", "packages/**/*.test.ts", "apps/**/*.test.ts"],
    setupFiles: ["./tests/vertical-fixture-setup.ts"],
    testTimeout: 30_000,
    pool: "forks",
    sequence: { sequencer: BackendSequencer },
    // Integration tests share ONE real database (migrations, jobs table, tenant rows).
    // Running test files in parallel races on shared mutable state (and on catalog-level
    // DDL like ALTER ROLE during migrate()) — serialize files, keep tests within a file
    // concurrent since those were written to be independent of each other.
    fileParallelism: false,
  },
});
