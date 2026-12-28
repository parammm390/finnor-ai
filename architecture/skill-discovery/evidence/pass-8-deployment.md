# P8 · Deployment

[E-026] Observed | location: [package.json:9-18,26-29,34-35,57,66,96](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/package.json#L9) | confidence: high | raw snippet

```text
9  "bin": {
10  "pi": "dist/bundle/cli.js"
11  },
12  "main": "./dist/index.js",
13  "types": "./dist/index.d.ts",
14  "exports": {
15  ".": {
16  "types": "./dist/index.d.ts",
17  "import": "./dist/index.js"
18  },
26  "examples",
27  "schemas",
28  "containerization.md",
29  "CHANGELOG.md"
34  "build:unbundled": "tsc -p tsconfig.build.json && node ../../scripts/package-files.mjs executable dist/cli.js dist/rpc-entry.js && npm run copy-assets",
35  "build:binary": "npm --prefix ../tui run build && npm --prefix ../telemetry run build && npm --prefix ../ai run build && npm --prefix ../agent run build && npm run build && bun build --compile --no-compile-autoload-bunfig --no-compile-autoload-dotenv --compile-autoload-package-json ./dist/bun/cli.js ./src/utils/image-resize-worker.ts ./src/extensions/codemode/worker.ts --outfile dist/pi && npm run copy-binary-assets",
57  "ignore": "7.0.8",
66  "yaml": "2.9.0"
96  "node": ">=22.19.0"
```

[E-027] Observed | location: [src/core/skills.ts:1,55,286,425](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L1) | confidence: high | raw snippet

```text
1  import { existsSync, readdirSync, readFileSync, statSync } from "fs";
55  const content = readFileSync(ignorePath, "utf-8");
286  rawContent = readFileSync(filePath, "utf-8");
425  const resolvedAgentDir = resolvePath(agentDir ?? getAgentDir());
```

[E-028] Observed | location: [src/core/resource-loader.ts:555,570,600,604,649-650,899-904](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/resource-loader.ts#L555) | confidence: high | raw snippet

```text
555  async reload(options?: ResourceLoaderReloadOptions): Promise<void> {
570  await this.settingsManager.reload();
600  const enabledSkillResources = getEnabledResources(resolvedPaths.skills);
604  const enabledSkills = enabledSkillResources.map((resource) => this.mapSkillPath(resource, metadataByPath));
649  this.lastSkillPaths = skillPaths;
650  this.updateSkillsFromPaths(skillPaths, metadataByPath);
899  skillsResult = loadSkills({
900  cwd: this.cwd,
901  agentDir: this.agentDir,
902  skillPaths,
903  includeDefaults: false,
904  });
```
