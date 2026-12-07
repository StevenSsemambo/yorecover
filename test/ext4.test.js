// ext2/3/4 tests against REAL images made with mke2fs and the Linux kernel (python/make_ext4_fixture.py):
// files created and DELETED through a mounted file system, so deleted files look exactly as on a real disk.
// Expected contents are SHA-256 hashes recorded before deleting, independent of the parser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import * as E from '../public/js/engine/index.js';

const dir = new URL('../testdata/', import.meta.url);
const exp = JSON.parse(readFileSync(new URL('ext4-expected.json', dir), 'utf8'));
const load = (n) => new Uint8Array(gunzipSync(readFileSync(new URL(n + '.img.gz', dir))));
const IMG = { ext4: load('ext4'), ext3: load('ext3'), inline: load('ext4-inline'), debugfs: load('ext4-debugfs') };
const sha = (u8) => createHash('sha256').update(u8).digest('hex');

async function read(vol, ent) {
  const parts = [], info = {};
  for await (const c of E.fileChunks(vol, ent, info)) parts.push(c);
  return { data: E.concat(parts), status: info.status };
}

async function scan(img, opts = {}) {
  const src = E.bufferSource(img);
  const vols = await E.findVolumes(src);
  assert.equal(vols.length, 1, 'exactly one volume');
  const vol = vols[0];
  await vol.loadFat();
  const ents = [];
  for await (const e of vol.walk(opts)) ents.push(e);
  return { src, vol, ents };
}

const cache = {};
const base = (k) => (cache[k] ??= scan(IMG[k].slice()));

test('ext4: a whole-disk ext4 image is detected, with its label and no partition table', async () => {
  const { vol } = await base('ext4');
  assert.equal(vol.kind, 'ext4');
  assert.equal(vol.start, 0);
  assert.match(vol.summary(), /^ext4 volume.*"YoExt4"/);
});

test('ext4: every live file comes back byte-for-byte, with name, folder, size and date', async () => {
  const { vol, ents } = await base('ext4');
  for (const [path, want] of Object.entries(exp.ext4.live)) {
    const e = ents.find((x) => !x.deleted && x.path === path);
    assert.ok(e, `missing live file ${path}`);
    assert.equal(e.size, want.size, path);
    assert.equal(Math.floor(e.mtime.getTime() / 1000), want.mtime, `${path} modified time`);
    const { data, status } = await read(vol, e);
    assert.equal(status, 'ok', path);
    assert.equal(sha(data), want.sha256, path);
  }
});

test('ext4: a folder of 300 files (a hashed tree), a sparse file and fragmented files are all read correctly', async () => {
  const { ents } = await base('ext4');
  assert.equal(ents.filter((e) => !e.deleted && e.path.startsWith('many/')).length, 298, '300 files minus the 2 deleted');
  const sparse = ents.find((e) => e.path === 'docs/sparse.bin');
  assert.equal(sparse.size, 2 * 1024 * 1024);
  assert.ok(sparse.ext4.ranges.some((r) => r[0] === null), 'holes are zero ranges, not read from disk');
  const frag = ents.find((e) => e.path === 'frag/fragA.bin');
  assert.ok(frag.ext4.ranges.length > 3, 'fragA is in several pieces');
});

test('ext4: files deleted by the kernel come back with name, folder, size and exact content', async () => {
  const { vol, ents } = await base('ext4');
  const names = ['docs/work/budget.xlsx', 'photos/img_0003.jpg', 'frag/fragC.bin', 'many/f0007.txt', 'many/f0100.txt', 'victimB.bin'];
  for (const path of names) {
    const want = exp.ext4.deleted[path];
    const e = ents.find((x) => x.deleted && x.path === path);
    assert.ok(e, `missing deleted file ${path}`);
    assert.equal(e.size, want.size, path);
    const { data, status } = await read(vol, e);
    assert.equal(status, 'deleted', path);
    assert.equal(sha(data), want.sha256, `${path} content`);
  }
});

test('ext4: a deleted fragmented file is put back in order from its old extent list', async () => {
  const { vol, ents } = await base('ext4');
  const e = ents.find((x) => x.deleted && x.path === 'frag/fragC.bin');
  assert.ok(e.ext4.ranges.length > 3, 'was in several pieces');
  assert.equal(sha((await read(vol, e)).data), exp.ext4.deleted['frag/fragC.bin'].sha256);
});

test('ext4: a deleted folder tree (rm -r) is rebuilt with its names and structure', async () => {
  const { vol, ents } = await base('ext4');
  for (const path of ['old/2019/a.pdf', 'old/2019/b.jpg', 'old/c.txt']) {
    const e = ents.find((x) => x.deleted && x.path === path);
    assert.ok(e, `missing ${path}`);
    assert.equal(sha((await read(vol, e)).data), exp.ext4.deleted[path].sha256, path);
  }
});

test('ext4: a deleted file whose space the disk has since reused is flagged, not passed off as good', async () => {
  const { vol, ents } = await base('ext4');
  const e = ents.find((x) => x.deleted && x.path === 'victimA.bin');
  assert.ok(e, 'victimA.bin is still listed, by name');
  assert.equal(e.size, exp.ext4.deleted['victimA.bin'].size);
  const { data, status } = await read(vol, e);
  assert.equal(status, 'deleted-maybe-overwritten');
  assert.notEqual(sha(data), exp.ext4.deleted['victimA.bin'].sha256, 'the content really is gone');
});

test('ext4: nothing listed as live is a deleted file, and nothing deleted shows twice', async () => {
  const { ents } = await base('ext4');
  for (const path of Object.keys(exp.ext4.deleted)) {
    if (path === 'victimA.bin' || path.startsWith('old')) continue;
    assert.ok(!ents.some((x) => !x.deleted && x.path === path), `${path} must not be live`);
  }
  const keys = ents.map((e) => `${e.deleted}|${e.path}`);
  assert.equal(new Set(keys).size, keys.length, 'no duplicate entries');
});

test('ext4: a deleted file whose name is gone everywhere comes back from the journal as _lost/inode_N', async () => {
  const img = IMG.ext4.slice();
  const name = new TextEncoder().encode(exp.ext4.orphan.name_bytes);
  let wiped = 0;
  outer: for (let i = 0; i + name.length <= img.length; i++) {
    for (let k = 0; k < name.length; k++) if (img[i + k] !== name[k]) continue outer;
    img.fill(0, i, i + name.length);
    wiped++;
  }
  assert.ok(wiped >= 1, 'the name was on the disk');
  const { vol, ents } = await scan(img);
  const e = ents.find((x) => x.deleted && x.orphan && x.size === exp.ext4.orphan.size);
  assert.ok(e, 'recovered without a name');
  assert.match(e.path, /^_lost\/inode_\d+\.jpg$/, 'named by inode, extension from the content');
  assert.equal(sha((await read(vol, e)).data), exp.ext4.orphan.sha256);
});

test('ext4: with the main superblock destroyed, the backup copy is used and files still read', async () => {
  const img = IMG.ext4.slice();
  img.fill(0, 1024, 2048);
  const { vol, ents } = await scan(img);
  assert.match(vol.note, /backup/);
  const e = ents.find((x) => !x.deleted && x.path === 'photos/img_0001.jpg');
  assert.equal(sha((await read(vol, e)).data), exp.ext4.live['photos/img_0001.jpg'].sha256);
});

test('ext4: found inside a partition table (type 0x83), and after the table is wiped (found by scanning)', async () => {
  const off = 1024 * 1024;
  const disk = new Uint8Array(off + IMG.ext4.length);
  disk.set(IMG.ext4, off);
  const sectors = IMG.ext4.length / 512;
  const mbr = (lba, n) => {
    const e = 446;
    disk[e + 4] = 0x83;
    new DataView(disk.buffer).setUint32(e + 8, lba, true);
    new DataView(disk.buffer).setUint32(e + 12, n, true);
    disk[510] = 0x55; disk[511] = 0xAA;
  };
  mbr(off / 512, sectors);
  let r = await scan(disk.slice());
  assert.equal(r.vol.start, off);
  assert.ok(r.ents.some((e) => e.path === 'readme.txt'));
  disk.fill(0, 0, 512);                                  // the partition table is gone
  r = await scan(disk.slice());
  assert.equal(r.vol.start, off, 'found by scanning for the superblock');
  assert.ok(r.ents.some((e) => e.path === 'readme.txt'));
});

async function wipeJournal(img) {
  const { vol } = await scan(img.slice());
  const jino = await vol.readInode(8);
  const m = await vol.extentRuns(jino.ib);
  for (const r of m.runs) img.fill(0, r.p * 4096, (r.p + r.n) * 4096);
  return img;
}

test('ext4 (older style delete): names from the folder slack space and sizes from the dead inode, with no journal at all', async () => {
  const img = await wipeJournal(IMG.debugfs.slice());
  const { vol, ents } = await scan(img);
  assert.equal(vol.journal.ok, false, 'there is no journal to read');
  for (const [path, want] of Object.entries(exp.debugfs.deleted)) {
    const e = ents.find((x) => x.deleted && x.path === path);
    assert.ok(e, `missing deleted ${path}`);
    assert.equal(e.size, want.size, path);
    const { data, status } = await read(vol, e);
    assert.equal(status, 'deleted', path);
    assert.equal(sha(data), want.sha256, path);
  }
  for (const [path, want] of Object.entries(exp.debugfs.live)) {
    const e = ents.find((x) => !x.deleted && x.path === path);
    assert.equal(sha((await read(vol, e)).data), want.sha256, path);
  }
});

test('ext4 (older style delete): with the journal present too, each deleted file is still listed once', async () => {
  const { vol, ents } = await base('debugfs');
  const del = ents.filter((e) => e.deleted);
  assert.equal(del.length, Object.keys(exp.debugfs.deleted).length);
  for (const e of del) assert.equal(sha((await read(vol, e)).data), exp.debugfs.deleted[e.path].sha256, e.path);
});

test('ext4: with the journal wiped, a modern-kernel delete keeps no name or size, so nothing false is listed', async () => {
  const img = await wipeJournal(IMG.ext4.slice());
  const { vol, ents } = await scan(img);
  const live = ents.find((x) => !x.deleted && x.path === 'readme.txt');
  assert.equal(sha((await read(vol, live)).data), exp.ext4.live['readme.txt'].sha256, 'live files are unaffected');
  for (const e of ents.filter((x) => x.deleted)) {
    assert.notEqual(vol.fileRuns(e).status, 'deleted', `${e.path} must not claim to be recoverable without a journal`);
  }
});

test('ext4: includeDeleted:false lists only live files and never touches the journal', async () => {
  const { vol, ents } = await scan(IMG.ext4.slice(), { includeDeleted: false });
  assert.ok(ents.length > 300 && ents.every((e) => !e.deleted));
  assert.equal(vol.journal, null);
});

test('ext3: block-mapped files (single and double indirect) read correctly, and deleted ones come back via the journal', async () => {
  const { vol, ents } = await base('ext3');
  assert.equal(vol.kind, 'ext3');
  assert.equal(vol.bs, 1024);
  for (const [path, want] of Object.entries(exp.ext3.live)) {
    const e = ents.find((x) => !x.deleted && x.path === path);
    assert.ok(e, path);
    assert.equal(sha((await read(vol, e)).data), want.sha256, path);
  }
  for (const [path, want] of Object.entries(exp.ext3.deleted)) {
    const e = ents.find((x) => x.deleted && x.path === path);
    assert.ok(e, `missing deleted ${path}`);
    const { data, status } = await read(vol, e);
    assert.equal(status, 'deleted', path);
    assert.equal(sha(data), want.sha256, path);
  }
});

test('ext4 inline data: tiny files, files spilling into the inode attribute, and folders kept inside the inode', async () => {
  const { vol, ents } = await base('inline');
  for (const [path, want] of Object.entries(exp.inline.live)) {
    const e = ents.find((x) => !x.deleted && x.path === path);
    assert.ok(e, `missing ${path}`);
    assert.equal(sha((await read(vol, e)).data), want.sha256, path);
  }
  const gone = ents.find((x) => x.deleted && x.path === 'sub/gone.txt');
  assert.ok(gone, 'deleted inline file found');
  assert.equal(sha((await read(vol, gone)).data), exp.inline.deleted['sub/gone.txt'].sha256);
});

test('ext4: the Recovery Advisor reports a readable ext volume as readable, with the journal caveat', async () => {
  const r = await E.analyzeImage(E.bufferSource(IMG.ext4.slice()));
  assert.ok(r.findings.some((f) => f.level === 'good' && /ext4 \(Linux\) volume found.*journal/s.test(f.text)));
  assert.ok(!r.findings.some((f) => /cannot read its file list yet/.test(f.text)));
  const r2 = await E.analyzeImage(E.bufferSource(IMG.ext3.slice()));
  assert.ok(r2.findings.some((f) => /ext3 \(Linux\) volume found/.test(f.text)));
});

// Damaged disks must never crash the reader: errors are fine, TypeError/RangeError are bugs.
function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }

test('ext4: a truncated image and randomly corrupted metadata never crash the reader', async () => {
  const cuts = [IMG.ext4.slice(0, IMG.ext4.length >> 1), IMG.ext4.slice(0, 2 * 1024 * 1024), IMG.ext3.slice(0, 3 * 1024 * 1024)];
  for (const img of cuts) {
    const src = E.bufferSource(img);
    for (const v of await E.findVolumes(src)) { await v.loadFat(); for await (const e of v.walk({})) void e; }
  }
  const rand = rng(12345);
  for (let round = 0; round < 40; round++) {
    const img = (round % 2 ? IMG.ext3 : IMG.ext4).slice();
    const span = Math.min(img.length, 1024 * 1024);          // superblock, descriptors, bitmaps, inode tables
    for (let k = 0; k < 150; k++) img[Math.floor(rand() * span)] = Math.floor(rand() * 256);
    const src = E.bufferSource(img);
    try {
      for (const v of await E.findVolumes(src)) {
        await v.loadFat();
        let n = 0;
        for await (const e of v.walk({})) { void e; if (++n > 5000) break; }
      }
    } catch (e) {
      assert.ok(e instanceof E.Ext4Error || e instanceof E.FsError || e.name === 'AbortError', `round ${round}: ${e && e.stack}`);
    }
  }
});

test('ext4: a cancelled walk stops with AbortError', async () => {
  const src = E.bufferSource(IMG.ext4.slice());
  const [vol] = await E.findVolumes(src);
  await vol.loadFat();
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(async () => { for await (const e of vol.walk({ signal: ctl.signal })) void e; }, { name: 'AbortError' });
});
