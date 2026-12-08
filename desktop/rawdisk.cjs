'use strict';
// Read-only, sector-aligned access to a drive (or to a disk copy file).
// Raw drives only accept reads that start and end on sector boundaries, so every read is widened
// to whole sectors and trimmed afterwards. Unreadable sectors become zeros and are counted, so one
// bad spot never stops a recovery.

const { constants: FS } = require('node:fs');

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

  /**
   * Linux only: a reader that bypasses the kernel's cache (O_DIRECT). Without it the kernel reads 4 KB pages, so one
   * bad sector makes its seven healthy neighbours fail with it. With it, only the bad sector is lost. Returns null when
   * the device cannot be opened this way, and the caller carries on with ordinary reads.
   */
  static async openDirect(fsp, devicePath, size, sector = 512) {
    if (process.platform !== 'linux' || !FS.O_DIRECT) return null;
    let fh;
    try { fh = await fsp.open(devicePath, FS.O_RDONLY | FS.O_DIRECT); } catch { return null; }
    const r = new AlignedReader(fh, size, sector);
    r.direct = true;
    try { await r.allocBuffer(sector); } catch { await fh.close().catch(() => {}); return null; }
    return r;
  }

  /**
   * A buffer the reads can fill. For direct reads it must sit at an address the kernel accepts, which is found by
   * trying (EINVAL means "not aligned"); a read that fails any other way means the alignment was accepted.
   */
  async allocBuffer(n) {
    if (!this.direct) return Buffer.alloc(n);
    const big = Buffer.allocUnsafeSlow(n + 4096);
    for (let k = 0; k < 4096; k += 16) {
      try { await this.fh.read(big.subarray(k, k + this.sector), 0, this.sector, 0); } catch (e) { if (e && e.code === 'EINVAL') continue; }
      return big.subarray(k, k + n);
    }
    throw new DriveError('ALIGN', 'Direct reads are not available on this device.');
  }

  /**
   * One raw read for the rescue copy: fills the start of `buf` from `pos` and returns how many bytes arrived before
   * an unreadable sector or the end. Nothing is zero-filled and nothing is counted as bad here: the caller decides.
   * Throws only when the drive itself is gone.
   */
  async rawRead(buf, pos) {
    if (pos % this.sector !== 0 || buf.length % this.sector !== 0) throw new RangeError('a raw read must start and end on a sector boundary');
    let got = 0;
    try {
      while (got < buf.length) {
        const { bytesRead } = await this.fh.read(buf, got, buf.length - got, pos + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
    } catch (e) {
      if (e && FATAL_CODES.has(e.code)) throw this._fatal(e);
    }
    return got;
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

  allocBuffer(n) { return this.base.allocBuffer(n); }

  async rawRead(buf, pos) {
    if (pos < 0 || pos + buf.length > this.size) throw new RangeError('bad read range');
    return this.base.rawRead(buf, this.start + pos);
  }

  async read(off, len) {
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0) throw new RangeError('bad read range');
    if (off >= this.size || len === 0) return new Uint8Array(0);
    return this.base.read(this.start + off, Math.min(len, this.size - off));
  }
}

module.exports = { AlignedReader, SliceReader, DriveError, MAX_READ };
