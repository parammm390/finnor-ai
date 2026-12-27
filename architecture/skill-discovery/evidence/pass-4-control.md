# P4 · Control

[E-015] Observed | location: [src/core/skills.ts:183-185,188-189,194-196,202,211,215,220,224,229,238,251,255-256,262,266](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L183) | confidence: high | raw snippet

```text
183  if (!existsSync(dir)) {
184  return { skills, diagnostics };
185  }
188  const ig = ignoreMatcher ?? ignore();
189  addIgnoreRules(ig, dir, root);
194  for (const entry of entries) {
195  if (entry.name !== "SKILL.md") {
196  continue;
202  if (entry.isSymbolicLink()) {
211  if (!isFile || ig.ignores(relPath)) {
215  const result = loadSkillFromFile(fullPath, source);
220  return { skills, diagnostics };
224  if (entry.name.startsWith(".")) {
229  if (entry.name === "node_modules") {
238  if (entry.isSymbolicLink()) {
251  if (ig.ignores(ignorePath)) {
255  if (isDirectory) {
256  const subResult = loadSkillsFromDirInternal(fullPath, source, false, ig, root);
262  if (!isFile || !includeRootFiles || !entry.name.endsWith(".md")) {
266  const result = loadSkillFromFile(fullPath, source);
```

[E-016] Observed | location: [src/core/skills.ts:286,295,304-307,320-321,330-331,336-341](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L286) | confidence: high | raw snippet

```text
286  rawContent = readFileSync(filePath, "utf-8");
295  ({ frontmatter } = parseFrontmatter<SkillFrontmatter>(rawContent));
304  const description = frontmatter.description;
305  const hasDescription = typeof description === "string" && description.trim() !== "";
306  if (!isDeclaredSkill && !hasDescription) {
307  return { skill: null, diagnostics };
320  const frontmatterName = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
321  const name = frontmatterName || parentDirName;
330  if (!hasDescription) {
331  return { skill: null, diagnostics };
336  name: copyString(name),
337  description: copyString(description),
338  filePath,
339  baseDir: skillDir,
340  sourceInfo: createSkillSourceInfo(filePath, skillDir, source),
341  disableModelInvocation: frontmatter["disable-model-invocation"] === true,
```

[E-017] Observed | location: [src/core/agent-session.ts:2318,2322-2330,2332,2336-2338,2341,2420-2427,2430-2433](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/agent-session.ts#L2318) | confidence: high | raw snippet

```text
2318  const expandPromptTemplates = options?.expandPromptTemplates ?? true;
2322  const processedInput = await this._runInputHandlers(
2323  text,
2324  options?.images,
2325  options?.source ?? "interactive",
2326  this.isStreaming ? options?.streamingBehavior : undefined,
2327  );
2328  if (!processedInput) {
2329  preflightResult?.("handled");
2330  return undefined;
2332  const { text: currentText, images: currentImages } = processedInput;
2336  if (expandPromptTemplates) {
2337  expandedText = this._expandSkillCommand(expandedText);
2338  expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
2341  return { text: expandedText, images: currentImages };
2420  if (!text.startsWith("/skill:")) return text;
2422  const spaceIndex = text.indexOf(" ");
2423  const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
2424  const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
2426  const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
2427  if (!skill) return text; // Unknown skill, pass through
2430  const content = readFileSync(skill.filePath, "utf-8");
2431  const body = stripFrontmatter(content).trim();
2432  const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
2433  return args ? `${skillBlock}\n\n${args}` : skillBlock;
```

[E-018] Observed | location: [src/core/skills.ts:365-368,373-378,383-388,398-402](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L365) | confidence: high | raw snippet

```text
365  const visibleSkills = skills.filter((s) => !s.disableModelInvocation);
367  if (visibleSkills.length === 0) {
368  return "";
373  fileReadTool === "read"
374  ? "Use the read tool to load a skill's file when the task matches its description."
375  : fileReadTool === "bash"
376  ? "Use bash to load a skill's file when the task matches its description."
377  : "Load a skill's file when the task matches its description.",
378  "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
383  for (const skill of visibleSkills) {
384  lines.push("  <skill>");
385  lines.push(`    <name>${escapeXml(skill.name)}</name>`);
386  lines.push(`    <description>${escapeXml(skill.description)}</description>`);
387  lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
388  lines.push("  </skill>");
398  .replace(/&/g, "&amp;")
399  .replace(/</g, "&lt;")
400  .replace(/>/g, "&gt;")
401  .replace(/"/g, "&quot;")
402  .replace(/'/g, "&apos;");
```
