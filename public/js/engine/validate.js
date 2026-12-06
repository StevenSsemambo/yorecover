// Integrity checks: "does this recovered file hold together?" Exact checks (CRCs the
// file format itself carries) give a trustworthy answer; the rest stay "unknown".
// Result: { status: 'ok' | 'bad' | 'unknown', reason }.
//   ok       every internal checksum matched
//   bad      a checksum or structure check failed, so the file is damaged
//   unknown  no way to tell without opening it in a real program

import { u16, u32, u32be, ascii, eq, crc32, concat, MB } from './util.js';

export const VERIFY_MAX_BYTES = 64 * MB;

const OK = (reason = '') => ({ status: 'ok', reason });
const BAD = (reason) => ({ status: 'bad', reason });
const UNKNOWN = (reason = '') => ({ status: 'unknown', reason });

// PNG: every chunk carries a CRC-32 of its type and data.
function verifyPng(b) {
  let pos = 8, sawEnd = false;
  while (pos + 12 <= b.length) {
    const len = u32be(b, pos);
    if (pos + 12 + len > b.length) return BAD('a chunk runs past the end of the file');
    const stored = u32be(b, pos + 8 + len);
    if (crc32(b.subarray(pos + 4, pos + 8 + len)) !== stored) return BAD('a checksum inside the picture does not match');
    if (eq(b, pos + 4, ascii('IEND'))) { sawEnd = true; break; }
    pos += 12 + len;
  }
  return sawEnd ? OK('all picture checksums match') : BAD('the picture has no end marker');
}

// JPEG has no checksum. A long run of zero bytes in the image data means sectors were
// zeroed out, which is what a wiped or failing flash disk produces.
function verifyJpeg(b) {
  let run = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0) { if (++run >= 2048) return BAD('part of the picture data is blank (zeroed sectors)'); } else run = 0;
  }
  return UNKNOWN();
}

// Ogg: each page has its own CRC (polynomial 0x04C11DB7, not reflected).
const OGG_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04C11DB7 : c << 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function oggCrc(b, start, len) {
  let c = 0;
  for (let i = 0; i < len; i++) {
    const byte = i >= 22 && i < 26 ? 0 : b[start + i];     // the CRC field counts as zero
    c = ((c << 8) ^ OGG_TABLE[((c >>> 24) ^ byte) & 255]) >>> 0;
  }
  return c;
}

function verifyOgg(b) {
  let pos = 0, pages = 0;
  while (pos + 27 <= b.length) {
    if (!eq(b, pos, ascii('OggS'))) return BAD('the audio stream is broken');
    const nseg = b[pos + 26];
    let body = 0;
    for (let i = 0; i < nseg; i++) body += b[pos + 27 + i];
    const len = 27 + nseg + body;
    if (pos + len > b.length) return BAD('the audio stream is cut short');
    if (oggCrc(b, pos, len) !== u32(b, pos + 22)) return BAD('an audio page checksum does not match');
    pages++;
    pos += len;
  }
  return pages ? OK('all audio page checksums match') : UNKNOWN();
}

// 7-Zip: the headers are covered by CRCs.
function verify7z(b) {
  const off = u32(b, 12), size = u32(b, 20);
  if (32 + off + size > b.length) return BAD('the archive is cut short');
  return crc32(b.subarray(32 + off, 32 + off + size)) === u32(b, 28)
    ? OK('the archive index checksum matches') : BAD('the archive index checksum does not match');
}

// ZIP, DOCX, XLSX, PPTX...: every entry has a CRC-32 of its uncompressed content.
async function verifyZip(b) {
  let e = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (b[i] === 0x50 && b[i + 1] === 0x4B && b[i + 2] === 5 && b[i + 3] === 6) { e = i; break; }
  }
  if (e < 0) return BAD('the file has no ZIP end record');
  const count = u16(b, e + 10), cdSize = u32(b, e + 12), cdOff = u32(b, e + 16);
  if (count === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) return UNKNOWN('ZIP64');
  if (cdOff + cdSize > e) return BAD('the ZIP index is damaged');
  let pos = cdOff, checked = 0, outBytes = 0;
  for (let n = 0; n < count; n++) {
    if (pos + 46 > b.length || u32(b, pos) !== 0x02014B50) return BAD('the ZIP index is damaged');
    const method = u16(b, pos + 10), crc = u32(b, pos + 16), csize = u32(b, pos + 20), usize = u32(b, pos + 24);
    const nlen = u16(b, pos + 28), xlen = u16(b, pos + 30), clen = u16(b, pos + 32), lho = u32(b, pos + 42);
    pos += 46 + nlen + xlen + clen;
    if (lho + 30 > b.length || u32(b, lho) !== 0x04034B50) return BAD('a file inside is missing its header');
    const dataAt = lho + 30 + u16(b, lho + 26) + u16(b, lho + 28);
    if (dataAt + csize > cdOff) return BAD('a file inside is cut short');
    const data = b.subarray(dataAt, dataAt + csize);
    if (method === 0) {
      if (crc32(data) !== crc) return BAD('a file inside does not match its checksum');
    } else if (method === 8 && typeof DecompressionStream !== 'undefined') {
      let c = 0, total = 0;
      try {
        const ds = new DecompressionStream('deflate-raw');
        const w = ds.writable.getWriter();
        const feed = w.write(data).then(() => w.close());
        feed.catch(() => {});
        const r = ds.readable.getReader();
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          c = crc32(value, c);
          total += value.length;
          outBytes += value.length;
          if (outBytes > 1024 * MB) return UNKNOWN('too large to check fully');
        }
        await feed;
      } catch {
        return BAD('a file inside cannot be unpacked');
      }
      if (c !== crc || total !== usize) return BAD('a file inside does not match its checksum');
    } else {
      continue;
    }
    checked++;
  }
  return checked ? OK(`${checked} files inside checked`) : UNKNOWN();
}

const ZIPLIKE = new Set(['zip', 'docx', 'xlsx', 'pptx', 'odf', 'apk', 'jar']);

/** Check a whole file held in memory. Callers should skip files over VERIFY_MAX_BYTES. */
export async function verifyBytes(ext, bytes) {
  try {
    if (ext === 'png') return verifyPng(bytes);
    if (ext === 'jpg' || ext === 'jpeg') return verifyJpeg(bytes);
    if (ext === 'ogg' || ext === 'opus') return verifyOgg(bytes);
    if (ext === '7z') return verify7z(bytes);
    if (ZIPLIKE.has(ext)) return await verifyZip(bytes);
  } catch {
    return UNKNOWN();
  }
  return UNKNOWN();
}

/** Same, but reading the file from an async iterable of chunks. */
export async function verifyChunks(ext, chunks, size) {
  if (size > VERIFY_MAX_BYTES) return UNKNOWN('too large to check here');
  const parts = [];
  for await (const c of chunks) parts.push(c);
  return verifyBytes(ext, concat(parts));
}
