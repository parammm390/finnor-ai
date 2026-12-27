// Dedicated release verifier. No tenant state, planner instructions, network,
// candidate evaluation or dynamic imports. Each job reopens and hashes all
// inputs. The caller supplies only the validated, bounded release manifest.
import { parentPort } from "node:worker_threads";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("../../../../", import.meta.url)));
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const buffer = Buffer.allocUnsafe(65536);

function verify({ file, bytes, sha256 }) {
  const path = join(root, file);
  const fd = openSync(path, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== bytes) return false;
    // Identify the actual opened file, including its ancestors. A path
    // substitution must not turn the verifier into a general file reader.
    // procfs returns the kernel path of the opened inode in one read.
    // Walking the entire path again also follows any subsequent swaps.
    const actual = process.platform === "linux" ? readlinkSync("/proc/self/fd/" + fd) : realpathSync.native(path);
    if (actual !== path) return false;
    const hash = createHash("sha256");
    let remaining = bytes;
    while (remaining > 0) {
      const size = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      if (!size) return false;
      hash.update(buffer.subarray(0, size));
      remaining -= size;
    }
    return readSync(fd, buffer, 0, 1, null) === 0 && hash.digest("hex") === sha256;
  } finally {
    closeSync(fd);
  }
}

parentPort.on("message", ({ id, sources }) => {
  let ok = false;
  try {
    ok = sources.every(verify);
  } catch {
    /* Fail closed on any filesystem error. */
  }
  parentPort.postMessage({ id, ok });
});
