# P0 · Inventory

Access was a read-only public MIT source checkout of the skill-loader boundary. Source type is a codebase with local test output. The revision is [295ba95efc37a1096fe9aea1f6ee518447968008](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/). Paths are relative to the coding-agent package. The license accompanies the extracts. The scope excludes unrelated CLI features, remote services, deployment hosts and private data.

[E-001] Observed | location: [docs/skills.md:3,43,45,53,65](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/docs/skills.md#L3) | confidence: high | raw snippet

```text
3  Skills give Pi specialized instructions and supporting files for a particular kind of work. Pi advertises each available skill by name and description, then loads its full instructions only when the task calls for them.
43  At startup, Pi scans configured skill locations and adds each skill’s name, description, and path to the system prompt. It does not add the full instructions.
45  When a task matches, the model reads `SKILL.md` and follows its instructions. This keeps detailed guidance out of context until it is needed. A model might fail to load a relevant skill, so use `/skill:name` when you need to force it.
53  Set `disable-model-invocation: true` in frontmatter when a skill should be available only through its explicit command. The `enableSkillCommands` [setting](settings.md) controls whether skill commands appear in interactive command discovery; manually entered `/skill:name` commands still work.
65  Project skills can instruct the model to run scripts or modify files. Review unfamiliar skills and their supporting files before granting project trust.
```

[E-002] Observed | location: [package.json:5-13,89,96](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/package.json#L5) | confidence: high | raw snippet

```text
5  "type": "module",
6  "piConfig": {
7  "configDir": ".pi"
8  },
9  "bin": {
10  "pi": "dist/bundle/cli.js"
11  },
12  "main": "./dist/index.js",
13  "types": "./dist/index.d.ts",
89  "license": "MIT",
96  "node": ">=22.19.0"
```

[E-003] Observed | location: [src/core/skills.ts:1-8,16,168,364,420](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L1) | confidence: high | raw snippet

```text
1  import { existsSync, readdirSync, readFileSync, statSync } from "fs";
2  import ignore from "ignore";
3  import { basename, dirname, join, relative, resolve, sep } from "path";
4  import { CONFIG_DIR_NAME, getAgentDir } from "../config.ts";
5  import { parseFrontmatter } from "../utils/frontmatter.ts";
6  import { isPathWithin, resolvePath } from "../utils/paths.ts";
7  import type { ResourceDiagnostic } from "./diagnostics.ts";
8  import { createSyntheticSourceInfo, getResourcePathKey, type SourceInfo } from "./source-info.ts";
16  const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];
168  export function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult {
364  export function formatSkillsForPrompt(skills: Skill[], fileReadTool: "read" | "bash" | "indirect" = "read"): string {
420  export function loadSkills(options: LoadSkillsOptions): LoadSkillsResult {
```

[E-004] Observed | location: [src/core/resource-loader.ts:185,555,645-650](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/resource-loader.ts#L185) | confidence: high | raw snippet

```text
185  getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
555  async reload(options?: ResourceLoaderReloadOptions): Promise<void> {
645  const skillPaths = this.noSkills
646  ? this.mergePaths(cliEnabledSkills, this.additionalSkillPaths)
647  : this.mergePaths([...cliEnabledSkills, ...enabledSkills], this.additionalSkillPaths);
649  this.lastSkillPaths = skillPaths;
650  this.updateSkillsFromPaths(skillPaths, metadataByPath);
```
