# P6 · Runtime

[E-022] Observed | location: [src/core/agent-session.ts:2434-2441](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/agent-session.ts#L2434) | confidence: high | raw snippet

```text
2434  } catch (err) {
2435  // Emit error like extension commands do
2436  this._extensionRunner.emitError({
2437  extensionPath: skill.filePath,
2438  event: "skill_expansion",
2439  error: err instanceof Error ? err.message : String(err),
2440  });
2441  return text; // Return original on error
```

[E-023] Observed | location: [src/core/skills.ts:288-290,297-301,315-316,325-326,481-483,499,502-503](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/src/core/skills.ts#L288) | confidence: high | raw snippet

```text
288  const message = error instanceof Error ? error.message : "failed to read skill file";
289  diagnostics.push({ type: "warning", message, path: filePath });
290  return { skill: null, diagnostics };
297  if (isDeclaredSkill) {
298  const message = error instanceof Error ? error.message : "failed to parse skill file";
299  diagnostics.push({ type: "warning", message, path: filePath });
300  }
301  return { skill: null, diagnostics };
315  for (const error of descErrors) {
316  diagnostics.push({ type: "warning", message: error, path: filePath });
325  for (const error of nameErrors) {
326  diagnostics.push({ type: "warning", message: error, path: filePath });
481  if (!existsSync(resolvedPath)) {
482  allDiagnostics.push({ type: "warning", message: "skill path does not exist", path: resolvedPath });
483  continue;
499  allDiagnostics.push({ type: "warning", message: "skill path is not a markdown file", path: resolvedPath });
502  const message = error instanceof Error ? error.message : "failed to read skill path";
503  allDiagnostics.push({ type: "warning", message, path: resolvedPath });
```

[E-029] Observed | location: evidence/loader-test.log:33 | confidence: high | raw snippet

```text
Tests  28 passed (28)
```

[E-030] Observed | location: [test/skills.test.ts:31](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L31) | confidence: high | raw snippet

```text
31  it("should load a valid skill", () => {
```

[E-031] Observed | location: [test/skills.test.ts:44](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L44) | confidence: high | raw snippet

```text
44  it("should allow names that don't match parent directory", () => {
```

[E-032] Observed | location: [test/skills.test.ts:57](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L57) | confidence: high | raw snippet

```text
57  it("should warn when name contains invalid characters", () => {
```

[E-033] Observed | location: [test/skills.test.ts:67](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L67) | confidence: high | raw snippet

```text
67  it("should warn when name exceeds 64 characters", () => {
```

[E-034] Observed | location: [test/skills.test.ts:77](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L77) | confidence: high | raw snippet

```text
77  it("should warn and skip skill when description is missing", () => {
```

[E-035] Observed | location: [test/skills.test.ts:87](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L87) | confidence: high | raw snippet

```text
87  it("should ignore unknown frontmatter fields", () => {
```

[E-036] Observed | location: [test/skills.test.ts:97](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L97) | confidence: high | raw snippet

```text
97  it("should load nested skills recursively", () => {
```

[E-037] Observed | location: [test/skills.test.ts:108](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L108) | confidence: high | raw snippet

```text
108  it("should prefer a directory's root SKILL.md over nested SKILL.md files", () => {
```

[E-038] Observed | location: [test/skills.test.ts:120](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L120) | confidence: high | raw snippet

```text
120  it("should skip files without frontmatter", () => {
```

[E-039] Observed | location: [test/skills.test.ts:131](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L131) | confidence: high | raw snippet

```text
131  it("should warn and skip skill when YAML frontmatter is invalid", () => {
```

[E-040] Observed | location: [test/skills.test.ts:141](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L141) | confidence: high | raw snippet

```text
141  it("should preserve multiline descriptions from YAML", () => {
```

[E-041] Observed | location: [test/skills.test.ts:153](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L153) | confidence: high | raw snippet

```text
153  it("should warn when name contains consecutive hyphens", () => {
```

[E-042] Observed | location: [test/skills.test.ts:163](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L163) | confidence: high | raw snippet

```text
163  it("should load all skills from fixture directory", () => {
```

[E-043] Observed | location: [test/skills.test.ts:175](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L175) | confidence: high | raw snippet

```text
175  it("should return empty for non-existent directory", () => {
```

[E-044] Observed | location: [test/skills.test.ts:185](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L185) | confidence: high | raw snippet

```text
185  it("should use parent directory name when name not in frontmatter", () => {
```

[E-045] Observed | location: [test/skills.test.ts:198](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L198) | confidence: high | raw snippet

```text
198  it("should parse disable-model-invocation frontmatter field", () => {
```

[E-046] Observed | location: [test/skills.test.ts:213](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L213) | confidence: high | raw snippet

```text
213  it("should default disableModelInvocation to false when not specified", () => {
```

[E-047] Observed | location: [test/skills.test.ts:225](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L225) | confidence: high | raw snippet

```text
225  it("should return empty string for no skills", () => {
```

[E-048] Observed | location: [test/skills.test.ts:230](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L230) | confidence: high | raw snippet

```text
230  it("should format skills as XML", () => {
```

[E-049] Observed | location: [test/skills.test.ts:250](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L250) | confidence: high | raw snippet

```text
250  it("should include intro text before XML", () => {
```

[E-050] Observed | location: [test/skills.test.ts:268](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L268) | confidence: high | raw snippet

```text
268  it("should escape XML special characters", () => {
```

[E-051] Observed | location: [test/skills.test.ts:285](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L285) | confidence: high | raw snippet

```text
285  it("should format multiple skills", () => {
```

[E-052] Observed | location: [test/skills.test.ts:308](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L308) | confidence: high | raw snippet

```text
308  it("should exclude skills with disableModelInvocation from prompt", () => {
```

[E-053] Observed | location: [test/skills.test.ts:332](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L332) | confidence: high | raw snippet

```text
332  it("should return empty string when all skills have disableModelInvocation", () => {
```

[E-054] Observed | location: [test/skills.test.ts:352](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L352) | confidence: high | raw snippet

```text
352  it("should load from explicit skillPaths", () => {
```

[E-055] Observed | location: [test/skills.test.ts:364](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L364) | confidence: high | raw snippet

```text
364  it("should warn when skill path does not exist", () => {
```

[E-056] Observed | location: [test/skills.test.ts:375](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L375) | confidence: high | raw snippet

```text
375  it("should expand ~ in skillPaths", () => {
```

[E-057] Observed | location: [test/skills.test.ts:394](https://github.com/badlogic/pi-mono/blob/295ba95efc37a1096fe9aea1f6ee518447968008/packages/coding-agent/test/skills.test.ts#L394) | confidence: high | raw snippet

```text
394  it("should detect name collisions and keep first skill", () => {
```
