import { createHash } from 'node:crypto';
import { createReadStream, type BigIntStats } from 'node:fs';
import { stat } from 'node:fs/promises';

const runningExecutable = '/proc/self/exe';
let measured: { identity: string; digest: Promise<string> } | undefined;

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(bytes);
  return hash.digest('hex');
}

function identity(file: BigIntStats): string {
  return `${file.dev}:${file.ino}:${file.size}:${file.mode}:${file.mtimeNs}:${file.ctimeNs}`;
}

/** Cache only the live Linux executable inode, which the kernel holds against
 * writes while it runs. Recheck that execPath names that file on every call. */
export async function runtimeExecutableSha256(): Promise<string> {
  const path = process.execPath;
  if (process.platform !== 'linux') return sha256File(path);

  const running = await stat(runningExecutable, { bigint: true }).catch(() => null);
  if (!running?.isFile()) return sha256File(path);
  const current = await stat(path, { bigint: true });
  const key = identity(running);
  if (!current.isFile() || identity(current) !== key) return sha256File(path);

  if (measured?.identity !== key) {
    const pin = { identity: key, digest: sha256File(runningExecutable) };
    measured = pin;
    void pin.digest.catch(() => { if (measured === pin) measured = undefined; });
  }
  const digest = await measured.digest.catch(() => sha256File(path));
  const confirmed = await stat(path, { bigint: true });
  return identity(confirmed) === key ? digest : sha256File(path);
}
