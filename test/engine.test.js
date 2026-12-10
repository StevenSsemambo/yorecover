// Engine tests. Run: npm test   (Node 18+, no dependencies)
//
// The disk images in test/testdata were made with REAL formatting tools (mkfs.vfat +
// mtools, mkfs.exfat + the exFAT driver). The expected hashes come from the Python
// implementation, so this also proves the JavaScript port agrees with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import * as E from '../public/js/engine/index.js';

const here = new URL('.', import.meta.url);
const expected = JSON.parse(readFileSync(new URL('../testdata/expected.json', here), 'utf8'));
const FS = ['fat12', 'fat16', 'fat32', 'exfat'];
const cache = {};
const load = (name) => {
  cache[name] ??= new Uint8Array(gunzipSync(readFileSync(new URL(`../testdata/${name}.img.gz`, here))));
  return cache[name];
};
const copy = (name) => load(name).slice();
const sha = (u8) => createHash('sha256').update(u8).digest('hex');

async function restore(img, { deleted = true, deep = false } = {}) {
  const src = E.bufferSource(img);
  const vols = await E.findVolumes(src);
  assert.ok(vols.length, 'no volume found');
  const vol = vols[0];
  await vol.loadFat();
  const files = {}, statuses = {};
  for await (const ent of vol.walk({ includeDeleted: deleted, deep })) {
    if (ent.isDir) continue;
    const info = {};
    const parts = [];
    for await (const c of E.fileChunks(vol, ent, info)) parts.push(c);
    const data = E.concat(parts);
    const key = E.outputParts(ent).join('/');
    files[key] = { sha: sha(data), size: data.length };
    statuses[key] = info.status;
  }
  return { vol, files, statuses };
}

const openVol = async (img, opts) => (await E.findVolumes(E.bufferSource(img), opts))[0];

async function wipeFat(img) {
  const v = await openVol(img);
  const n = v.kind === 'exFAT' ? v.bpb.fatLen * v.bps * v.bpb.nfats : v.fatBytes * v.bpb.nfats;
  img.fill(0, v.fatStart, v.fatStart + n);
}

async function quickFormat(img) {
  const v = await openVol(img);
  const roots = [];
  if (v.fat32) {
    await v.loadFat();
    for (const c of v.followChain(v.rootCluster, 10000).clusters) roots.push([v.clusterOffset(c), v.clusterSize]);
  } else {
    roots.push([v.rootStart, v.rootBytes]);
  }
  await wipeFat(img);
  for (const [o, n] of roots) img.fill(0, o, o + n);
}

const KIND = { fat12: 'FAT12', fat16: 'FAT16', fat32: 'FAT32', exfat: 'exFAT' };

// ---------------------------------------------------------------------------------

test('normal restore: byte-exact content with original names (all file systems)', async () => {
  for (const fs of FS) {
    const { vol, files } = await restore(load(fs));
    assert.equal(vol.kind, KIND[fs], fs);
    const exp = expected.fs[fs];
    for (const [path, m] of Object.entries(exp.live)) {
      assert.ok(files[path], `${fs}: missing ${path}`);
      assert.equal(files[path].sha, m.sha256, `${fs}: content differs for ${path}`);
    }
    assert.equal(Object.keys(files).length, Object.keys(exp.live).length + 2, fs);
    assert.equal(files['_deleted/To be deleted.xlsx'].sha, exp.deleted['To be deleted.xlsx'].sha256, fs);
    const gone = Object.entries(files).filter(([k]) => k.startsWith('_deleted/Docs/'));
    assert.equal(gone.length, 1, fs);
    assert.equal(gone[0][1].sha, exp.deleted['Docs/gone.txt'].sha256, fs);
  }
});

test('statuses: live files ok, deleted files flagged', async () => {
  for (const fs of FS) {
    const { statuses } = await restore(load(fs));
    for (const [k, st] of Object.entries(statuses)) {
      if (k.startsWith('_deleted/')) assert.ok(st.startsWith('deleted'), `${fs} ${k} ${st}`);
      else assert.equal(st, 'ok', `${fs} ${k}`);
    }
  }
});

test('deleted files only appear when asked for', async () => {
  for (const fs of FS) {
    const { files } = await restore(load(fs), { deleted: false });
    assert.deepEqual(Object.keys(files).sort(), Object.keys(expected.fs[fs].live).sort(), fs);
  }
});

test('forced volume scan does not duplicate volumes', async () => {
  for (const fs of FS) {
    const vols = await E.findVolumes(E.bufferSource(load(fs)), { forceScan: true });
    assert.equal(vols.length, 1, fs);
  }
});

test('destroyed boot sector: the backup copy is used (FAT32, exFAT)', async () => {
  for (const fs of ['fat32', 'exfat']) {
    const img = copy(fs);
    img.fill(0, 0, 512);
    const { vol, files } = await restore(img);
    assert.match(vol.note, /backup/, fs);
    for (const [path, m] of Object.entries(expected.fs[fs].live)) assert.equal(files[path]?.sha, m.sha256, `${fs} ${path}`);
  }
});

test('destroyed boot sector without a backup finds nothing but does not crash (FAT12/16)', async () => {
  for (const fs of ['fat12', 'fat16']) {
    const img = copy(fs);
    img.fill(0, 0, 512);
    assert.deepEqual(await E.findVolumes(E.bufferSource(img)), []);
  }
});

test('wiped FAT: files in one piece survive, fragmented ones are flagged as guessed', async () => {
  for (const fs of FS) {
    const img = copy(fs);
    await wipeFat(img);
    const { files, statuses } = await restore(img);
    const frag = new Set(expected.fs[fs].fragmented);
    for (const [path, m] of Object.entries(expected.fs[fs].live)) {
      if (frag.has(path)) assert.match(statuses[path], /guess/, `${fs} ${path}`);
      else assert.equal(files[path]?.sha, m.sha256, `${fs} ${path}`);
    }
  }
});

test('quick format: folders are found and files inside are recovered with their names', async () => {
  for (const fs of ['fat12', 'fat16', 'fat32']) {
    const img = copy(fs);
    await quickFormat(img);
    assert.equal((await E.findVolumes(E.bufferSource(img))).length, 1, fs);
    const { files } = await restore(img);
    const byHash = new Map(Object.entries(files).map(([k, v]) => [v.sha, k]));
    const live = expected.fs[fs].live;
    for (const p of ['Docs/Long Document Name here.docx', 'Docs/Sub/Ssemambo Okuyiga.pdf', 'Holiday Photos/IMG_0001.JPG', 'Frag/Second.bin']) {
      const key = byHash.get(live[p].sha256);
      assert.ok(key, `${fs}: not recovered ${p}`);
      assert.ok(key.startsWith('_lost/folder_'), key);
    }
    assert.equal(byHash.has(live['README.TXT'].sha256), false, `${fs}: root file cannot survive`);
    assert.ok(Object.keys(files).some((k) => k.endsWith('/Long Document Name here.docx')), fs);
  }
});

// -- partitions -----------------------------------------------------------------------

function partitioned(fs, type) {
  const body = load(fs);
  const img = new Uint8Array(1024 * 1024 + body.length);
  img.set(body, 1024 * 1024);
  const dv = new DataView(img.buffer);
  img[446 + 4] = type;
  dv.setUint32(446 + 8, 2048, true);
  dv.setUint32(446 + 12, body.length / 512, true);
  img[510] = 0x55; img[511] = 0xAA;
  return img;
}

async function checkPartitioned(fs, img, note) {
  const { vol, files } = await restore(img);
  assert.equal(vol.start, 1024 * 1024, fs);
  if (note) assert.match(vol.note, note, fs);
  for (const [path, m] of Object.entries(expected.fs[fs].live)) assert.equal(files[path]?.sha, m.sha256, `${fs} ${path}`);
}

test('volume inside a partition', async () => {
  for (const [fs, t] of [['fat32', 0x0C], ['fat16', 0x06], ['exfat', 0x07]]) await checkPartitioned(fs, partitioned(fs, t));
});

test('partition table destroyed: volume still found by scanning', async () => {
  for (const [fs, t] of [['fat32', 0x0C], ['fat16', 0x06], ['exfat', 0x07]]) {
    const img = partitioned(fs, t);
    img.fill(0, 0, 512);
    await checkPartitioned(fs, img);
  }
});

test('partition table AND boot sector destroyed: found through the backup boot sector', async () => {
  for (const [fs, t] of [['fat32', 0x0C], ['exfat', 0x07]]) {
    const img = partitioned(fs, t);
    img.fill(0, 0, 512);
    img.fill(0, 1024 * 1024, 1024 * 1024 + 512);
    await checkPartitioned(fs, img, /backup/);
  }
});

// -- carving ---------------------------------------------------------------------------

test('carving finds every file byte-exact and ignores fake headers', async () => {
  const img = load('carve');
  const src = E.bufferSource(img);
  const res = await E.findFiles(src);
  const exp = expected.carve.files;
  assert.deepEqual(res.map((r) => [r.offset, r.type, r.size]), exp.map((e) => [e.offset, e.ext, e.size]));
  for (let i = 0; i < res.length; i++) {
    const parts = [];
    for await (const c of E.carvedChunks(src, res[i])) parts.push(c);
    assert.equal(sha(E.concat(parts)), exp[i].sha256, `file ${i} (${exp[i].ext})`);
  }
  for (const off of expected.carve.junkOffsets) assert.ok(!res.some((r) => r.offset === off));
});

test('carving: type filter and unaligned files need align=1', async () => {
  const img = load('carve');
  const only = await E.findFiles(E.bufferSource(img), { types: E.selectTypes(['pdf']) });
  assert.deepEqual(only.map((r) => r.type), ['pdf', 'pdf']);
  const jpg = expected.carve.files[0];
  const odd = new Uint8Array(100000);
  odd.set(img.subarray(jpg.offset, jpg.offset + jpg.size), 1000);
  assert.equal((await E.findFiles(E.bufferSource(odd))).length, 0);
  const found = await E.findFiles(E.bufferSource(odd), { align: 1 });
  assert.equal(found.length, 1);
  assert.equal(found[0].offset, 1000);
  assert.equal(found[0].size, jpg.size);
});

// -- units ------------------------------------------------------------------------------

function xorshift(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s; };
}

function shortEntry(name11, { attr = 0x20, cluster = 5, size = 10, nt = 0 } = {}) {
  const e = new Uint8Array(32);
  for (let i = 0; i < 11; i++) e[i] = name11.charCodeAt(i);
  e[11] = attr; e[12] = nt;
  new DataView(e.buffer).setUint16(26, cluster, true);
  new DataView(e.buffer).setUint32(28, size, true);
  return e;
}

function lfnEntries(name, name11) {
  const ck = E.lfnChecksum(Uint8Array.from(name11, (c) => c.charCodeAt(0)));
  const units = [...name].map((c) => c.charCodeAt(0));
  units.push(0);
  while (units.length % 13) units.push(0xFFFF);
  const n = units.length / 13, out = [];
  for (let k = 0; k < n; k++) {
    const e = new Uint8Array(32), dv = new DataView(e.buffer);
    e[0] = (k + 1) | (k === n - 1 ? 0x40 : 0);
    e[11] = 0x0F; e[13] = ck;
    const u = units.slice(13 * k, 13 * k + 13);
    [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30].forEach((o, i) => dv.setUint16(o, u[i], true));
    out.push(e);
  }
  return out.reverse();
}

const join = (list) => { const o = new Uint8Array(list.length * 32); list.forEach((e, i) => o.set(e, i * 32)); return o; };
const parse = (data) => E.parseFatDir(data, false, (c) => c >= 2 && c < 1000);
const N11 = 'LONGFI~1TXT';

test('parser: long names, deleted long names, bad checksums, deleted short names', () => {
  const name = 'A fairly long file name with spaces ŋ.txt';
  let out = parse(join([...lfnEntries(name, N11), shortEntry(N11)]));
  assert.deepEqual(out.map((e) => [e.name, e.deleted]), [[name, false]]);

  const raw = [...lfnEntries('Important contract final.docx', N11), shortEntry(N11)];
  raw.forEach((e) => { e[0] = 0xE5; });
  out = parse(join(raw));
  assert.deepEqual(out.map((e) => [e.name, e.deleted]), [['Important contract final.docx', true]]);

  out = parse(join([...lfnEntries('Other name.txt', 'DIFFERENTTXT'), shortEntry(N11)]));
  assert.deepEqual(out.map((e) => e.name), ['LONGFI~1.TXT']);

  const d = shortEntry('REPORT  TXT');
  d[0] = 0xE5;
  assert.deepEqual(parse(join([d])).map((e) => [e.name, e.deleted]), [['_EPORT.TXT', true]]);
});

test('parser: garbage is not mistaken for directory entries or boot sectors', () => {
  const rnd = xorshift(5);
  const junk = new Uint8Array(4096).map(() => rnd() & 0xFF);
  assert.ok(parse(junk).length <= 3);
  for (let i = 0; i < 3000; i++) {
    const s = new Uint8Array(512).map(() => rnd() & 0xFF);
    s[510] = 0x55; s[511] = 0xAA;
    assert.equal(E.parseBoot(s), null);
  }
});

test('CP437 table has 128 characters', () => {
  assert.equal(E.cp437(Uint8Array.of(0x80, 0x81, 0xE1, 0xFF, 0x41)), 'Çüß A');
  const all = E.cp437(Uint8Array.from({ length: 128 }, (_, i) => 128 + i));
  assert.equal([...all].length, 128);
});

test('safeComponent neutralises hostile names', () => {
  assert.equal(E.safeComponent('..'), '_');
  assert.equal(E.safeComponent('.'), '_');
  assert.equal(E.safeComponent('CON'), '_CON');
  assert.equal(E.safeComponent('a<b>:c.txt'), 'a_b__c.txt');
  assert.equal(E.safeComponent('name. '), 'name');
  assert.ok(!E.safeComponent('x/y').includes('/'));
  assert.ok(!E.safeComponent('x\\y').includes('\\'));
  assert.deepEqual(E.outputParts({ path: '../../evil/CON/x.txt', deleted: true }), ['_deleted', '_', '_', 'evil', '_CON', 'x.txt']);
});

test('CachedSource returns the same bytes as direct reads', async () => {
  const rnd = xorshift(99);
  const data = new Uint8Array(3 * 1024 * 1024).map(() => rnd() & 0xFF);
  const src = E.bufferSource(data);
  for (let i = 0; i < 300; i++) {
    const off = rnd() % data.length;
    const len = [1, 4, 100, 511, 513, 4096, 300000, 2000000][rnd() % 8];
    const got = await src.read(off, len);
    assert.deepEqual(got, data.subarray(off, off + len));
  }
});

test('the check step honours Stop at the next drive read, not only between candidates', async () => {
  const img = new Uint8Array(4 * 1024 * 1024);
  for (let off = 0; off < img.length; off += 512 * 8) img.set([0xFF, 0xD8, 0xFF, 0xE0], off);      // lots of candidates, none ends cleanly
  const inner = E.bufferSource(img);
  const ctrl = new AbortController();
  let afterScan = 0, aborted = false;
  const src = { size: inner.size, read: async (o, l) => {
    if (l < 1024 * 1024) { afterScan++; if (afterScan === 3 && !aborted) { aborted = true; ctrl.abort(); } else if (aborted) throw new Error('a read happened after Stop'); }
    return inner.read(o, l);
  } };
  await assert.rejects(E.findFiles(src, { signal: ctrl.signal }), { name: 'AbortError' });
  assert.equal(aborted, true);
});

test('the check step reports progress with a found count, by time as well as every 50 candidates', async () => {
  const img = new Uint8Array(2 * 1024 * 1024);
  for (let off = 0; off < img.length; off += 512 * 4) img.set([0xFF, 0xD8, 0xFF, 0xE0], off);
  const inner = E.bufferSource(img);
  let t = 0;
  const realNow = Date.now; Date.now = () => (t += 100);                               // every call looks 100 ms later
  const events = [];
  try { await E.findFiles({ size: inner.size, read: (o, l) => inner.read(o, l) }, { onProgress: (p) => { if (p.phase === 'check') events.push(p); } }); } finally { Date.now = realNow; }
  assert.ok(events.length > 10, `only ${events.length} progress events, so it is not reporting by time`);
  assert.ok(events.every((e) => typeof e.found === 'number' && e.total > 0));
  assert.equal(events.at(-1).done, events.at(-1).total);
});
