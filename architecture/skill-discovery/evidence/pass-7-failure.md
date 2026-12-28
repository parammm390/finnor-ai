# P7 · Failure

[E-024] Observed | location: [src/core/skills.ts:202-206,238-245,272,289-290,297-301,305-307,330-331](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L202) | confidence: high | raw snippet

```text
202  if (entry.isSymbolicLink()) {
203  try {
204  isFile = statSync(fullPath).isFile();
205  } catch {
206  continue;
238  if (entry.isSymbolicLink()) {
239  try {
240  const stats = statSync(fullPath);
241  isDirectory = stats.isDirectory();
242  isFile = stats.isFile();
243  } catch {
244  // Broken symlink, skip it
245  continue;
272  } catch {}
289  diagnostics.push({ type: "warning", message, path: filePath });
290  return { skill: null, diagnostics };
297  if (isDeclaredSkill) {
298  const message = error instanceof Error ? error.message : "failed to parse skill file";
299  diagnostics.push({ type: "warning", message, path: filePath });
300  }
301  return { skill: null, diagnostics };
305  const hasDescription = typeof description === "string" && description.trim() !== "";
306  if (!isDeclaredSkill && !hasDescription) {
307  return { skill: null, diagnostics };
330  if (!hasDescription) {
331  return { skill: null, diagnostics };
```

[E-025] Observed | location: [src/core/agent-session.ts:2426-2431,2436-2441](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/agent-session.ts#L2426) | confidence: high | raw snippet

```text
2426  const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
2427  if (!skill) return text; // Unknown skill, pass through
2429  try {
2430  const content = readFileSync(skill.filePath, "utf-8");
2431  const body = stripFrontmatter(content).trim();
2436  this._extensionRunner.emitError({
2437  extensionPath: skill.filePath,
2438  event: "skill_expansion",
2439  error: err instanceof Error ? err.message : String(err),
2440  });
2441  return text; // Return original on error
```
