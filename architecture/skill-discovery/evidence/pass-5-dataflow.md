# P5 · Dataflow

[E-019] Observed | location: [src/core/skills.ts:427-430,433-440,443-448,452-453,457-458,463-465,479-480,507-510](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L427) | confidence: high | raw snippet

```text
427  const skillMap = new Map<string, Skill>();
428  const realPathSet = new Set<string>();
429  const allDiagnostics: ResourceDiagnostic[] = [];
430  const collisionDiagnostics: ResourceDiagnostic[] = [];
433  allDiagnostics.push(...result.diagnostics);
434  for (const skill of result.skills) {
435  // Resolve symlinks to detect duplicate files
436  const realPath = getResourcePathKey(skill.filePath);
438  // Skip silently if we've already loaded this exact file (via symlink)
439  if (realPathSet.has(realPath)) {
440  continue;
443  const existing = skillMap.get(skill.name);
444  if (existing) {
445  collisionDiagnostics.push({
446  type: "collision",
447  message: `name "${skill.name}" collision`,
448  path: skill.filePath,
452  winnerPath: existing.filePath,
453  loserPath: skill.filePath,
457  skillMap.set(skill.name, skill);
458  realPathSet.add(realPath);
463  if (includeDefaults) {
464  addSkills(loadSkillsFromDirInternal(join(resolvedAgentDir, "skills"), "user", true));
465  addSkills(loadSkillsFromDirInternal(resolve(resolvedCwd, CONFIG_DIR_NAME, "skills"), "project", true));
479  for (const rawPath of skillPaths) {
480  const resolvedPath = resolvePath(rawPath, resolvedCwd, { trim: true });
507  return {
508  skills: Array.from(skillMap.values()),
509  diagnostics: [...allDiagnostics, ...collisionDiagnostics],
510  };
```

[E-020] Observed | location: [src/core/resource-loader.ts:452,461,475-476,569-570,583,645-650,906-914](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/resource-loader.ts#L452) | confidence: high | raw snippet

```text
452  this.skills = [];
461  this.lastSkillPaths = [];
475  getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
476  return { skills: this.skills, diagnostics: this.skillDiagnostics };
569  // reload() preserves SettingsManager.projectTrusted and reloads settings for that trust state.
570  await this.settingsManager.reload();
583  this.extensionSkillSourceInfos = new Map();
645  const skillPaths = this.noSkills
646  ? this.mergePaths(cliEnabledSkills, this.additionalSkillPaths)
647  : this.mergePaths([...cliEnabledSkills, ...enabledSkills], this.additionalSkillPaths);
649  this.lastSkillPaths = skillPaths;
650  this.updateSkillsFromPaths(skillPaths, metadataByPath);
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

[E-021] Observed | location: [src/core/source-info.ts:45-49](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/source-info.ts#L45) | confidence: high | raw snippet

```text
45  /** Key for deduplicating resource paths: synthetic paths as-is, file paths via realpath and platform casing. */
46  export function getResourcePathKey(path: string): string {
47  return isSyntheticPath(path) ? path : getPathComparisonKey(canonicalizePath(path));
48  }
```
