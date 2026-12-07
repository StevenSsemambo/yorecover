// A "source" is anything with { size, read(offset, length) -> Promise<Uint8Array> }.
// CachedSource adds a read-ahead window so the many tiny reads done while walking
// file-system structures do not each hit the disk. Sources are strictly read-only.

import { MB } from './util.js';

export class CachedSource {
  constructor(raw, windowSize = 1 * MB) {
    this.raw = raw;
    this.size = raw.size;
    this.windowSize = windowSize;
    this.win = new Uint8Array(0);
    this.winStart = 0;
  }

  /** Reads up to `len` bytes at `off`; returns fewer at the end of the source. */
  async read(off, len) {
    if (off < 0) { len += off; off = 0; }
    if (off >= this.size || len <= 0) return new Uint8Array(0);
    if (off + len > this.size) len = this.size - off;
    const w0 = this.winStart, w1 = w0 + this.win.length;
    if (off >= w0 && off + len <= w1) return this.win.subarray(off - w0, off - w0 + len);
    if (len < this.windowSize / 2) {
      const start = off - (off % 65536);
      const n = Math.min(this.windowSize, this.size - start);
      this.win = await this.raw.read(start, n);
      this.winStart = start;
      return this.win.subarray(off - start, off - start + len);
    }
    return this.raw.read(off, len);
  }
}

/** Source over a browser Blob/File (the file is never loaded as a whole). */
export function blobSource(blob) {
  return new CachedSource({
    size: blob.size,
    async read(off, len) {
      return new Uint8Array(await blob.slice(off, off + len).arrayBuffer());
    },
  });
}

/** Source over a drive served by the desktop app as ranged reads (desktop/main.cjs). Works in the page and in a worker.
 *  Always returns the full length asked for (up to the end of the drive), however the server splits it. */
export function remoteSource(url, size, step = 4 * MB) {
  return new CachedSource({
    size,
    async read(off, len) {
      const out = new Uint8Array(len);
      let got = 0;
      while (got < len) {
        const n = Math.min(step, len - got);
        const r = await fetch(url, { headers: { Range: `bytes=${off + got}-${off + got + n - 1}` }, cache: 'no-store' });
        if (r.status === 416) break;
        if (!r.ok && r.status !== 206) throw new Error((await r.text()) || 'The drive could not be read.');
        const b = new Uint8Array(await r.arrayBuffer());
        if (!b.length) break;
        out.set(b, got);
        got += b.length;
      }
      return got === len ? out : out.subarray(0, got);
    },
  });
}

/** Source over an in-memory buffer (tests, small images). */
export function bufferSource(buf) {
  // A plain Uint8Array view (Node Buffers would make slice() return views, not copies).
  const u8 = buf instanceof Uint8Array ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
  return new CachedSource({
    size: u8.length,
    async read(off, len) { return u8.slice(off, off + len); },
  });
}
