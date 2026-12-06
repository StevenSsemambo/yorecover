// Phase 1 in JavaScript: signature-based file carving.
// Finds the start of known file types and works out where each file ends by
// reading its internal structure, so results are complete, valid files.

import { u16, u32, u64, u32be, u16be, u64be, ascii, eq, MB, latin1, yieldUI, checkAbort, crc32 } from './util.js';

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

// -- MP4 / MOV / M4A / 3GP / HEIC (ISO base media: a sequence of boxes) ---------------------

const BMFF_BOXES = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'moof', 'mfra', 'sidx', 'styp',
  'pdin', 'meta', 'uuid', 'udta', 'junk', 'pnot', 'ssix', 'prft', 'emsg']);
const BRAND_EXT = (b) => {
  if (/^(heic|heix|heim|heis|hevc|hevx|mif1|msf1)$/.test(b)) return 'heic';
  if (/^(avif|avis)$/.test(b)) return 'avif';
  if (/^M4[AB] $/.test(b)) return 'm4a';
  if (b === 'M4V ' || b === 'M4VH' || b === 'M4VP') return 'm4v';
  if (b === 'qt  ') return 'mov';
  if (/^3g2/.test(b)) return '3g2';
  if (/^3g[pe]/.test(b)) return '3gp';
  return 'mp4';
};

async function isoEnd(src, start, maxEnd) {
  let pos = start, sawIndex = false, sawMdat = false, ext = 'mp4';
  for (let n = 0; n < 200000 && pos + 8 <= maxEnd; n++) {
    const h = await src.read(pos, 16);
    if (h.length < 8) break;
    let size = u32be(h, 0);
    const type = latin1(h.subarray(4, 8));
    if (n === 0 && type !== 'ftyp') return null;
    if (!BMFF_BOXES.has(type)) break;
    let hdr = 8;
    if (size === 1) {
      if (h.length < 16) break;
      size = u64be(h, 8);
      hdr = 16;
    } else if (size === 0) {
      return null;                                   // "to the end of the file": length unknowable
    }
    if (size < hdr || pos + size > maxEnd) return null;   // truncated or damaged
    if (n === 0) {
      if (size < 16) return null;
      ext = BRAND_EXT(latin1(h.subarray(8, 12)));
    }
    if (type === 'moov' || type === 'moof' || type === 'meta') sawIndex = true;
    if (type === 'mdat') sawMdat = true;
    pos += size;
  }
  return sawIndex && sawMdat && pos - start >= 32 ? { length: pos - start, ext } : null;
}

// -- Ogg (Opus voice notes, Vorbis) ---------------------------------------------------------

const OGGS = ascii('OggS');

async function oggEnd(src, start, maxEnd) {
  let pos = start, seq = -1, serial = null, ext = 'ogg';
  for (let n = 0; n < 5000000 && pos + 27 <= maxEnd; n++) {
    const h = await src.read(pos, 27);
    if (h.length < 27 || !eq(h, 0, OGGS) || h[4] !== 0) return null;
    const sn = u32(h, 14), sq = u32(h, 18), nseg = h[26];
    if (serial === null) serial = sn; else if (sn !== serial) return null;
    if (seq >= 0 && sq !== seq + 1) return null;
    seq = sq;
    const segs = await src.read(pos + 27, nseg);
    if (segs.length < nseg) return null;
    let body = 0;
    for (let i = 0; i < nseg; i++) body += segs[i];
    if (n === 0) {
      const first = await src.read(pos + 27 + nseg, 8);
      if (eq(first, 0, ascii('OpusHead'))) ext = 'opus';
    }
    pos += 27 + nseg + body;
    if (pos > maxEnd) return null;
    if (h[5] & 4) return { length: pos - start, ext };    // end-of-stream page
  }
  return null;
}

// -- RIFF (WAV, AVI, WebP) ------------------------------------------------------------------

async function riffEnd(src, start, maxEnd) {
  const h = await src.read(start, 16);
  if (h.length < 16) return null;
  const size = u32(h, 4), kind = latin1(h.subarray(8, 12)), first = latin1(h.subarray(12, 16));
  let ext = null;
  if (kind === 'WAVE' && first === 'fmt ') ext = 'wav';
  else if (kind === 'AVI ' && first === 'LIST') ext = 'avi';
  else if (kind === 'WEBP' && /^VP8[ LX]$/.test(first)) ext = 'webp';
  if (!ext || size < 12) return null;
  const total = size + 8;
  return start + total <= maxEnd ? { length: total, ext } : null;
}

// -- BMP ----------------------------------------------------------------------------------------

async function bmpEnd(src, start, maxEnd) {
  const h = await src.read(start, 30);
  if (h.length < 30) return null;
  const size = u32(h, 2), reserved = u32(h, 6), dataOff = u32(h, 10), dib = u32(h, 14);
  if (reserved !== 0 || ![12, 40, 52, 56, 64, 108, 124].includes(dib)) return null;
  if (dataOff < 14 + dib || size < dataOff || start + size > maxEnd) return null;
  return { length: size, ext: 'bmp' };
}

// -- SQLite (WhatsApp, contacts, SMS, browser data on phones) -------------------------------------

const SQLITE_MAGIC = ascii('SQLite format 3\0');

async function sqliteEnd(src, start, maxEnd) {
  const h = await src.read(start, 100);
  if (h.length < 100) return null;
  let page = u16be(h, 16);
  if (page === 1) page = 65536;
  if (page < 512 || (page & (page - 1)) !== 0) return null;
  const pages = u32be(h, 28);
  if (!pages || u32be(h, 24) !== u32be(h, 92)) return null;    // size in header is only valid if these match
  if (![1, 2].includes(h[18]) || ![1, 2].includes(h[19]) || ![1, 2, 3].includes(u32be(h, 56))) return null;
  const length = page * pages;
  return start + length <= maxEnd ? { length, ext: 'sqlite' } : null;
}

// -- 7-Zip --------------------------------------------------------------------------------------------

async function sevenZipEnd(src, start, maxEnd) {
  const h = await src.read(start, 32);
  if (h.length < 32 || h[6] !== 0) return null;
  if (crc32(h.subarray(12, 32)) !== u32(h, 8)) return null;     // the start header is self-checking
  const length = 32 + u64(h, 12) + u64(h, 20);
  return start + length <= maxEnd ? { length, ext: '7z' } : null;
}

// -- Old Microsoft Office (DOC, XLS, PPT) and Outlook MSG: OLE compound files -----------------------

const OLE_FREE = 0xFFFFFFFF;

async function oleEnd(src, start, maxEnd) {
  const h = await src.read(start, 512);
  if (h.length < 512) return null;
  const major = u16(h, 26), shift = u16(h, 30);
  if (u16(h, 28) !== 0xFFFE || u16(h, 32) !== 6) return null;
  if (!((major === 3 && shift === 9) || (major === 4 && shift === 12))) return null;
  const ss = 1 << shift, per = ss / 4;
  const nFat = u32(h, 44), dirStart = u32(h, 48);
  let difat = u32(h, 68), nDifat = u32(h, 72);
  if (nFat === 0 || nFat > 2048) return null;
  const fatIds = [];
  for (let i = 0; i < 109 && fatIds.length < nFat; i++) fatIds.push(u32(h, 76 + i * 4));
  while (fatIds.length < nFat && nDifat-- > 0 && difat < 0xFFFFFFFA) {
    const d = await src.read(start + (difat + 1) * ss, ss);
    if (d.length < ss) return null;
    for (let i = 0; i < per - 1 && fatIds.length < nFat; i++) fatIds.push(u32(d, i * 4));
    difat = u32(d, ss - 4);
  }
  if (fatIds.length < nFat) return null;
  const fat = new Uint32Array(nFat * per);
  let lastUsed = -1;
  for (let k = 0; k < nFat; k++) {
    const at = start + (fatIds[k] + 1) * ss;
    if (at + ss > maxEnd) return null;
    const d = await src.read(at, ss);
    if (d.length < ss) return null;
    for (let j = 0; j < per; j++) {
      const v = u32(d, j * 4);
      fat[k * per + j] = v;
      if (v !== OLE_FREE) lastUsed = k * per + j;
    }
  }
  const length = (lastUsed + 2) * ss;
  if (lastUsed < 0 || start + length > maxEnd) return null;
  // The directory names the document kind.
  const names = [];
  let sec = dirStart;
  for (let n = 0; n < 16 && sec < fat.length && sec < 0xFFFFFFFA; n++) {
    const d = await src.read(start + (sec + 1) * ss, ss);
    if (d.length < ss) break;
    for (let o = 0; o + 128 <= d.length; o += 128) {
      const nl = u16(d, o + 64);
      if (nl >= 2 && nl <= 64) names.push(new TextDecoder('utf-16le').decode(d.subarray(o, o + nl - 2)));
    }
    sec = fat[sec];
  }
  let ext = 'ole';
  if (names.includes('WordDocument')) ext = 'doc';
  else if (names.includes('Workbook') || names.includes('Book')) ext = 'xls';
  else if (names.includes('PowerPoint Document')) ext = 'ppt';
  else if (names.includes('__properties_version1.0')) ext = 'msg';
  return { length, ext };
}

// -- the table, scanning and carving -------------------------------------------------

export const FILE_TYPES = [
  { name: 'jpg', label: 'Photos (JPG)', header: Uint8Array.of(0xFF, 0xD8, 0xFF), finder: jpegEnd, maxSize: 64 * MB },
  { name: 'png', label: 'Images (PNG)', header: Uint8Array.of(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A), finder: pngEnd, maxSize: 64 * MB },
  { name: 'gif', label: 'Images (GIF)', header: ascii('GIF8'), finder: gifEnd, maxSize: 32 * MB },
  { name: 'bmp', label: 'Images (BMP)', header: ascii('BM'), finder: bmpEnd, maxSize: 64 * MB },
  { name: 'pdf', label: 'PDF documents', header: ascii('%PDF-'), finder: pdfEnd, maxSize: 256 * MB },
  { name: 'zip', label: 'Word/Excel/PowerPoint/ZIP', header: Uint8Array.of(0x50, 0x4B, 0x03, 0x04), finder: zipEnd, maxSize: 1024 * MB },
  { name: 'ole', label: 'Old Word/Excel/PowerPoint (DOC, XLS, PPT)', header: Uint8Array.of(0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1), finder: oleEnd, maxSize: 256 * MB },
  { name: 'mp4', label: 'Videos, phone photos and audio (MP4, MOV, 3GP, M4A, HEIC)', header: ascii('ftyp'), headerOffset: 4, finder: isoEnd, maxSize: 8192 * MB },
  { name: 'ogg', label: 'Voice notes and audio (Opus, OGG)', header: ascii('OggS'), finder: oggEnd, maxSize: 512 * MB },
  { name: 'riff', label: 'Audio, video and images (WAV, AVI, WebP)', header: ascii('RIFF'), finder: riffEnd, maxSize: 4096 * MB },
  { name: 'sqlite', label: 'Databases (SQLite: WhatsApp, contacts, SMS)', header: SQLITE_MAGIC, finder: sqliteEnd, maxSize: 2048 * MB },
  { name: '7z', label: '7-Zip archives', header: Uint8Array.of(0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C), finder: sevenZipEnd, maxSize: 2048 * MB },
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
  const hdrs = types.map((t) => ({ name: t.name, h: t.header, o: t.headerOffset || 0 }));
  const maxLen = Math.max(...hdrs.map((x) => x.o + x.h.length));
  const CHUNK = 8 * MB;
  const hits = [];
  for (let pos = 0; pos < src.size; pos += CHUNK) {
    checkAbort(signal);
    const data = await src.read(pos, CHUNK + maxLen - 1);
    const limit = Math.min(CHUNK, data.length);
    const startI = (align - (pos % align)) % align;
    if (align >= 16) {
      for (let i = startI; i < limit; i += align) {
        for (const x of hdrs) if (data[i + x.o] === x.h[0] && eq(data, i + x.o, x.h)) hits.push([pos + i, x.name]);
      }
    } else {
      for (const x of hdrs) {
        let j = data.indexOf(x.h[0], x.o);
        while (j !== -1) {
          const i = j - x.o;
          if (i >= limit) break;
          if ((pos + i) % align === 0 && eq(data, j, x.h)) hits.push([pos + i, x.name]);
          j = data.indexOf(x.h[0], j + 1);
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
