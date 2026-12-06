// Tests for the Batch 1 additions: more carve formats, SHA-256, integrity checks and
// the task layer. Files are built from the format specifications, independent of the
// engine code under test, and buried in noise so the carver has to find them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import * as E from '../public/js/engine/index.js';

// -- independent helpers (do not reuse engine code) ---------------------------------------
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xFFFFFFFF; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
const be32 = (n) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const le32 = (n) => Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24);
const le16 = (n) => Uint8Array.of(n & 255, n >>> 8);
const cat = (...p) => E.concat(p.map((x) => (typeof x === 'string' ? Uint8Array.from(x, (c) => c.charCodeAt(0)) : x)));
const sha = (u8) => createHash('sha256').update(u8).digest('hex');
const noise = (n) => randomBytes(n).fill(0x55, 0, 0);          // random, but never a signature we care about
const quiet = (n) => new Uint8Array(n);                         // zeros: no false headers

/** A disk: files placed on 512-byte boundaries with zero padding between. */
function disk(...files) {
  const parts = [quiet(2048)];
  for (const f of files) { parts.push(f); parts.push(quiet(512 - (f.length % 512) + 1024)); }
  return E.bufferSource(E.concat(parts));
}
async function carve(src, types) {
  return E.findFiles(src, { types: types ? E.selectTypes(types) : undefined });
}
const slice = async (src, it) => { const p = []; for await (const c of E.carvedChunks(src, it)) p.push(c); return E.concat(p); };

// -- SHA-256 ------------------------------------------------------------------------------------------
test('sha256: matches Node for odd sizes fed in odd pieces', () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 129, 5000]) {
    const b = randomBytes(n);
    const h = new E.Sha256();
    for (let i = 0; i < n; i += 37) h.update(b.subarray(i, i + 37));
    assert.equal(h.hex(), sha(b), `size ${n}`);
  }
  assert.equal(E.sha256Hex(new Uint8Array(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('crc32: standard check value, and incremental use', () => {
  const s = new TextEncoder().encode('123456789');
  assert.equal(E.crc32(s), 0xCBF43926);
  assert.equal(E.crc32(s.subarray(4), E.crc32(s.subarray(0, 4))), 0xCBF43926);
});

// -- MP4 / HEIC -------------------------------------------------------------------------------------------
const box = (type, payload) => cat(be32(8 + payload.length), type, payload);
const mp4 = (brand = 'isom', mdatSize = 3000) => cat(
  box('ftyp', cat(brand, be32(0), brand)),
  box('moov', quiet(120).fill(7)),
  box('mdat', randomBytes(mdatSize)),
);

test('carve mp4: finds a video, its exact length, and the brand decides the extension', async () => {
  const v = mp4('isom'), mov = mp4('qt  '), g = mp4('3gp4'), a = mp4('M4A '), heic = cat(
    box('ftyp', cat('heic', be32(0), 'mif1')), box('meta', quiet(60).fill(1)), box('mdat', randomBytes(2000)));
  const src = disk(v, mov, g, a, heic);
  const found = await carve(src, ['mp4']);
  assert.deepEqual(found.map((f) => f.type), ['mp4', 'mov', '3gp', 'm4a', 'heic']);
  assert.deepEqual(found.map((f) => f.size), [v, mov, g, a, heic].map((f) => f.length));
  assert.equal(sha(await slice(src, found[0])), sha(v));
});

test('carve mp4: a video cut short is rejected, not returned broken', async () => {
  const v = mp4('isom');
  const found = await carve(E.bufferSource(E.concat([quiet(2048), v.subarray(0, v.length - 500)])), ['mp4']);
  assert.equal(found.length, 0);
});

// -- Ogg / Opus ----------------------------------------------------------------------------------------------
function oggPage(seq, flags, body, serial = 77) {
  const segs = [];
  for (let n = body.length; ; n -= 255) { segs.push(Math.min(255, n)); if (n < 255) break; }
  const page = cat('OggS', Uint8Array.of(0, flags), quiet(8), le32(serial), le32(seq), quiet(4), Uint8Array.of(segs.length), Uint8Array.from(segs), body);
  // CRC: polynomial 0x04C11DB7, MSB first, zero start, over the page with the CRC field zeroed
  let c = 0;
  for (const byte of page) { c ^= byte << 24; for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04C11DB7 : c << 1; c >>>= 0; }
  page.set(le32(c), 22);
  return page;
}
const opus = () => cat(oggPage(0, 2, cat('OpusHead', quiet(11))), oggPage(1, 0, randomBytes(600)), oggPage(2, 4, randomBytes(90)));

test('carve ogg: finds an Opus voice note through to its last page; validator checks every page CRC', async () => {
  const f = opus();
  const src = disk(f);
  const found = await carve(src, ['ogg']);
  assert.equal(found.length, 1);
  assert.equal(found[0].type, 'opus');
  assert.equal(found[0].size, f.length);
  assert.equal((await E.verifyBytes('opus', f)).status, 'ok');
  const hurt = f.slice(); hurt[200] ^= 0xFF;
  assert.equal((await E.verifyBytes('opus', hurt)).status, 'bad');
});

test('carve ogg: a missing page (gap in sequence numbers) is not accepted', async () => {
  const f = cat(oggPage(0, 2, cat('OpusHead', quiet(11))), oggPage(2, 4, randomBytes(50)));
  assert.equal((await carve(disk(f), ['ogg'])).length, 0);
});

// -- RIFF, BMP, SQLite, 7z -----------------------------------------------------------------------------------------
test('carve riff: WAV and WebP get their own extensions and exact sizes', async () => {
  const wav = cat('RIFF', le32(4 + 24 + 8 + 400), 'WAVE', 'fmt ', le32(16), quiet(16), 'data', le32(400), randomBytes(400));
  const webp = cat('RIFF', le32(4 + 8 + 100), 'WEBP', 'VP8 ', le32(100), randomBytes(100));
  const found = await carve(disk(wav, webp), ['riff']);
  assert.deepEqual(found.map((f) => [f.type, f.size]), [['wav', wav.length], ['webp', webp.length]]);
});

test('carve bmp: needs a plausible header, so stray "BM" bytes are ignored', async () => {
  const px = 40 * 40 * 3;
  const bmp = cat('BM', le32(54 + px), quiet(4), le32(54), le32(40), le32(40), le32(40), le16(1), le16(24), quiet(24), randomBytes(px));
  const fake = cat('BM', randomBytes(100));
  const found = await carve(disk(fake, bmp), ['bmp']);
  assert.equal(found.length, 1);
  assert.equal(found[0].size, bmp.length);
});

test('carve sqlite: size comes from the page size and page count in the header', async () => {
  const db = new Uint8Array(4096 * 3);
  db.set(cat('SQLite format 3\0'), 0);
  db.set(Uint8Array.of(0x10, 0x00), 16);       // page size 4096
  db[18] = 1; db[19] = 1;
  db.set(be32(1), 24); db.set(be32(3), 28); db.set(be32(1), 56); db.set(be32(1), 92);
  const found = await carve(disk(db), ['sqlite']);
  assert.equal(found.length, 1);
  assert.deepEqual([found[0].type, found[0].size], ['sqlite', 12288]);
});

test('carve 7z: found from the self-checking start header; index CRC verified', async () => {
  const next = randomBytes(40), body = randomBytes(500);
  const tail = cat(body, next);
  const start = cat(le64(body.length), le64(next.length), le32(crc(next)));
  function le64(n) { return cat(le32(n), le32(0)); }
  const f = cat(Uint8Array.of(0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0, 4), le32(crc(start)), start, tail);
  const found = await carve(disk(f), ['7z']);
  assert.equal(found.length, 1);
  assert.equal(found[0].size, f.length);
  assert.equal((await E.verifyBytes('7z', f)).status, 'ok');
  const hurt = f.slice(); hurt[f.length - 3] ^= 1;
  assert.equal((await E.verifyBytes('7z', hurt)).status, 'bad');
});

// -- old Office (OLE) ---------------------------------------------------------------------------------------------------
function oleFile(streamName) {
  const h = new Uint8Array(512);
  h.set(Uint8Array.of(0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1), 0);
  h.set(le16(0x3E), 24); h.set(le16(3), 26); h.set(le16(0xFFFE), 28); h.set(le16(9), 30); h.set(le16(6), 32);
  h.set(le32(1), 44); h.set(le32(1), 48);                   // one FAT sector, directory in sector 1
  h.set(le32(0xFFFFFFFE), 68);
  h.fill(0xFF, 76, 76 + 109 * 4); h.set(le32(0), 76);       // DIFAT: FAT is sector 0
  const fat = new Uint8Array(512).fill(0xFF);
  fat.set(le32(0xFFFFFFFD), 0); fat.set(le32(0xFFFFFFFE), 4); fat.set(le32(0xFFFFFFFE), 8);
  const dir = new Uint8Array(512);
  const put = (i, name) => { const u = Buffer.from(name + '\0', 'utf16le'); dir.set(u, i * 128); dir.set(le16(u.length), i * 128 + 64); };
  put(0, 'Root Entry'); put(1, streamName);
  return cat(h, fat, dir, randomBytes(512));                 // sector 2 holds document data
}

test('carve ole: finds the file, sizes it from the FAT, and names the kind from its directory', async () => {
  const doc = oleFile('WordDocument'), xls = oleFile('Workbook'), ppt = oleFile('PowerPoint Document');
  const found = await carve(disk(doc, xls, ppt), ['ole']);
  assert.deepEqual(found.map((f) => f.type), ['doc', 'xls', 'ppt']);
  assert.ok(found.every((f) => f.size === 2048));
});

// -- integrity checks ------------------------------------------------------------------------------------------------------
function pngChunk(type, data) { return cat(be32(data.length), type, data, be32(crc(cat(type, data)))); }
const goodPng = () => cat(Uint8Array.of(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A),
  pngChunk('IHDR', cat(be32(2), be32(2), Uint8Array.of(8, 2, 0, 0, 0))), pngChunk('IDAT', randomBytes(64)), pngChunk('IEND', new Uint8Array(0)));

test('verify png: intact passes, one flipped byte is caught', async () => {
  const p = goodPng();
  assert.equal((await E.verifyBytes('png', p)).status, 'ok');
  const hurt = p.slice(); hurt[40] ^= 0x10;
  assert.equal((await E.verifyBytes('png', hurt)).status, 'bad');
});

test('verify jpg: a zeroed-out stretch is reported, normal data is "unknown"', async () => {
  const j = cat(Uint8Array.of(0xFF, 0xD8, 0xFF), randomBytes(5000).map((x) => x | 1), Uint8Array.of(0xFF, 0xD9));
  assert.equal((await E.verifyBytes('jpg', j)).status, 'unknown');
  const z = j.slice(); z.fill(0, 1000, 4000);
  assert.equal((await E.verifyBytes('jpg', z)).status, 'bad');
});

function zipOf(entries) {
  const locals = [], central = [];
  let off = 0;
  for (const [name, data, method] of entries) {
    const comp = method === 8 ? deflateRawSync(data) : data;
    const nm = cat(name);
    const local = cat(be32(0x504B0304), le16(20), le16(0), le16(method), quiet(4), le32(crc(data)), le32(comp.length), le32(data.length), le16(nm.length), le16(0), nm, comp);
    central.push(cat(Uint8Array.of(0x50, 0x4B, 1, 2), le16(20), le16(20), le16(0), le16(method), quiet(4), le32(crc(data)), le32(comp.length), le32(data.length), le16(nm.length), quiet(12), le32(off), nm));
    locals.push(local);
    off += local.length;
  }
  const cd = E.concat(central);
  return cat(...locals, cd, Uint8Array.of(0x50, 0x4B, 5, 6), quiet(4), le16(entries.length), le16(entries.length), le32(cd.length), le32(off), le16(0));
}

test('verify zip: stored and deflated entries are checked against their CRC-32', async () => {
  const text = new TextEncoder().encode('hello world '.repeat(200));
  const z = zipOf([['a.txt', text, 8], ['b.bin', randomBytes(300), 0]]);
  assert.equal((await E.verifyBytes('zip', z)).status, 'ok');
  const cdOff = new DataView(z.buffer, z.byteOffset).getUint32(z.length - 22 + 16, true);
  const stored = z.slice(); stored[cdOff - 1] ^= 0xFF;                          // last byte of b.bin's data
  assert.equal((await E.verifyBytes('zip', stored)).status, 'bad');
  const flipped = z.slice(); flipped[70] ^= 0xFF;                               // inside a.txt's compressed data
  assert.equal((await E.verifyBytes('zip', flipped)).status, 'bad');
  assert.equal((await E.verifyBytes('zip', z.subarray(0, z.length - 40))).status, 'bad');
});

// -- the task layer (what the worker runs) ---------------------------------------------------------------------------------------
test('tasks: carve streams batched results and progress; hash matches Node', async () => {
  const f1 = goodPng(), v = mp4('isom');
  const img = E.concat([quiet(2048), f1, quiet(512 - (f1.length % 512) + 1024), v, quiet(4096)]);
  const blob = new Blob([img]);
  const events = [];
  const res = await E.runTask('carve', { file: blob }, (e) => events.push(e), new AbortController().signal);
  const items = events.filter((e) => e.kind === 'found').flatMap((e) => e.items);
  assert.equal(res.count, 2);
  assert.deepEqual(items.map((i) => i.type), ['png', 'mp4']);
  assert.ok(events.some((e) => e.kind === 'progress'));

  const h = await E.runTask('hash', { file: blob }, () => {}, new AbortController().signal);
  assert.equal(h.sha256, sha(img));
  assert.equal(h.size, img.length);
});

test('tasks: cancelling stops the job with an AbortError', async () => {
  const blob = new Blob([quiet(40 * 1024 * 1024)]);
  const ctrl = new AbortController();
  const p = E.runTask('hash', { file: blob }, () => ctrl.abort(), ctrl.signal);
  await assert.rejects(p, (e) => e.name === 'AbortError');
});
