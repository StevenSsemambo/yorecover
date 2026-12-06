// Tests for the bad-sector map reader and the Recovery Advisor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import * as E from '../public/js/engine/index.js';

const td = (n) => new URL('../testdata/' + n, import.meta.url);
const image = (n) => new Uint8Array(gunzipSync(readFileSync(td(n))));
const MB = 1024 * 1024;
const le32 = (n) => Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24);

// -- the map ---------------------------------------------------------------------------------------------

test('map: reads a real YoImage map and reports exactly what was unreadable', () => {
  const m = E.parseMapfile(readFileSync(td('yoimage-sample.map'), 'utf8'), 2 * MB);
  assert.deepEqual(m.bad.map((b) => [b.pos, b.size, b.st]), [[300 * 1024, 4096, '-'], [MB, 512, '-']]);
  assert.equal(m.unreadable, 4096 + 512);
  assert.equal(m.blocks.reduce((n, b) => n + b.size, 0), 2 * MB);
});

test('map: reads a GNU ddrescue map, including its other statuses', () => {
  const text = `# Mapfile. Created by GNU ddrescue version 1.27
# current_pos  current_status  current_pass
0x00001000     +               1
#      pos        size  status
0x00000000  0x00001000  +
0x00001000  0x00000200  *
0x00001200  0x00000200  /
0x00001400  0x00000200  -
0x00001600  0x00000A00  ?
0x00002000  0x00002000  +
`;
  const m = E.parseMapfile(text, 0x4000);
  assert.equal(m.unreadable, 0x200 * 3 + 0xA00);          // *, /, - and ? are all "not copied"
  assert.deepEqual(m.bad.map((b) => b.st), ['*', '/', '-', '?'], 'unreadable blocks of different kinds stay distinct');
});

test('map: overlap counting handles edges, gaps and unreadable ranges', () => {
  const m = E.parseMapfile('0x0 + 1\n0x0 0x100 +\n0x100 0x100 -\n0x200 0x100 +\n0x300 0x100 -\n', 0x400);
  assert.equal(E.mapOverlap(m, [[0, 0x100]]), 0);
  assert.equal(E.mapOverlap(m, [[0xF0, 0x20]]), 0x10, 'only the part inside the bad block counts');
  assert.equal(E.mapOverlap(m, [[0xFF, 0x200]]), 0x100, 'covers one whole bad block');
  assert.equal(E.mapOverlap(m, [[0xFF, 0x202]]), 0x101, 'and one byte of the next');
  assert.equal(E.mapOverlap(m, [[0x100, 0x300]]), 0x200);
  assert.equal(E.mapOverlap(m, [[0, 0x400]]), 0x200);
  assert.equal(E.mapOverlap(m, [[null, 100], [0x300, 0x100]]), 0x100, 'sparse holes are skipped');
});

test('map: rejects maps that are damaged or belong to another drive', () => {
  assert.throws(() => E.parseMapfile('hello world', 100), /does not look like/);
  assert.throws(() => E.parseMapfile('0x0 + 1\n0x0 0x10 +\n0x20 0x10 +\n', 0x100), /gap/);
  assert.throws(() => E.parseMapfile('0x0 + 1\n0x0 0x2000 +\n', 0x1000), /different drive/);
  assert.throws(() => E.parseMapfile('# only comments\n', 0x1000), /empty/);
  const short = E.parseMapfile('0x0 + 1\n0x0 0x10 +\n', 0x100);
  assert.equal(short.unreadable, 0xF0, 'space after the end of a short map counts as not copied');
});

// -- the advisor ----------------------------------------------------------------------------------------------

const advise = (bytes, opts) => E.analyzeImage(E.bufferSource(bytes), opts);
const has = (r, re, level) => r.findings.some((f) => re.test(f.text) && (!level || f.level === level));

test('advisor: a readable FAT disk -> good, with the file system named', async () => {
  const r = await advise(image('fat32.img.gz'));
  assert.equal(r.outlook, 'good');
  assert.ok(has(r, /FAT32 volume found.*deleted files can come back/s, 'good'));
});

test('advisor: a readable NTFS disk -> good, and the Recycle Bin is mentioned', async () => {
  const r = await advise(image('ntfs.img.gz'));
  assert.equal(r.outlook, 'good');
  assert.ok(has(r, /NTFS volume found.*Recycle Bin/s));
});

test('advisor: a disk that is all zeros -> poor, explained as wiped/TRIM, not as a promise', async () => {
  const r = await advise(new Uint8Array(4 * MB));
  assert.equal(r.outlook, 'poor');
  assert.ok(has(r, /100% of this disk reads as blank.*TRIM/s, 'warn'));
  assert.ok(has(r, /No file system was recognised/));
});

test('advisor: erased flash (all 0xFF) is recognised', async () => {
  const r = await advise(new Uint8Array(4 * MB).fill(0xFF));
  assert.equal(r.outlook, 'poor');
  assert.ok(has(r, /all ones \(0xFF\).*erased flash/s));
});

test('advisor: BitLocker and LUKS volumes are detected as encrypted, even behind a partition table', async () => {
  const bl = new Uint8Array(4 * MB).fill(0x55);
  bl.set(new TextEncoder().encode('-FVE-FS-'), 3);
  assert.ok(has(await advise(bl), /BitLocker encrypted volume.*unlocked first/s, 'bad'));
  assert.equal((await advise(bl)).outlook, 'poor');

  const luks = new Uint8Array(4 * MB);
  luks.set(Uint8Array.of(0x4C, 0x55, 0x4B, 0x53, 0xBA, 0xBE), 2048 * 512);       // LUKS header at partition 1
  luks[446 + 4] = 0x83; luks.set(le32(2048), 446 + 8); luks.set(le32(4000), 446 + 12);
  luks[510] = 0x55; luks[511] = 0xAA;
  const r = await advise(luks);
  assert.ok(has(r, /LUKS \(Linux\) encrypted volume/));
  assert.equal(r.outlook, 'poor');
});

test('advisor: ext4 / HFS+ / APFS are recognised but flagged as not readable yet, with the fallback named', async () => {
  const ext = new Uint8Array(4 * MB).fill(0x41);
  ext[1080] = 0x53; ext[1081] = 0xEF;
  const r = await advise(ext);
  assert.equal(r.outlook, 'partial');
  assert.ok(has(r, /Linux ext2\/3\/4 volume was found.*cannot read its file list yet.*content search/s, 'warn'));
  const hfs = new Uint8Array(4 * MB).fill(0x41);
  hfs.set(new TextEncoder().encode('H+'), 1024);
  assert.ok(has(await advise(hfs), /Mac HFS\+/));
  const apfs = new Uint8Array(4 * MB).fill(0x41);
  apfs.set(new TextEncoder().encode('NXSB'), 32);
  assert.ok(has(await advise(apfs), /Apple APFS/));
});

test('advisor: random data with no structure is "unclear", with the encryption caveat', async () => {
  const r = await advise(randomBytes(4 * MB));
  assert.equal(r.outlook, 'unclear');
  assert.ok(has(r, /looks random.*encrypted disk/s, 'warn'));
});

test('advisor: large disks are sampled, and the estimate is labelled as such', async () => {
  const big = { size: 40 * 1024 * MB, async read(off, len) { return new Uint8Array(len); } };   // 40 GiB of zeros, never allocated
  const r = await E.analyzeImage(big, { volumes: [] });
  assert.equal(r.outlook, 'poor');
  assert.ok(has(r, /Based on 192 samples/));
  assert.equal(r.stats.exact, false);
});

test('advisor: a bad-sector map adds honest damage findings, and downgrades a mostly-unreadable copy', async () => {
  const img = image('fat32.img.gz');
  const clean = E.parseMapfile(`0x0 + 1\n0x0 0x${img.length.toString(16)} +\n`, img.length);
  assert.ok(has(await advise(img, { map: clean }), /no unreadable areas/, 'good'));

  const some = E.parseMapfile(`0x0 + 1\n0x0 0x1000 +\n0x1000 0x1000 -\n0x2000 0x${(img.length - 0x2000).toString(16)} +\n`, img.length);
  const r = await advise(img, { map: some });
  assert.ok(has(r, /4\.0 KB .*could not be read.*damaged/s, 'warn'));
  assert.ok(has(r, /very start of the drive/));
  assert.equal(r.outlook, 'good', 'a few bad sectors do not make a readable file system poor');

  const most = E.parseMapfile(`0x0 + 1\n0x0 0x1000 +\n0x1000 0x${(img.length - 0x1000).toString(16)} -\n`, img.length);
  assert.equal((await advise(img, { map: most })).outlook, 'poor');
});
