'use strict';
// Copies a failing drive the way data-recovery professionals do, and the way YoImage (native/yoimage) does:
//   1. copy    read in large blocks; on an error, note the block and jump ahead instead of grinding on it
//   2. copy    come back to what was jumped over, in smaller blocks
//   3. trim    for each failed block, read sector by sector from both edges inward
//   4. scrape  read the middle of failed blocks sector by sector
//   5. retry   try the sectors that still fail again
// Easy data is taken first, so a drive that dies half-way has already given up as much as possible.
// Everything is recorded in a map file (GNU ddrescue's text format, which YoImage also uses), so a stopped
// or interrupted copy continues where it left off, and either tool can continue the other's work.
//
// This is a port of native/yoimage/rescue.go and mapfile.go. test/rescue.test.js runs both on the same
// damaged disks and compares the results.

const NON_TRIED = '?', NON_TRIMMED = '*', NON_SCRAPED = '/', BAD = '-', FINISHED = '+';
const STATUSES = '?*/-+';

// Errors that mean the drive itself went away (or our own read was malformed), not that a sector is bad.
const FATAL_CODES = new Set(['ENODEV', 'ENXIO', 'ENOENT', 'EBADF', 'EACCES', 'EPERM', 'EBUSY', 'EINVAL']);

class RescueError extends Error {
  constructor(code, message) { super(message); this.name = 'RescueError'; this.code = code; }
}
const abortError = () => Object.assign(new Error('Stopped'), { name: 'AbortError' });

/** What is known about every byte of the drive: sorted, contiguous blocks covering [0, size). */
class RescueMap {
  constructor(size) {
    this.size = size;
    this.blocks = size > 0 ? [{ pos: 0, size, st: NON_TRIED }] : [];
    this.curPos = 0;
    this.curStatus = NON_TRIED;
    this.curPass = 1;
  }

  /** Marks [pos, pos+size) with a status, splitting and merging blocks as needed. */
  setRange(pos, size, st) {
    if (size <= 0) return;
    const end = pos + size;
    if (pos < 0 || end > this.size) throw new RangeError(`range ${pos}+${size} is outside the map (size ${this.size})`);
    const B = this.blocks;
    let lo = 0, hi = B.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (B[mid].pos + B[mid].size > pos) hi = mid; else lo = mid + 1; }
    const i = lo;
    let j = i;
    while (j < B.length && B[j].pos < end) j++;
    const first = B[i], last = B[j - 1];
    const seg = [];
    if (first.pos < pos) seg.push({ pos: first.pos, size: pos - first.pos, st: first.st });
    seg.push({ pos, size, st });
    if (last.pos + last.size > end) seg.push({ pos: end, size: last.pos + last.size - end, st: last.st });
    // merge equal neighbours inside the new piece and with the blocks on either side
    const merged = [];
    const push = (b) => {
      const m = merged[merged.length - 1];
      if (m && m.st === b.st && m.pos + m.size === b.pos) m.size += b.size; else merged.push({ ...b });
    };
    let from = i, to = j;
    if (from > 0) { from--; push(B[from]); }
    for (const b of seg) push(b);
    if (to < B.length) { push(B[to]); to++; }
    B.splice(from, to - from, ...merged);
  }

  /** First block with status `st` that ends after `from`, clipped to start at `from`; null if none. */
  next(st, from) {
    const B = this.blocks;
    let lo = 0, hi = B.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (B[mid].pos + B[mid].size > from) hi = mid; else lo = mid + 1; }
    for (let i = lo; i < B.length; i++) {
      if (B[i].st !== st) continue;
      const b = { ...B[i] };
      if (b.pos < from) { b.size -= from - b.pos; b.pos = from; }
      return b;
    }
    return null;
  }

  total(st) {
    let n = 0;
    for (const b of this.blocks) if (b.st === st) n += b.size;
    return n;
  }

  /** Everything not copied yet or that could not be copied. */
  unreadable() { return this.size - this.total(FINISHED); }

  /** The map in the text format YoImage and GNU ddrescue use. */
  format(commandLine = 'YoRecover desktop') {
    const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(8, '0');
    const lines = [
      '# Mapfile. Created by YoRecover desktop',
      '# Command line: ' + String(commandLine).replace(/[\r\n]+/g, ' '),
      '# current_pos  current_status  current_pass',
      `${hex(this.curPos)}     ${this.curStatus}               ${this.curPass}`,
      '#      pos        size  status',
    ];
    for (const b of this.blocks) lines.push(`${hex(b.pos)}  ${hex(b.size)}  ${b.st}`);
    return lines.join('\n') + '\n';
  }

  /**
   * Reads a map made by YoImage, ddrescue or format(). A map for a smaller drive is extended with untried
   * space; a map for a larger drive belongs to a different drive and is refused.
   */
  static parse(text, size) {
    const m = new RescueMap(0);
    m.blocks = [];
    let haveStatus = false, next = 0;
    const lines = String(text).split(/\r?\n/);
    for (let n = 0; n < lines.length; n++) {
      const line = lines[n].trim();
      if (!line || line[0] === '#') continue;
      const f = line.split(/\s+/);
      if (!haveStatus) {
        const pos = Number(f[0]);
        if (f.length < 2 || f[1].length !== 1 || !STATUSES.includes(f[1]) || !Number.isFinite(pos)) throw new Error(`map line ${n + 1}: expected the current position line`);
        m.curPos = pos; m.curStatus = f[1];
        if (f.length > 2 && Number.isInteger(Number(f[2]))) m.curPass = Number(f[2]);
        haveStatus = true;
        continue;
      }
      if (f.length < 3 || f[2].length !== 1 || !STATUSES.includes(f[2])) throw new Error(`map line ${n + 1}: expected "position size status"`);
      const pos = Number(f[0]), sz = Number(f[1]);
      if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(sz) || sz <= 0) throw new Error(`map line ${n + 1}: bad number`);
      if (pos !== next) throw new Error(`map line ${n + 1}: blocks are not contiguous (expected position ${next})`);
      const last = m.blocks[m.blocks.length - 1];
      if (last && last.st === f[2]) last.size += sz; else m.blocks.push({ pos, size: sz, st: f[2] });
      next = pos + sz;
    }
    if (!haveStatus || !m.blocks.length) throw new Error('the map has no blocks');
    if (next > size) throw new Error(`the map covers ${next} bytes but the drive is only ${size} bytes: it belongs to a different drive`);
    m.size = next;
    if (next < size) { m.blocks.push({ pos: next, size: size - next, st: NON_TRIED }); m.size = size; }
    return m;
  }
}

const round = (n, s) => Math.ceil(n / s) * s;

/**
 * Runs the rescue.
 * @param source  { rawRead(buf, pos) -> Promise<number>, allocBuffer?(n) }  rawRead returns the bytes read into the start of buf before an error or the end
 *                (never throws for an ordinary unreadable sector; throws for a drive that went away)
 * @param out     a FileHandle opened for writing, already the size of the drive
 * @param map     a RescueMap (new, or read back from an earlier run)
 * @returns       { map, stopped:false }; throws AbortError when `signal` fires (the map and image stay valid)
 */
async function rescue({
  source, out, map, sector = 512, block = 1024 * 1024, minSkip = 64 * 1024, maxSkip = 64 * 1024 * 1024, retries = 1,
  saveMap, saveEvery = 30000, onProgress, progressEvery = 250, signal,
}) {
  block = Math.max(round(block, sector), sector);
  minSkip = Math.max(round(minSkip, sector), sector);
  maxSkip = Math.max(round(maxSkip, sector), minSkip);
  const buf = source.allocBuffer ? await source.allocBuffer(block) : Buffer.alloc(block);
  const started = Date.now();
  const baseDone = map.total(FINISHED);
  let phase = 'copying', reads = 0, lastSave = Date.now(), lastProg = 0;

  const check = () => { if (signal && signal.aborted) throw abortError(); };

  // Reads [pos, pos+n). Whatever whole sectors came back are written out and returned.
  async function read(pos, n) {
    reads++;
    const got = await source.rawRead(buf.subarray(0, n), pos);
    if (got === n) {
      await writeAll(buf, n, pos);
      return { good: n, ok: true };
    }
    const g = got - (got % sector);
    if (g > 0) {
      await writeAll(buf, g, pos);
      map.setRange(pos, g, FINISHED);
    }
    return { good: g, ok: false };
  }

  async function writeAll(b, n, pos) {
    let w = 0;
    while (w < n) {
      const { bytesWritten } = await out.write(b, w, n - w, pos + w);
      if (!bytesWritten) throw new RescueError('WRITE', 'The copy could not be written. The drive holding it may be full.');
      w += bytesWritten;
    }
  }

  async function tick(force) {
    const now = Date.now();
    if (saveMap && (force || now - lastSave >= saveEvery)) { lastSave = now; await saveMap(map); }
    if (onProgress && (force || now - lastProg >= progressEvery)) {
      lastProg = now;
      const done = map.total(FINISHED);
      const el = (now - started) / 1000;
      onProgress({
        phase, pos: map.curPos, total: map.size, done, bad: map.total(BAD),
        pending: map.total(NON_TRIED) + map.total(NON_TRIMMED) + map.total(NON_SCRAPED),
        rate: el > 0.5 ? (done - baseDone) / el : 0, reads,
      });
    }
  }

  async function copyPass(blk, skipping) {
    let from = 0, skip = minSkip;
    for (;;) {
      const b = map.next(NON_TRIED, from);
      if (!b) return;
      let cur = b.pos;
      const end = b.pos + b.size;
      while (cur < end) {
        check();
        map.curPos = cur;
        const n = Math.min(blk, end - cur);
        const { good, ok } = await read(cur, n);
        if (ok) { map.setRange(cur, n, FINISHED); skip = minSkip; }
        else {
          map.setRange(cur + good, n - good, NON_TRIMMED);
          if (skipping) {
            cur += Math.min(skip, end - (cur + n));          // left untried; the next copy pass comes back to it
            skip = Math.min(skip * 2, maxSkip);
          }
        }
        cur += n;
        await tick(false);
      }
      from = end;
    }
  }

  const chunkBefore = (end, floor) => Math.min(end % sector !== 0 ? end % sector : sector, end - floor);

  async function trimPass() {
    let from = 0;
    for (;;) {
      const b = map.next(NON_TRIMMED, from);
      if (!b) return;
      from = b.pos + b.size;
      let cur = b.pos, end = from;
      while (cur < end) {                                    // forward from the start, until the first failure
        check();
        map.curPos = cur;
        const n = Math.min(sector, end - cur);
        const { ok } = await read(cur, n);
        map.setRange(cur, n, ok ? FINISHED : BAD);
        cur += n;
        if (!ok) break;
      }
      while (end > cur) {                                    // backward from the end, until the first failure
        check();
        const n = chunkBefore(end, cur);
        const { ok } = await read(end - n, n);
        map.setRange(end - n, n, ok ? FINISHED : BAD);
        end -= n;
        if (!ok) break;
      }
      if (cur < end) map.setRange(cur, end - cur, NON_SCRAPED);
      await tick(false);
    }
  }

  // Reads every sector of blocks with status `fromSt`; good sectors become FINISHED, failures become `failSt`.
  async function sectorWalk(fromSt, failSt) {
    let at = 0;
    for (;;) {
      const b = map.next(fromSt, at);
      if (!b) return;
      const end = b.pos + b.size;
      at = end;
      for (let cur = b.pos; cur < end;) {
        check();
        map.curPos = cur;
        const n = Math.min(sector, end - cur);
        const { ok } = await read(cur, n);
        map.setRange(cur, n, ok ? FINISHED : failSt);
        cur += n;
        await tick(false);
      }
    }
  }

  const steps = [
    ['copying', () => copyPass(block, true)],
    ['going back over skipped areas', () => copyPass(Math.min(block, Math.max(sector, 64 * 1024)), false)],
    ['checking the edges of damaged areas', trimPass],
    ['reading damaged areas sector by sector', () => sectorWalk(NON_SCRAPED, BAD)],
  ];
  for (let i = 1; i <= retries; i++) steps.push(['trying unreadable sectors again', () => sectorWalk(BAD, BAD)]);

  try {
    for (let n = 0; n < steps.length; n++) {
      phase = steps[n][0];
      map.curPass = n + 1;
      await steps[n][1]();
    }
    map.curStatus = FINISHED;
    map.curPos = map.size;
  } catch (e) {
    try { await tick(true); } catch { /* the original error matters more */ }
    throw e;
  }
  await tick(true);
  return { map };
}

/**
 * Decides whether a copy starts fresh or continues an earlier one, and opens the image.
 * A copy continues only when its map reads back for this drive's size AND the image file is there at full size;
 * otherwise old data could be mistaken for freshly copied data, so it starts over.
 * @returns { out, map, resumed }
 */
async function openCopyTarget(fsp, imagePath, size) {
  const mapPath = imagePath + '.map';
  let map = null;
  try {
    const st = await fsp.stat(imagePath);
    const text = await fsp.readFile(mapPath, 'utf8');
    const parsed = RescueMap.parse(text, size);
    if (st.size === size && parsed.total(FINISHED) > 0 && parsed.unreadable() > 0) map = parsed;
  } catch { /* no usable earlier copy */ }
  let out;
  try {
    out = await fsp.open(imagePath, map ? 'r+' : 'w');
    if (!map) await out.truncate(size);                    // the whole image exists from the start; unread parts stay zero
  } catch (e) {
    if (out) await out.close().catch(() => {});
    if (!map && (e.code === 'EFBIG' || e.code === 'EINVAL')) {
      throw Object.assign(new Error('The copy is too big for that drive. A drive formatted FAT32 cannot hold a file over 4 GB: choose a drive formatted NTFS or exFAT.'), { code: 'TOO_BIG' });
    }
    throw e;
  }
  return { out, map: map || new RescueMap(size), resumed: !!map };
}

/** Writes the map next to the copy without ever leaving a half-written file. */
async function writeMapFile(fsp, imagePath, map, commandLine) {
  const tmp = imagePath + '.map.tmp';
  await fsp.writeFile(tmp, map.format(commandLine));
  await fsp.rename(tmp, imagePath + '.map');
}

module.exports = { RescueMap, rescue, openCopyTarget, writeMapFile, RescueError, FATAL_CODES, NON_TRIED, NON_TRIMMED, NON_SCRAPED, BAD, FINISHED };
