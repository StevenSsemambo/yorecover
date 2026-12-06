// Reads the progress map written by YoImage or GNU ddrescue (same text format): which parts
// of the drive were copied and which could not be read. Used to flag files that sat on
// unreadable sectors, and to warn when the disk copy is incomplete.

const OK = '+';

/** Parse map text. `driveSize` is the size of the disk copy in bytes. */
export function parseMapfile(text, driveSize) {
  const blocks = [];
  let haveStatus = false, next = 0;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line[0] === '#') continue;
    const f = line.split(/\s+/);
    if (!haveStatus) {
      if (f.length < 2 || f[1].length !== 1 || !'?*/-+'.includes(f[1])) throw new Error(`Map line ${i + 1}: this does not look like a YoImage or ddrescue map.`);
      haveStatus = true;
      continue;
    }
    if (f.length < 3 || f[2].length !== 1 || !'?*/-+'.includes(f[2])) throw new Error(`Map line ${i + 1}: unexpected content.`);
    const pos = Number(f[0]), size = Number(f[1]);
    if (!Number.isFinite(pos) || !Number.isFinite(size) || size <= 0) throw new Error(`Map line ${i + 1}: bad number.`);
    if (pos !== next) throw new Error(`Map line ${i + 1}: the map has a gap, so it is damaged.`);
    const last = blocks[blocks.length - 1];
    if (last && last.st === f[2]) last.size += size; else blocks.push({ pos, size, st: f[2] });
    next = pos + size;
  }
  if (!blocks.length) throw new Error('The map is empty.');
  if (driveSize && next > driveSize) throw new Error('This map describes a larger drive than the disk copy you opened, so it belongs to a different drive.');
  if (driveSize && next < driveSize) blocks.push({ pos: next, size: driveSize - next, st: '?' });
  const size = driveSize || next;
  const bad = blocks.filter((b) => b.st !== OK);
  return { size, blocks, bad, unreadable: bad.reduce((n, b) => n + b.size, 0) };
}

/** How many bytes of the byte ranges [[offset, length], ...] lie in unreadable parts. */
export function mapOverlap(map, ranges) {
  const bad = map.bad;
  let total = 0;
  for (const [off, len] of ranges) {
    if (off === null || off === undefined || len <= 0) continue;
    const end = off + len;
    let lo = 0, hi = bad.length;
    while (lo < hi) {                                      // first bad block ending after `off`
      const mid = (lo + hi) >> 1;
      if (bad[mid].pos + bad[mid].size > off) hi = mid; else lo = mid + 1;
    }
    for (let i = lo; i < bad.length && bad[i].pos < end; i++) {
      total += Math.min(end, bad[i].pos + bad[i].size) - Math.max(off, bad[i].pos);
    }
  }
  return total;
}
