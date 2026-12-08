'use strict';
// Read-only, sector-aligned access to a drive (or to a disk copy file).
// Raw drives only accept reads that start and end on sector boundaries, so every read is widened
// to whole sectors and trimmed afterwards. Unreadable sectors become zeros and are counted, so one
// bad spot never stops a recovery.

const FATAL_CODES = new Set(['ENODEV', 'ENXIO', 'ENOENT', 'EBADF', 'EACCES', 'EPERM', 'EBUSY']);
const MAX_READ = 4 * 1024 * 1024;

class DriveError extends Error {
  constructor(code, message) { super(message); this.name = 'DriveError'; this.code = code; }
}

class AlignedReader {
  /**
   * @param fh      object with read(buffer, offset, length, position) -> Promise<{bytesRead}> (a fs.promises FileHandle)
   * @param size    usable size in bytes
   * @param sector  sector size in bytes (use 1 for an ordinary file)
   */
  constructor(fh, size, sector = 512) {
    this.fh = fh;
    this.sector = sector;
    this.size = size - (size % sector);
    this.badSectors = 0;
    this.badRanges = [];          // [[offset, length], ...] merged, in the order found
  }

  _noteBad(offset, length) {
    const last = this.badRanges[this.badRanges.length - 1];
    if (last && last[0] + last[1] === offset) last[1] += length; else this.badRanges.push([offset, length]);
  }

  async _readExact(buf, pos) {
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await this.fh.read(buf, got, buf.length - got, pos + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return got;
  }

  /** Reads `len` bytes at `off`. Short only at the end of the drive. */
  async read(off, len) {
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0) throw new RangeError('bad read range');
    if (off >= this.size || len === 0) return new Uint8Array(0);
    if (off + len > this.size) len = this.size - off;
    if (len > MAX_READ) len = MAX_READ;
    const s = this.sector;
    const start = off - (off % s);
    const end = Math.min(this.size, Math.ceil((off + len) / s) * s);
    const buf = Buffer.alloc(end - start);
    try {
      const got = await this._readExact(buf, start);
      if (got < buf.length) this._markBad(buf, got, buf.length - got, start);
    } catch (e) {
      if (e && FATAL_CODES.has(e.code)) throw this._fatal(e);
      await this._sectorBySector(buf, start);
    }
    return new Uint8Array(buf.buffer, buf.byteOffset + (off - start), len);
  }

  _markBad(buf, from, n, base) {
    buf.fill(0, from, from + n);
    this.badSectors += Math.ceil(n / this.sector);
    this._noteBad(base + from, n);
  }

  // After a failed block read: try each sector alone. After 8 bad sectors in a row, skip 128 untried
  // (a failing flash chip usually fails in stretches), then try again.
  async _sectorBySector(buf, start) {
    const s = this.sector;
    let run = 0;
    for (let p = 0; p < buf.length; p += s) {
      if (run >= 8) {
        const skip = Math.min(128 * s, buf.length - p);
        buf.fill(0, p, p + skip);
        this.badSectors += skip / s;
        this._noteBad(start + p, skip);
        p += skip - s;
        run = 0;
        continue;
      }
      try {
        const got = await this._readExact(buf.subarray(p, p + s), start + p);
        if (got < s) { buf.fill(0, p + got, p + s); this.badSectors++; this._noteBad(start + p + got, s - got); run++; } else run = 0;
      } catch (e) {
        if (e && FATAL_CODES.has(e.code)) throw this._fatal(e);
        buf.fill(0, p, p + s);
        this.badSectors++;
        this._noteBad(start + p, s);
        run++;
      }
    }
  }

  _fatal(e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') return new DriveError('PERMISSION', 'Permission to read the drive was refused.');
    if (e.code === 'EBUSY') return new DriveError('BUSY', 'The drive is in use by another program.');
    return new DriveError('GONE', 'The drive was removed or stopped answering.');
  }
}

/**
 * Copies the whole reader to `out` (a FileHandle opened for writing). Resumes nothing, overwrites nothing:
 * the caller chooses a new file. onProgress({done,total,bad}) is called after every chunk.
 */
async function copyDisk(reader, out, { onProgress, signal, chunk = 1024 * 1024 } = {}) {
  let done = 0;
  while (done < reader.size) {
    if (signal && signal.aborted) throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
    const data = await reader.read(done, Math.min(chunk, reader.size - done));
    if (data.length === 0) break;
    let w = 0;
    while (w < data.length) {
      const { bytesWritten } = await out.write(data, w, data.length - w, done + w);
      w += bytesWritten;
    }
    done += data.length;
    if (onProgress) onProgress({ done, total: reader.size, bad: reader.badSectors });
  }
  return { bytes: done, bad: reader.badSectors, badRanges: reader.badRanges };
}

/** The copy's progress map in the text format YoImage and GNU ddrescue use, so YoRecover can read it. */
function formatMap(size, badRanges, command = 'YoRecover desktop') {
  const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(8, '0');
  const lines = ['# Mapfile. Created by YoRecover desktop', '# Command line: ' + command, '# current_pos  current_status  current_pass', hex(size) + '     +               1', '#      pos        size  status'];
  const bad = badRanges.slice().sort((a, b) => a[0] - b[0]);
  let pos = 0;
  for (const [off, len] of bad) {
    const o = Math.max(off, pos), end = Math.min(size, off + len);
    if (end <= o) continue;
    if (o > pos) lines.push(`${hex(pos)}  ${hex(o - pos)}  +`);
    lines.push(`${hex(o)}  ${hex(end - o)}  -`);
    pos = end;
  }
  if (pos < size) lines.push(`${hex(pos)}  ${hex(size - pos)}  +`);
  return lines.join('\n') + '\n';
}

/**
 * One partition of a disk that is open as a whole: reads are shifted by the partition's start and stop at its end,
 * so the scan sees only that drive letter. Bad sectors are counted by the underlying reader.
 */
class SliceReader {
  constructor(base, start, length) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0 || start + length > base.size) {
      throw new RangeError('bad partition range');
    }
    this.base = base;
    this.start = start;
    this.sector = base.sector;
    this.size = length - (length % base.sector);
  }

  get badSectors() { return this.base.badSectors; }

  get badRanges() {
    const end = this.start + this.size, out = [];
    for (const [o, n] of this.base.badRanges) {
      const a = Math.max(o, this.start), b = Math.min(o + n, end);
      if (b > a) out.push([a - this.start, b - a]);
    }
    return out;
  }

  async read(off, len) {
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0) throw new RangeError('bad read range');
    if (off >= this.size || len === 0) return new Uint8Array(0);
    return this.base.read(this.start + off, Math.min(len, this.size - off));
  }
}

module.exports = { AlignedReader, SliceReader, copyDisk, formatMap, DriveError, MAX_READ };
