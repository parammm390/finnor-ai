# P3 · Interfaces

[E-012] Observed | location: [src/core/skills.ts:129-134,168-169,364,405-413,420,507-510](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L129) | confidence: high | raw snippet

```text
129  export interface LoadSkillsFromDirOptions {
130  /** Directory to scan for skills */
131  dir: string;
132  /** Source identifier for these skills */
133  source: string;
134  }
168  export function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult {
169  const { dir, source } = options;
364  export function formatSkillsForPrompt(skills: Skill[], fileReadTool: "read" | "bash" | "indirect" = "read"): string {
405  export interface LoadSkillsOptions {
406  /** Working directory for project-local skills. */
407  cwd: string;
408  /** Agent config directory for global skills. */
409  agentDir: string;
410  /** Explicit skill paths (files or directories) */
411  skillPaths: string[];
412  /** Include default skills directories. */
413  includeDefaults: boolean;
420  export function loadSkills(options: LoadSkillsOptions): LoadSkillsResult {
507  return {
508  skills: Array.from(skillMap.values()),
509  diagnostics: [...allDiagnostics, ...collisionDiagnostics],
510  };
```

[E-013] Observed | location: [src/core/agent-session.ts:181-186,192-198,2314-2318,2341,2419-2427](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/agent-session.ts#L181) | confidence: high | raw snippet

```text
181  export interface ParsedSkillBlock {
182  name: string;
183  location: string;
184  content: string;
185  userMessage: string | undefined;
186  }
192  export function parseSkillBlock(text: string): ParsedSkillBlock | null {
193  const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
194  if (!match) return null;
195  return {
196  name: match[1],
197  location: match[2],
198  content: match[3],
2314  private async _preparePrompt(
2315  text: string,
2316  options?: PromptOptions,
2317  ): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
2318  const expandPromptTemplates = options?.expandPromptTemplates ?? true;
2341  return { text: expandedText, images: currentImages };
2419  private _expandSkillCommand(text: string): string {
2420  if (!text.startsWith("/skill:")) return text;
2422  const spaceIndex = text.indexOf(" ");
2423  const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
2424  const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
2426  const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
2427  if (!skill) return text; // Unknown skill, pass through
```

[E-014] Observed | location: [src/core/resource-loader.ts:185,336-340,475-476,555,896-904](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/resource-loader.ts#L185) | confidence: high | raw snippet

```text
185  getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
336  skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
337  skills: Skill[];
338  diagnostics: ResourceDiagnostic[];
339  };
340  promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
475  getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
476  return { skills: this.skills, diagnostics: this.skillDiagnostics };
555  async reload(options?: ResourceLoaderReloadOptions): Promise<void> {
896  if (this.noSkills && skillPaths.length === 0) {
897  skillsResult = { skills: [], diagnostics: [] };
898  } else {
899  skillsResult = loadSkills({
900  cwd: this.cwd,
901  agentDir: this.agentDir,
902  skillPaths,
903  includeDefaults: false,
904  });
```
