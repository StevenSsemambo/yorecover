// Phase 1 in JavaScript: signature-based file carving.
// Finds the start of known file types and works out where each file ends by
// reading its internal structure, so results are complete, valid files.

import { u16, u32, u32be, u16be, ascii, eq, MB, latin1, yieldUI, checkAbort } from './util.js';

// -- searching ---------------------------------------------------------------

/** Absolute offset of the first `needle` in [start, limitEnd), or -1. */
export async function findForward(src, start, needle, limitEnd, chunk = 4 * MB) {
  const first = needle[0], keep = needle.length - 1;
  let pos = start, tail = new Uint8Array(0);
  while (pos < limitEnd) {
    const data = await src.read(pos, Math.min(chunk, limitEnd - pos));
    if (!data.length) break;
    let buf = data, base = pos;
    if (tail.length) {
      buf = new Uint8Array(tail.length + data.length);
      buf.set(tail);
      buf.set(data, tail.length);
      base = pos - tail.length;
    }
    const last = buf.length - needle.length;
    let i = buf.indexOf(first);
    while (i !== -1 && i <= last) {
      if (eq(buf, i, needle)) return base + i;
      i = buf.indexOf(first, i + 1);
    }
    tail = keep ? buf.slice(Math.max(0, buf.length - keep)) : new Uint8Array(0);
    pos += data.length;
  }
  return -1;
}

// -- JPEG ----------------------------------------------------------------------

const SOF = new Set([0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF]);

// After a Start-Of-Scan header, find the next real marker (not FF00 / RSTn / FFFF).
async function skipEntropy(src, pos, maxEnd, chunk = 1 * MB) {
  while (pos < maxEnd) {
    const d = await src.read(pos, Math.min(chunk, maxEnd - pos));
    if (d.length < 2) return -1;
    let i = d.indexOf(0xFF);
    while (i !== -1 && i + 1 < d.length) {
      const m = d[i + 1];
      if ((m >= 0x01 && m <= 0xCF) || (m >= 0xD8 && m <= 0xFE)) return pos + i;
      i = d.indexOf(0xFF, i + 1);
    }
    pos += d.length - 1;          // keep the last byte: it may be an 0xFF
  }
  return -1;
}

async function jpegEnd(src, start, maxEnd) {
  // Walk marker segments. Skipping each by its declared length means an embedded
  // EXIF thumbnail (with its own FFD9) cannot fool us.
  let pos = start + 2, sawSof = false, sawSos = false;
  while (pos + 2 <= maxEnd) {
    const h = await src.read(pos, 4);
    if (h.length < 2 || h[0] !== 0xFF) return null;
    const m = h[1];
    if (m === 0xFF) { pos += 1; continue; }
    if (m === 0xD9) return sawSof && sawSos ? { length: pos + 2 - start, ext: 'jpg' } : null;
    if (m === 0x00 || m === 0xD8) return null;
    if (m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { pos += 2; continue; }
    if (h.length < 4) return null;
    const seglen = u16be(h, 2);
    if (seglen < 2) return null;
    if (SOF.has(m)) sawSof = true;
    pos += 2 + seglen;
    if (m === 0xDA) {
      sawSos = true;
      pos = await skipEntropy(src, pos, maxEnd);
      if (pos < 0) return null;
    }
  }
  return null;
}

// -- PNG -----------------------------------------------------------------------

const IHDR = ascii('IHDR'), IEND = ascii('IEND');
const isAlpha4 = (h) => {
  for (let i = 4; i < 8; i++) {
    const c = h[i];
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false;
  }
  return true;
};

async function pngEnd(src, start, maxEnd) {
  let pos = start + 8, first = true;
  while (pos + 12 <= maxEnd) {
    const h = await src.read(pos, 8);
    if (h.length < 8) return null;
    const length = u32be(h, 0);
    if (!isAlpha4(h) || length > 0x7FFFFFFF) return null;
    if (first) {
      if (!eq(h, 4, IHDR) || length !== 13) return null;
      first = false;
    }
    pos += 12 + length;                       // length + type + data + CRC
    if (eq(h, 4, IEND)) return pos <= maxEnd ? { length: pos - start, ext: 'png' } : null;
    if (pos > maxEnd) return null;
  }
  return null;
}

// -- GIF -----------------------------------------------------------------------

async function skipSubblocks(src, pos, maxEnd) {
  while (pos < maxEnd) {
    const b = await src.read(pos, 1);
    if (!b.length) return -1;
    if (b[0] === 0) return pos + 1;
    pos += 1 + b[0];
  }
  return -1;
}

async function gifEnd(src, start, maxEnd) {
  const head = await src.read(start, 13);
  if (head.length < 13 || !(eq(head, 0, ascii('GIF87a')) || eq(head, 0, ascii('GIF89a')))) return null;
  let pos = start + 13;
  if (head[10] & 0x80) pos += 3 * 2 ** ((head[10] & 7) + 1);
  while (pos < maxEnd) {
    const b = await src.read(pos, 1);
    if (!b.length) return null;
    const t = b[0];
    if (t === 0x3B) return { length: pos + 1 - start, ext: 'gif' };
    if (t === 0x21) {
      pos = await skipSubblocks(src, pos + 2, maxEnd);
    } else if (t === 0x2C) {
      const desc = await src.read(pos + 1, 9);
      if (desc.length < 9) return null;
      pos += 10;
      if (desc[8] & 0x80) pos += 3 * 2 ** ((desc[8] & 7) + 1);
      pos = await skipSubblocks(src, pos + 1, maxEnd);       // +1: LZW code size byte
    } else {
      return null;
    }
    if (pos < 0) return null;
  }
  return null;
}

// -- PDF -----------------------------------------------------------------------

const EOF_MARK = ascii('%%EOF');
const PDF_CONTINUES = /^[ \t\r\n\f\v]*(\d+[ \t\r\n\f\v]+\d+[ \t\r\n\f\v]+obj|xref|trailer|startxref)/;

async function pdfEnd(src, start, maxEnd) {
  const eof = await findForward(src, start + 5, EOF_MARK, maxEnd);
  if (eof < 0) return null;
  let end = eof + 5;
  // Re-saved and "linearized" PDFs contain several %%EOF markers; if more PDF
  // content follows, continue to the next one.
  for (;;) {
    if (!PDF_CONTINUES.test(latin1(await src.read(end, 64)))) break;
    const nxt = await findForward(src, end, EOF_MARK, maxEnd);
    if (nxt < 0) break;
    end = nxt + 5;
  }
  const t = await src.read(end, 2);
  if (t.length >= 2 && t[0] === 13 && t[1] === 10) end += 2;
  else if (t.length >= 1 && (t[0] === 10 || t[0] === 13)) end += 1;
  return { length: end - start, ext: 'pdf' };
}

// -- ZIP and ZIP-based formats (docx, xlsx, pptx, odf, apk, jar) ------------------

const ZIP_METHODS = new Set([0, 8, 9, 12, 14, 93, 95, 98]);
const EOCD_SIG = Uint8Array.of(0x50, 0x4B, 0x05, 0x06);

async function zipNames(src, cdStart, cdSize) {
  if (cdSize > 8 * MB) return [];
  const data = await src.read(cdStart, cdSize);
  const dec = new TextDecoder('utf-8');
  const names = [];
  let i = 0;
  while (i + 46 <= data.length && data[i] === 0x50 && data[i + 1] === 0x4B && data[i + 2] === 1 && data[i + 3] === 2) {
    const nlen = u16(data, i + 28), xlen = u16(data, i + 30), clen = u16(data, i + 32);
    names.push(dec.decode(data.subarray(i + 46, i + 46 + nlen)));
    i += 46 + nlen + xlen + clen;
  }
  return names;
}

function zipKind(names) {
  const has = (p) => names.some((n) => n.startsWith(p));
  if (names.includes('[Content_Types].xml')) {
    if (has('word/')) return 'docx';
    if (has('xl/')) return 'xlsx';
    if (has('ppt/')) return 'pptx';
    return 'zip';
  }
  if (names.includes('AndroidManifest.xml')) return 'apk';
  if (names.includes('META-INF/MANIFEST.MF')) return 'jar';
  if (names.includes('mimetype')) return 'odf';
  return 'zip';
}

async function zipEnd(src, start, maxEnd) {
  const head = await src.read(start, 30);
  if (head.length < 30) return null;
  const ver = u16(head, 4), method = u16(head, 8), nlen = u16(head, 26);
  if (ver > 100 || !ZIP_METHODS.has(method) || nlen === 0) return null;
  const name = await src.read(start + 30, nlen);
  if (name.length < nlen || name.some((c) => c < 0x20)) return null;
  let pos = start + 30;
  for (;;) {
    const eocd = await findForward(src, pos, EOCD_SIG, maxEnd);
    if (eocd < 0) return null;
    const rec = await src.read(eocd, 22);
    if (rec.length === 22) {
      const cdSize = u32(rec, 12), cdOff = u32(rec, 16), clen = u16(rec, 20);
      const cdStart = eocd - cdSize;
      // the end record must be consistent with where THIS zip started
      if (cdStart - cdOff === start && eocd + 22 + clen <= maxEnd) {
        return { length: eocd + 22 + clen - start, ext: zipKind(await zipNames(src, cdStart, cdSize)) };
      }
    }
    pos = eocd + 4;
  }
}

// -- the table, scanning and carving -------------------------------------------------

export const FILE_TYPES = [
  { name: 'jpg', label: 'Photos (JPG)', header: Uint8Array.of(0xFF, 0xD8, 0xFF), finder: jpegEnd, maxSize: 64 * MB },
  { name: 'png', label: 'Images (PNG)', header: Uint8Array.of(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A), finder: pngEnd, maxSize: 64 * MB },
  { name: 'gif', label: 'Images (GIF)', header: ascii('GIF8'), finder: gifEnd, maxSize: 32 * MB },
  { name: 'pdf', label: 'PDF documents', header: ascii('%PDF-'), finder: pdfEnd, maxSize: 256 * MB },
  { name: 'zip', label: 'Word/Excel/PowerPoint/ZIP', header: Uint8Array.of(0x50, 0x4B, 0x03, 0x04), finder: zipEnd, maxSize: 1024 * MB },
];

export function selectTypes(names) {
  if (!names || !names.length) return FILE_TYPES;
  const wanted = new Set(names.map((n) => n.trim().toLowerCase()));
  const bad = [...wanted].filter((n) => !FILE_TYPES.some((t) => t.name === n));
  if (bad.length) throw new Error('Unknown type(s): ' + bad.join(', '));
  return FILE_TYPES.filter((t) => wanted.has(t.name));
}

/** Pass 1: every offset where a file header appears. Files sit on sector
 *  boundaries, so by default only multiples of `align` (512) are checked. */
export async function scanHeaders(src, types, { align = 512, onProgress, signal } = {}) {
  const hdrs = types.map((t) => ({ name: t.name, h: t.header }));
  const maxLen = Math.max(...hdrs.map((x) => x.h.length));
  const CHUNK = 8 * MB;
  const hits = [];
  for (let pos = 0; pos < src.size; pos += CHUNK) {
    checkAbort(signal);
    const data = await src.read(pos, CHUNK + maxLen - 1);
    const limit = Math.min(CHUNK, data.length);
    const startI = (align - (pos % align)) % align;
    if (align >= 16) {
      for (let i = startI; i < limit; i += align) {
        const b = data[i];
        for (const x of hdrs) if (b === x.h[0] && eq(data, i, x.h)) hits.push([pos + i, x.name]);
      }
    } else {
      for (const x of hdrs) {
        let i = data.indexOf(x.h[0]);
        while (i !== -1 && i < limit) {
          if ((pos + i) % align === 0 && eq(data, i, x.h)) hits.push([pos + i, x.name]);
          i = data.indexOf(x.h[0], i + 1);
        }
      }
    }
    if (onProgress) onProgress({ phase: 'scan', done: Math.min(pos + CHUNK, src.size), total: src.size });
    await yieldUI();
  }
  hits.sort((a, b) => a[0] - b[0]);
  return hits;
}

/** Find every recoverable file. Returns [{type, offset, size}] in disk order. */
export async function findFiles(src, opts = {}) {
  const { types = FILE_TYPES, align = 512, minSize = 32, onProgress, onFound, signal } = opts;
  const byName = Object.fromEntries(types.map((t) => [t.name, t]));
  const hits = await scanHeaders(src, types, { align, onProgress, signal });
  const results = [];
  let nextFree = 0;
  for (let k = 0; k < hits.length; k++) {
    const [off, tname] = hits[k];
    if (off < nextFree) continue;                 // inside a file we already found
    if (k % 50 === 0) {
      checkAbort(signal);
      if (onProgress) onProgress({ phase: 'check', done: k, total: hits.length });
      await yieldUI();
    }
    const t = byName[tname];
    let found = null;
    try {
      found = await t.finder(src, off, Math.min(src.size, off + t.maxSize));
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
    }
    if (!found || found.length < minSize) continue;
    const item = { type: found.ext, offset: off, size: found.length };
    results.push(item);
    nextFree = off + found.length;
    if (onFound) onFound(item);
  }
  if (onProgress) onProgress({ phase: 'check', done: hits.length, total: hits.length });
  return results;
}

/** Stream the bytes of a carved file. */
export async function* carvedChunks(src, item, chunk = 4 * MB) {
  let off = item.offset, left = item.size;
  while (left > 0) {
    const d = await src.read(off, Math.min(chunk, left));
    if (!d.length) return;
    yield d;
    off += d.length;
    left -= d.length;
  }
}
