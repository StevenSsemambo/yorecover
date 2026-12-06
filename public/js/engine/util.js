// Small helpers shared by the engine. No dependencies; runs in browsers and Node.

export const KB = 1024;
export const MB = 1024 * KB;

export const u16 = (b, o) => b[o] | (b[o + 1] << 8);
export const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
export const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 4294967296;
export const u16be = (b, o) => (b[o] << 8) | b[o + 1];
export const u32be = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

export const u64be = (b, o) => u32be(b, o) * 4294967296 + u32be(b, o + 4);

export const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** Does `pat` appear in `b` at offset `o`? Out-of-range reads simply fail to match. */
export function eq(b, o, pat) {
  for (let i = 0; i < pat.length; i++) if (b[o + i] !== pat[i]) return false;
  return true;
}

export function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** FAT/exFAT packed date + time -> Date (local time), or null if it is nonsense. */
export function dosDatetime(date, time) {
  const y = 1980 + (date >> 9), mo = (date >> 5) & 15, d = date & 31;
  const h = time >> 11, mi = (time >> 5) & 63, s = (time & 31) * 2;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const dt = new Date(y, mo - 1, d, h, mi, s);
  return dt.getMonth() === mo - 1 && dt.getDate() === d ? dt : null;
}

/** Let the browser repaint / handle input during long loops (no-op cost in Node). */
export const yieldUI = () => new Promise((r) => setTimeout(r, 0));

export function checkAbort(signal) {
  if (signal && signal.aborted) {
    const e = new Error('Cancelled');
    e.name = 'AbortError';
    throw e;
  }
}

export function latin1(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

/** Make one file/folder name safe on Windows, macOS and Linux (never "..", never a path). */
const WIN_BAD = /[<>:"/\\|?*\u0000-\u001f]/g;
const RESERVED = new Set(['CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => 'COM' + (i + 1)),
  ...Array.from({ length: 9 }, (_, i) => 'LPT' + (i + 1))]);

export function safeComponent(name) {
  let n = String(name).replace(WIN_BAD, '_').trim().replace(/[. ]+$/, '');
  if (n === '' || n === '.' || n === '..') n = '_';
  if (RESERVED.has(n.split('.')[0].toUpperCase())) n = '_' + n;
  if (n.length > 180) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 && n.length - dot <= 12 ? n.slice(dot) : '';
    n = n.slice(0, 180 - ext.length) + ext;
  }
  return n;
}

export function formatBytes(n) {
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(v >= 100 ? 0 : 1) + ' ' + u[i];
}

// -- CRC-32 (zip, png, 7z): incremental, pass the previous result as `crc` ------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, crc = 0) {
  let c = (~crc) >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (~c) >>> 0;
}
