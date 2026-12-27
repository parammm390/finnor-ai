# P1 · Structure

[E-005] Observed | location: [src/core/skills.ts:47,168-169,215,256,266,295,436](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L47) | confidence: high | raw snippet

```text
47  function addIgnoreRules(ig: IgnoreMatcher, dir: string, rootDir: string): void {
168  export function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult {
169  const { dir, source } = options;
215  const result = loadSkillFromFile(fullPath, source);
256  const subResult = loadSkillsFromDirInternal(fullPath, source, false, ig, root);
266  const result = loadSkillFromFile(fullPath, source);
295  ({ frontmatter } = parseFrontmatter<SkillFrontmatter>(rawContent));
436  const realPath = getResourcePathKey(skill.filePath);
```

[E-006] Observed | location: [src/core/agent-session.ts:1886,1891,2337-2338,2426,2430-2431](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/agent-session.ts#L1886) | confidence: high | raw snippet

```text
1886  const loadedSkills = this._resourceLoader.getSkills().skills;
1891  skills: loadedSkills,
2337  expandedText = this._expandSkillCommand(expandedText);
2338  expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
2426  const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
2430  const content = readFileSync(skill.filePath, "utf-8");
2431  const body = stripFrontmatter(content).trim();
```

[E-007] Observed | location: [src/core/resource-loader.ts:523-527,649-650,894,899,906-914](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/resource-loader.ts#L523) | confidence: high | raw snippet

```text
523  this.lastSkillPaths = this.mergePaths(
524  this.lastSkillPaths,
525  skillPaths.map((entry) => entry.path),
526  );
527  this.updateSkillsFromPaths(this.lastSkillPaths, this.resourceMetadataByPath);
649  this.lastSkillPaths = skillPaths;
650  this.updateSkillsFromPaths(skillPaths, metadataByPath);
894  private updateSkillsFromPaths(skillPaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
899  skillsResult = loadSkills({
906  const resolvedSkills = this.skillsOverride ? this.skillsOverride(skillsResult) : skillsResult;
907  this.skills = resolvedSkills.skills.map((skill) => ({
908  ...skill,
909  sourceInfo:
910  this.findSourceInfoForPath(skill.filePath, this.extensionSkillSourceInfos, metadataByPath) ??
911  skill.sourceInfo ??
912  this.getDefaultSourceInfoForPath(skill.filePath),
913  }));
914  this.skillDiagnostics = resolvedSkills.diagnostics;
```
