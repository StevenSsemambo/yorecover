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

/** Source over an in-memory buffer (tests, small images). */
export function bufferSource(buf) {
  // A plain Uint8Array view (Node Buffers would make slice() return views, not copies).
  const u8 = buf instanceof Uint8Array ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
  return new CachedSource({
    size: u8.length,
    async read(off, len) { return u8.slice(off, off + len); },
  });
}
