import assert from "node:assert/strict";
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getPool, type ComputeResourceLease } from "@finnor/db";
import { resourceKey } from "./resident-store.mjs";

const { flockSync } = createRequire(import.meta.url)("fs-ext") as {
  flockSync(fd: number, op: "exnb"): void;
};
const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

export type ProcessIdentity = { pid: number; birth: string };
export type Witness = { id: string; dev: string; ino: string; boot: string; owner: ProcessIdentity };
export type Seat = Witness & { token: string; seat: number; fence: string; owner_id: string; engines: ProcessIdentity[] };

export const custodySchema = `
CREATE TABLE resident_replay_seats(
  seat integer NOT NULL CHECK(seat IN(1,2)), id uuid PRIMARY KEY, token uuid NOT NULL UNIQUE
    REFERENCES compute_resource_leases(lease_token), fence bigint NOT NULL, owner_id text NOT NULL,
  dev text NOT NULL, ino text NOT NULL, boot text NOT NULL, owner jsonb NOT NULL, engines jsonb NOT NULL,
  observed_closed_at timestamptz
);
CREATE UNIQUE INDEX resident_one_live_epoch_per_seat ON resident_replay_seats(seat) WHERE observed_closed_at IS NULL;`;

export function birth(pid: number): string | undefined {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? undefined : fields[19];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function lockFile(directory: string, id: string) {
  assert(/^[a-f0-9-]{36}$/.test(id));
  return join(directory, id + ".custody");
}

export function gate(directory: string) {
  const id = randomUUID();
  const file = openSync(lockFile(directory, id), constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_RDWR, 0o600);
  try {
    flockSync(file, "exnb");
    const stat = fstatSync(file, { bigint: true });
    const current = birth(process.pid);
    assert(current);
    const witness = { id, dev: String(stat.dev), ino: String(stat.ino), boot, owner: { pid: process.pid, birth: current } };
    return { file, witness, close: () => closeSync(file) };
  } catch (error) {
    closeSync(file);
    throw error;
  }
}

export function freeLocally(directory: string, witness: Witness): boolean {
  if (witness.boot !== boot) return false;
  const file = openSync(lockFile(directory, witness.id), constants.O_NOFOLLOW | constants.O_RDONLY);
  try {
    const stat = fstatSync(file, { bigint: true });
    if (String(stat.dev) !== witness.dev || String(stat.ino) !== witness.ino) return false;
    try {
      flockSync(file, "exnb");
      return true;
    } catch (error) {
      if (["EAGAIN", "EWOULDBLOCK"].includes(String((error as NodeJS.ErrnoException).code))) return false;
      throw error;
    }
  } finally {
    closeSync(file);
  }
}

export async function attachSeat(input: Witness, permit: ComputeResourceLease, seat: number, pids: number[]) {
  assert.equal(permit.resourceKey, resourceKey);
  const engines = pids.map(pid => {
    const start = birth(pid);
    assert(start, "No live engine process for the seat");
    return { pid, birth: start };
  });
  const args = [seat, input.id, permit.token, permit.fence, permit.ownerId, input.dev, input.ino, input.boot,
    JSON.stringify(input.owner), JSON.stringify(engines), resourceKey];
  const result = await getPool().query<Seat>(`
    WITH durable AS (
      UPDATE compute_resource_leases SET expires_at='infinity'
       WHERE lease_token=$3 AND fence=$4 AND owner_id=$5 AND resource_key=$11
         AND released_at IS NULL AND expires_at>clock_timestamp() RETURNING lease_token
    )
    INSERT INTO resident_replay_seats(seat,id,token,fence,owner_id,dev,ino,boot,owner,engines)
      SELECT $1,$2,lease_token,$4,$5,$6,$7,$8,$9,$10 FROM durable RETURNING *`, args);
  assert.equal(result.rowCount, 1);
  return result.rows[0]!;
}

export async function handbackSeat(directory: string, custody: Seat, recover = false) {
  if (!freeLocally(directory, custody) || custody.engines.some(p => birth(p.pid) === p.birth)) return false;
  const stillOwner = birth(custody.owner.pid) === custody.owner.birth;
  if (recover ? stillOwner : !stillOwner || custody.owner.pid !== process.pid) return false;
  const changed = await getPool().query(`
    WITH stopped AS (
      UPDATE resident_replay_seats SET observed_closed_at=clock_timestamp()
      WHERE id=$1 AND token=$2 AND fence=$3 AND owner_id=$4 AND boot=$5 AND dev=$6 AND ino=$7
        AND owner=$8::jsonb AND engines=$9::jsonb AND observed_closed_at IS NULL RETURNING token,observed_closed_at
    )
    UPDATE compute_resource_leases l SET released_at=stopped.observed_closed_at,release_reason=$10
     FROM stopped WHERE l.resource_key=$11 AND l.lease_token=stopped.token AND l.fence=$3 AND l.owner_id=$4
       AND l.released_at IS NULL RETURNING l.lease_token`,
    [custody.id, custody.token, custody.fence, custody.owner_id, custody.boot, custody.dev, custody.ino,
      JSON.stringify(custody.owner), JSON.stringify(custody.engines), recover ? "independent physical close" : "physical close", resourceKey]);
  return changed.rowCount === 1;
}
