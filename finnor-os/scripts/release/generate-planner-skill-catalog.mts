import { readFile, writeFile } from "node:fs/promises";
import { CreateTaskSchema } from "../../packages/domain-plugins/universal-actions/schemas";
import { AnalysisQuerySchema } from "../../packages/shared-types/src/operational-queries";
import { Answer, Table, Shape, Bindings } from "../../packages/capability-evolution/src/analysis";
import { Terms, Schedule, schemaDigest } from "../../packages/capability-evolution/src/planner-skills";

// This is the build-time compatibility envelope. No draft or Markdown file
// becomes a method by existing on disk. Tenant catalogs live in reviewed runs.
const target = new URL("../../packages/orchestration/src/capabilities/planner-skill-catalog.json", import.meta.url);
const catalog =
  JSON.stringify(
    {
      schema: "finnor.planner-compatibility.v1",
      actions: { create_task: schemaDigest(CreateTaskSchema) },
      operations: {
        reviewed_analysis_v1: {
          input: schemaDigest(Table),
          bindings: schemaDigest(Bindings),
          output: schemaDigest(Answer),
          query: schemaDigest(AnalysisQuerySchema),
          shape: schemaDigest(Shape),
        },
        canonical_volume_schedule: { input: schemaDigest(Terms), output: schemaDigest(Schedule) },
      },
    },
    null,
    2,
  ) + "\n";
if (process.argv.includes("--check")) {
  if ((await readFile(target, "utf8")) !== catalog) throw Error("PLANNER_SKILL_CATALOG_STALE");
} else await writeFile(target, catalog);
