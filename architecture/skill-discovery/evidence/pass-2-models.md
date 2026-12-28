# P2 · Models

[E-008] Observed | location: [src/core/skills.ts:67-85](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L67) | confidence: high | raw snippet

```text
67  export interface SkillFrontmatter {
68  name?: string;
69  description?: string;
70  "disable-model-invocation"?: boolean;
71  [key: string]: unknown;
72  }
74  export interface Skill {
75  name: string;
76  description: string;
77  filePath: string;
78  baseDir: string;
79  sourceInfo: SourceInfo;
80  disableModelInvocation: boolean;
81  }
83  export interface LoadSkillsResult {
84  skills: Skill[];
85  diagnostics: ResourceDiagnostic[];
```

[E-009] Observed | location: [src/core/source-info.ts:4-18](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/source-info.ts#L4) | confidence: high | raw snippet

```text
4  export type SourceScope = "user" | "project" | "temporary";
5  export type SourceOrigin = "package" | "top-level";
7  export interface SourceInfo {
8  path: string;
9  source: string;
10  scope: SourceScope;
11  origin: SourceOrigin;
12  baseDir?: string;
13  changelogPath?: string;
14  }
16  export interface SourcePackageIdentity {
17  source: string;
18  scope: SourceScope;
```

[E-010] Observed | location: [src/core/diagnostics.ts:1-15](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/diagnostics.ts#L1) | confidence: high | raw snippet

```text
1  export interface ResourceCollision {
2  resourceType: "extension" | "skill" | "prompt" | "theme";
3  name: string; // skill name, command/tool/flag name, prompt name, theme name
4  winnerPath: string;
5  loserPath: string;
6  winnerSource?: string; // e.g., "npm:foo", "git:...", "local"
7  loserSource?: string;
8  }
10  export interface ResourceDiagnostic {
11  type: "warning" | "error" | "collision";
12  message: string;
13  path?: string;
14  collision?: ResourceCollision;
15  }
```

[E-011] Observed | location: [src/core/skills.ts:11,14,95,99,103,107,120-123](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L11) | confidence: high | raw snippet

```text
11  const MAX_NAME_LENGTH = 64;
14  const MAX_DESCRIPTION_LENGTH = 1024;
95  if (name.length > MAX_NAME_LENGTH) {
99  if (!/^[a-z0-9-]+$/.test(name)) {
103  if (name.startsWith("-") || name.endsWith("-")) {
107  if (name.includes("--")) {
120  if (typeof description !== "string" || description.trim() === "") {
121  errors.push("description is required");
122  } else if (description.length > MAX_DESCRIPTION_LENGTH) {
123  errors.push(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`);
```
