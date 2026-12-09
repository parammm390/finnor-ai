import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runtimeExecutableSha256 } from '../../packages/source-custody/runtime-sha256';

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

it('returns the real executable digest across concurrent and subsequent checks', async () => {
  const expected = sha256(await readFile(process.execPath));
  expect(await Promise.all([runtimeExecutableSha256(), runtimeExecutableSha256()])).toEqual([expected, expected]);
  expect(await runtimeExecutableSha256()).toBe(expected);
});

it('reads the bytes again when the pathname names a different file', async () => {
  const original = process.execPath;
  const directory = await mkdtemp(join(tmpdir(), 'finnor-executable-digest-'));
  try {
    const oldDigest = await runtimeExecutableSha256();
    const path = join(directory, 'runtime'), replacement = join(directory, 'replacement');
    await writeFile(path, 'first executable bytes');
    process.execPath = path;
    expect(await runtimeExecutableSha256()).toBe(sha256('first executable bytes'));
    await writeFile(replacement, 'other executable bytes');
    await rename(replacement, path);
    expect(await runtimeExecutableSha256()).toBe(sha256('other executable bytes'));
    process.execPath = original;
    expect(await runtimeExecutableSha256()).toBe(oldDigest);
  } finally {
    process.execPath = original;
    await rm(directory, { recursive: true, force: true });
  }
});
