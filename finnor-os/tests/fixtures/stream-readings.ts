// A disposable interleaved telemetry export. Never imported by a product
// module. No method, signed decision or analysis label in the archive.
export function readings(lanes = 11, scale = 3, repeat = 7, seed = 311101) {
  const draw = () => (seed = seed * 16807 % 2147483647) % 256;
  return Array.from({ length: 96 }, (_, i) => {
    const bytes = Buffer.alloc(672 + i), drift: number[] = [];
    for (let t = 0; t < bytes.length; t++) {
      drift.push(t < repeat ? draw() % 27 : (drift[t - repeat]! + (draw() % 3) + 26) % 27);
      bytes[t] = t < lanes ? draw() : bytes[t - lanes]! * scale + drift[t]!;
    }
    return bytes;
  });
}

// New sensor pack. Two earlier relationships still hold. The innovation
// now drifts in a separate channel. Its individual values span a full byte.
export function secondArchive() {
  let seed = 1337;
  const draw = () => (seed = seed * 16807 % 2147483647) % 256;
  return Array.from({ length: 96 }, (_, i) => {
    const bytes = Buffer.alloc(672 + i), changes: number[] = [];
    for (let t = 0; t < bytes.length; t++) {
      changes.push(t < 23 ? draw() : (changes[t - 23]! + (draw() % 3) + 255) % 256);
      bytes[t] = t < 11 ? draw() : bytes[t - 11]! * 3 + changes[t]!;
    }
    for (let t = 7; t < bytes.length; t++) bytes[t] = bytes[t]! + bytes[t - 7]!;
    return bytes;
  });
}

// Equal-length frames. The failed codec can have exactly one distinct
// bill on this pilot even though every source and timing profile differs.
export function framedReadings(wide = false) {
  let seed = 45123;
  const draw = () => (seed = seed * 16807 % 2147483647) % 256;
  return Array.from({ length: 96 }, (_, i) => {
    const bytes = Buffer.alloc(720);
    for (let j = 0; j < bytes.length; j++)
      bytes[j] = j < 9 ? draw() : bytes[j - 9]! + draw() % (6 + i % 20);
    if (wide) {
      let state = 321 + i;
      for (let j = 9; j < bytes.length; j++) {
        state = state * 16807 % 2147483647;
        bytes[j] = bytes[j - 9]! + state % (5 + i % 51);
      }
    }
    return bytes;
  });
}
