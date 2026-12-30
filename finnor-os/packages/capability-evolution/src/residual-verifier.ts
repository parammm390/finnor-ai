import { gzipSync, gunzipSync } from "node:zlib";
import { gzipSync as gzip, gunzipSync as gunzip } from "fflate";
import { type Filter, residual } from "./residual-program";

// Only newly produced, size-bounded frames go to either codec. Never
// decompress archives from a source. Include the actual program on the
// wire so every charge and independent receiver includes its description.
function encode(tape: Filter, raw: Uint8Array, repeat: boolean) {
  const stream = residual(tape, raw);
  const payload = repeat ? gzip(stream, { level: 6, mtime: 0 }) : gzipSync(stream, { level: 6 });
  const header = Buffer.from([0x52, 1, tape.length, ...tape.flat()]);
  return Buffer.concat([header, payload]);
}

// The receiver knows neither the optimizer nor the source. Invert with an
// independent forward recurrence. Reject extra instructions or data loss.
function receive(frame: Buffer, expected: number, repeat: boolean) {
  const depth = frame[2]!;
  if (frame[0] !== 0x52 || frame[1] !== 1 || !(depth >= 1 && depth <= 3)) throw Error("FRAME_HEADER");
  const payload = frame.subarray(3 + depth * 2);
  const result = repeat ? gunzipSync(payload, { maxOutputLength: expected }) : gunzip(payload);
  if (result.length !== expected) throw Error("FRAME_LENGTH");
  for (let j = depth - 1; j >= 0; j--) {
    const distance = frame[3 + j * 2]!, gain = frame[4 + j * 2]!;
    if (!distance || distance > 96 || !gain) throw Error("FRAME_PROGRAM");
    for (let i = 0; i + distance < expected; i++) {
      const target = i + distance;
      result[target] = (result[target]! + gain * result[i]!) % 256;
    }
  }
  return result;
}

export function measureFilter(program: Filter, raw: Uint8Array, repeat: boolean) {
  const frame = encode(program, raw, repeat);
  const decoded = receive(frame, raw.length, repeat);
  if (Buffer.compare(raw, decoded) !== 0) throw Error("FRAME_MISMATCH");
  return frame.length;
}
