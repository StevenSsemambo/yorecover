// NTFS tests against a REAL image made with mkntfs and the ntfs-3g driver
// (python/make_ntfs_fixture.py): live, deleted, fragmented and Recycle Bin files.
// Expected contents are SHA-256 hashes recorded at creation, independent of the parser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import * as E from '../public/js/engine/index.js';

const dir = new URL('../testdata/', import.meta.url);
const exp = JSON.parse(readFileSync(new URL('ntfs-expected.json', dir), 'utf8'));
const IMG = new Uint8Array(gunzipSync(readFileSync(new URL('ntfs.img.gz', dir))));
const sha = (u8) => createHash('sha256').update(u8).digest('hex');

async function read(vol, ent) {
  const parts = [], info = {};
  for await (const c of E.fileChunks(vol, ent, info)) parts.push(c);
  return { data: E.concat(parts), status: info.status };
}

async function scan(img, mutate) {
  const src = E.bufferSource(img);
  const vols = await E.findVolumes(src);
  assert.equal(vols.length, 1);
  const vol = vols[0];
  await vol.loadFat();
  if (mutate) await mutate(vol);
  const ents = [];
  for await (const e of vol.walk({})) ents.push(e);
  return { src, vol, ents };
}

let shared;
const base = () => (shared ??= scan(IMG.slice()));
const stripDrive = (p) => p.replace(/^[A-Za-z]:\\/, '').replace(/\\/g, '/');

test('ntfs: a whole-disk NTFS image is detected, with no partition table', async () => {
  const { vol } = await base();
  assert.equal(vol.kind, 'NTFS');
  assert.equal(vol.start, 0);
  assert.match(vol.summary(), /^NTFS volume/);
});

test('ntfs: every live file comes back byte-for-byte, with name, folder, size and date', async () => {
  const { vol, ents } = await base();
  for (const [path, want] of Object.entries(exp.live)) {
    const e = ents.find((x) => !x.deleted && x.path === path);
    assert.ok(e, `missing live file ${path}`);
    assert.equal(e.size, want.size, path);
    assert.equal(Math.floor(e.mtime.getTime() / 1000), want.mtime, `${path} modified time`);
    const { data, status } = await read(vol, e);
    assert.equal(status, 'ok', path);
    assert.equal(sha(data), want.sha256, path);
  }
});

test('ntfs: fragmented files (many extents, including a deleted one) are reassembled in order', async () => {
  const { vol, ents } = await base();
  for (const path of ['frag/fragA.bin', 'frag/fragB.bin', 'frag/fragC.bin', 'frag/fragD.bin']) {
    const e = ents.find((x) => x.path === path);
    assert.ok(e.ntfs.ranges.length > 1, `${path} should be fragmented, has ${e.ntfs.ranges.length} extents`);
    const want = exp.live[path] || exp.deleted[path];
    assert.equal(sha((await read(vol, e)).data), want.sha256, path);
  }
});

test('ntfs: deleted files are listed, recovered intact, and marked as deleted', async () => {
  const { vol, ents } = await base();
  for (const [path, want] of Object.entries(exp.deleted)) {
    const e = ents.find((x) => x.deleted && x.path === path);
    assert.ok(e, `missing deleted file ${path}`);
    const { data, status } = await read(vol, e);
    assert.equal(status, 'deleted', path);
    assert.equal(sha(data), want.sha256, path);
  }
  const tiny = ents.find((x) => x.path === 'docs/tiny_deleted.txt');
  assert.ok(tiny.ntfs.inline, 'a tiny file lives inside its file-table record');
});

test('ntfs: Recycle Bin items get their original names and folders back, emptied or not', async () => {
  const { vol, ents } = await base();
  for (const [orig, want] of Object.entries(exp.recycle)) {
    const root = 'Recycle Bin/' + stripDrive(orig);
    const targets = want.isDir
      ? Object.entries(want.children).map(([rel, h]) => [`${root}/${rel}`, h])
      : [[root, want.sha256]];
    for (const [path, hash] of targets) {
      const e = ents.find((x) => x.path === path);
      assert.ok(e, `missing recycle item ${path}`);
      assert.equal(e.deleted, !!want.emptied, `${path}: deleted only if the bin was emptied`);
      assert.equal(sha((await read(vol, e)).data), hash, path);
      assert.equal(e.name, path.split('/').pop());
    }
    if (!want.isDir) {
      const e = ents.find((x) => x.path === root);
      assert.equal(e.recycle.orig, orig);
      assert.equal(Math.floor(e.recycle.deletedAt.getTime() / 1000), want.deletedAt);
    }
  }
});

test('ntfs: no system files, no "$I" index files and no lost-folder noise in the results', async () => {
  const { ents } = await base();
  assert.ok(ents.every((e) => !e.path.startsWith('_lost') && !e.path.startsWith('$Extend') && !/(^|\/)\$I/.test(e.path)));
  const files = (o) => Object.values(o).reduce((n, v) => n + (v.children ? Object.keys(v.children).length : 1), 0);
  assert.equal(ents.length, Object.keys(exp.live).length + Object.keys(exp.deleted).length + files(exp.recycle));
});

test('ntfs: a deleted file whose clusters were reused is flagged, not trusted', async () => {
  const { ents } = await scan(IMG.slice(), async (vol) => {
    await vol.loadBitmap();
    const e = [];
    for await (const x of vol.walk({})) if (x.path === 'docs/old.pdf') e.push(x);
    const cs = vol.clusterSize;
    for (const [abs, len] of e[0].ntfs.ranges) {
      for (let c = abs / cs; c < (abs + len) / cs; c++) vol.bitmap[Math.floor(c / 8)] |= 1 << (c % 8);   // "someone wrote here"
    }
  });
  assert.equal(ents.find((x) => x.path === 'docs/old.pdf').ntfs.status, 'deleted-maybe-overwritten');
  assert.equal(ents.find((x) => x.path === 'docs/tiny_deleted.txt').ntfs.status, 'deleted');
});

test('ntfs: wiped first sector -> the backup boot sector at the end of the volume is used', async () => {
  const img = IMG.slice();
  img.fill(0, 0, 512);
  const vols = await E.findVolumes(E.bufferSource(img));
  assert.equal(vols.length, 1);
  assert.equal(vols[0].start, 0);
  assert.match(vols[0].note, /backup/);
  await vols[0].loadFat();
  const names = [];
  for await (const e of vols[0].walk({})) names.push(e.path);
  assert.ok(names.includes('photos/big.bin'));
});

test('ntfs: damaged first file-table record -> the file table copy ($MFTMirr) is used', async () => {
  const img = IMG.slice();
  const bs = img.subarray(0, 512);
  const cs = (bs[11] | (bs[12] << 8)) * bs[13];
  const mft = Number(new DataView(img.buffer).getBigUint64(48, true)) * cs;
  img.fill(0, mft, mft + 1024);
  const { vol, ents } = await scan(img);
  assert.match(vol.note, /backup copy/);
  const e = ents.find((x) => x.path === 'photos/img1.bin');
  assert.equal(sha((await read(vol, e)).data), exp.live['photos/img1.bin'].sha256);
});

test('ntfs: a torn record is skipped; everything else still comes back', async () => {
  const img = IMG.slice();
  const { ents: before } = await scan(IMG.slice());
  const victim = before.find((x) => x.path === 'docs/report.txt');
  const bs = img.subarray(0, 512);
  const cs = (bs[11] | (bs[12] << 8)) * bs[13];
  const mft = Number(new DataView(img.buffer).getBigUint64(48, true)) * cs;
  img[mft + victim.cluster * 1024 + 510] ^= 0xFF;        // break the update-sequence check
  const { ents } = await scan(img);
  assert.equal(ents.find((x) => x.path === 'docs/report.txt'), undefined);
  assert.equal(ents.length, before.length - 1);
});

// -- parts --------------------------------------------------------------------------------------------------

test('recycle $I parsing: both Windows formats, and rejection of junk', () => {
  const le = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
  const ft = (BigInt(1710502200) + 11644473600n) * 10000000n;
  const path = 'C:\\Users\\Me\\a b.docx\0';
  const u16 = new Uint8Array(Buffer.from(path, 'utf16le'));
  const v2 = E.concat([le(2), le(4096), le(ft), Uint8Array.of(path.length, 0, 0, 0), u16]);
  const v1 = E.concat([le(1), le(4096), le(ft), u16, new Uint8Array(520 - u16.length)]);
  for (const b of [v1, v2]) {
    const r = E.parseRecycleI(b);
    assert.equal(r.orig, 'C:\\Users\\Me\\a b.docx');
    assert.equal(r.size, 4096);
    assert.equal(Math.floor(r.deleted.getTime() / 1000), 1710502200);
  }
  assert.equal(E.parseRecycleI(new Uint8Array(200)), null);
  assert.equal(E.parseRecycleI(E.concat([le(7), new Uint8Array(100)])), null);
  assert.deepEqual(E.normalizeOrig('D:\\a\\..\\b\\c.txt'), { full: 'a/b/c.txt', name: 'c.txt' });
  assert.equal(E.normalizeOrig('C:\\'), null);
});

test('fileChunks: resident data and sparse holes (zeros) are streamed correctly', async () => {
  const src = E.bufferSource(Uint8Array.from({ length: 100 }, (_, i) => i));
  const mk = (runs, inline) => ({ src, fileRuns: () => ({ runs, status: 'ok', inline }) });
  const all = async (v) => E.concat(await (async () => { const p = []; for await (const c of E.fileChunks(v, {})) p.push(c); return p; })());
  const sparse = await all(mk([[10, 5], [null, 7], [50, 3]]));
  assert.deepEqual([...sparse], [10, 11, 12, 13, 14, 0, 0, 0, 0, 0, 0, 0, 50, 51, 52]);
  assert.deepEqual([...(await all(mk([], Uint8Array.of(9, 8, 7))))], [9, 8, 7]);
});
