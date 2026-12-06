// Streaming ZIP writer (no compression: recovered photos, PDFs and Office files are
// already compressed). Writes each file as it is read, so memory use stays small even
// for very large recoveries. Supports ZIP64 (files or archives over 4 GB).

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data, crc = 0) {
  let c = (crc ^ 0xFFFFFFFF) | 0;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

const put64 = (dv, o, n) => {
  dv.setUint32(o, n % 4294967296, true);
  dv.setUint32(o + 4, Math.floor(n / 4294967296), true);
};

function dosTime(d) {
  d = d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date();
  const y = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const FLAGS = 0x0808;          // bit 3: sizes follow the data, bit 11: UTF-8 names
const MAX32 = 0xFFFFFFFF;

export class ZipWriter {
  /** @param out  { write(Uint8Array) -> Promise }
   *  @param opts.zip64Threshold  files at least this big use ZIP64 (lowered in tests) */
  constructor(out, { zip64Threshold = MAX32 } = {}) {
    this.out = out;
    this.limit = zip64Threshold;
    this.offset = 0;
    this.entries = [];
    this.enc = new TextEncoder();
  }

  async _write(bytes) {
    await this.out.write(bytes);
    this.offset += bytes.length;
  }

  /** Add a file whose bytes come from an async iterable of Uint8Array chunks. */
  async addFile(name, size, mtime, chunks) {
    const nameBytes = this.enc.encode(name);
    const big = size >= this.limit;
    const { time, date } = dosTime(mtime);
    const offset = this.offset;

    const extra = new Uint8Array(big ? 20 : 0);
    if (big) {
      const e = new DataView(extra.buffer);
      e.setUint16(0, 0x0001, true);
      e.setUint16(2, 16, true);
    }
    const h = new Uint8Array(30 + nameBytes.length + extra.length);
    const dv = new DataView(h.buffer);
    dv.setUint32(0, 0x04034B50, true);
    dv.setUint16(4, big ? 45 : 20, true);
    dv.setUint16(6, FLAGS, true);
    dv.setUint16(8, 0, true);                       // method: stored
    dv.setUint16(10, time, true);
    dv.setUint16(12, date, true);
    dv.setUint32(14, 0, true);                      // crc: in the data descriptor
    dv.setUint32(18, big ? MAX32 : 0, true);
    dv.setUint32(22, big ? MAX32 : 0, true);
    dv.setUint16(26, nameBytes.length, true);
    dv.setUint16(28, extra.length, true);
    h.set(nameBytes, 30);
    h.set(extra, 30 + nameBytes.length);
    await this._write(h);

    let crc = 0, written = 0;
    for await (const chunk of chunks) {
      crc = crc32(chunk, crc);
      written += chunk.length;
      await this._write(chunk);
    }

    const d = new Uint8Array(big ? 24 : 16);
    const ddv = new DataView(d.buffer);
    ddv.setUint32(0, 0x08074B50, true);
    ddv.setUint32(4, crc, true);
    if (big) { put64(ddv, 8, written); put64(ddv, 16, written); }
    else { ddv.setUint32(8, written, true); ddv.setUint32(12, written, true); }
    await this._write(d);

    this.entries.push({ nameBytes, crc, size: written, offset, time, date, big });
  }

  /** Write the central directory. Call once, after the last addFile(). */
  async finish() {
    const cdStart = this.offset;
    for (const e of this.entries) {
      const offBig = e.offset >= MAX32;
      const fields = (e.big ? 2 : 0) + (offBig ? 1 : 0);
      const extra = new Uint8Array(fields ? 4 + 8 * fields : 0);
      if (fields) {
        const x = new DataView(extra.buffer);
        x.setUint16(0, 0x0001, true);
        x.setUint16(2, 8 * fields, true);
        let o = 4;
        if (e.big) { put64(x, o, e.size); o += 8; put64(x, o, e.size); o += 8; }
        if (offBig) put64(x, o, e.offset);
      }
      const rec = new Uint8Array(46 + e.nameBytes.length + extra.length);
      const dv = new DataView(rec.buffer);
      const need = e.big || offBig ? 45 : 20;
      dv.setUint32(0, 0x02014B50, true);
      dv.setUint16(4, need, true);
      dv.setUint16(6, need, true);
      dv.setUint16(8, FLAGS, true);
      dv.setUint16(10, 0, true);
      dv.setUint16(12, e.time, true);
      dv.setUint16(14, e.date, true);
      dv.setUint32(16, e.crc, true);
      dv.setUint32(20, e.big ? MAX32 : e.size, true);
      dv.setUint32(24, e.big ? MAX32 : e.size, true);
      dv.setUint16(28, e.nameBytes.length, true);
      dv.setUint16(30, extra.length, true);
      dv.setUint32(42, offBig ? MAX32 : e.offset, true);
      rec.set(e.nameBytes, 46);
      rec.set(extra, 46 + e.nameBytes.length);
      await this._write(rec);
    }
    const cdSize = this.offset - cdStart;
    const n = this.entries.length;
    const zip64 = n > 0xFFFF || cdSize > MAX32 || cdStart > MAX32;
    if (zip64) {
      const z = new Uint8Array(56 + 20);
      const dv = new DataView(z.buffer);
      dv.setUint32(0, 0x06064B50, true);
      put64(dv, 4, 44);
      dv.setUint16(12, 45, true);
      dv.setUint16(14, 45, true);
      put64(dv, 24, n);
      put64(dv, 32, n);
      put64(dv, 40, cdSize);
      put64(dv, 48, cdStart);
      dv.setUint32(56, 0x07064B50, true);
      put64(dv, 64, this.offset);
      dv.setUint32(72, 1, true);
      await this._write(z);
    }
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054B50, true);
    ev.setUint16(8, zip64 ? 0xFFFF : n, true);
    ev.setUint16(10, zip64 ? 0xFFFF : n, true);
    ev.setUint32(12, zip64 ? MAX32 : cdSize, true);
    ev.setUint32(16, zip64 ? MAX32 : cdStart, true);
    await this._write(end);
  }
}
