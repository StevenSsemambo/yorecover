'use strict';
// Boot sector and partition table repair that keeps the files: diagnosis (read-only, in the engine) plus the safe
// writer with its undo file. Uses the real FAT16/FAT32/exFAT/NTFS fixture images, damaged the way a crash damages them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { applyWrites, undoWrites, validatePlan, FixWriteError } = require('../fixwrite.cjs');

const DATA = path.join(__dirname, '..', '..', 'testdata');
const fixture = (n) => zlib.gunzipSync(fs.readFileSync(path.join(DATA, `${n}.img.gz`)));
let E;
const engineUrl = (f) => require('node:url').pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'engine', f)).href;
let quickVolumes;
test.before(async () => { E = await import(engineUrl('index.js')); ({ quickVolumes } = await import(engineUrl('fatfs.js'))); });

async function tmpImage(buf) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-fix-'));
  const f = path.join(dir, 'disk.img');
  await fsp.writeFile(f, buf);
  return { dir, f };
}
const sourceOf = (buf) => E.bufferSource(new Uint8Array(buf));
async function filesOf(buf) {
  const src = sourceOf(buf);
  const vols = await E.findVolumes(src);
  const names = [];
  for (const v of vols) { await v.loadFat(); for await (const ent of v.walk({ includeDeleted: false })) if (!ent.isDir) names.push(ent.path.join ? ent.path.join('/') : String(ent.path)); }
  return names.sort();
}
async function repair(f, plan, undoPath, sector = 512) {
  const fh = await fsp.open(f, 'r+');
  try { return await applyWrites(fh, plan.writes, { undoPath, sector, size: (await fh.stat()).size }); } finally { await fh.close(); }
}
const diag = async (buf, o) => E.diagnoseBoot(sourceOf(buf), o);

for (const [name, kind] of [['fat32', 'FAT32'], ['exfat', 'exFAT'], ['ntfs', 'NTFS']]) {
  test(`${kind}: a destroyed boot sector is restored from its backup and every file comes back`, async () => {
    const good = fixture(name);
    const before = await filesOf(good);
    assert.ok(before.length > 3, 'the fixture has files');
    const bad = Buffer.from(good);
    bad.fill(0, 0, 512);                                              // the crash: the first sector is gone
    assert.equal((await diag(good)).healthy, true, 'an undamaged drive is reported healthy and gets no plan');
    const d = await diag(bad);
    assert.equal(d.healthy, false);
    assert.equal(d.issues.length, 1);
    assert.equal(d.issues[0].id, 'boot-sector');
    assert.ok(d.issues[0].writes.every((w) => w.offset % 512 === 0 && w.data.length % 512 === 0));
    assert.ok(d.issues[0].writes.reduce((n, w) => n + w.data.length, 0) <= 12 * 512, 'only a few sectors change');
    const { dir, f } = await tmpImage(bad);
    const r = await repair(f, d.issues[0], path.join(dir, 'undo.json'));
    assert.equal(r.written, d.issues[0].writes.length);
    const fixed = await fsp.readFile(f);
    const a = [...fixed.subarray(0, 512)], b = [...good.subarray(0, 512)];
    if (name === 'exfat') { a[112] = 0; b[112] = 0; }                  // "percent in use" is outside the checksum and may differ in the backup
    assert.deepEqual(a, b, 'the boot sector is the original (apart from the unchecksummed percent-in-use byte)');
    assert.deepEqual(await filesOf(fixed), before, 'every file is listed again');
    assert.equal((await diag(fixed)).healthy, true, 'and the drive is now healthy');
    // undo puts the damage back exactly
    const fh = await fsp.open(f, 'r+');
    await undoWrites(fh, path.join(dir, 'undo.json'));
    await fh.close();
    assert.equal((await fsp.readFile(f)).equals(bad), true, 'undo restores the drive byte for byte');
  });
}

test('exFAT: a backup that fails its checksum is not trusted', async () => {
  const bad = Buffer.from(fixture('exfat'));
  bad.fill(0, 0, 512);
  bad[12 * 512 + 100] ^= 0xFF;                                       // the backup region is damaged too
  const d = await diag(bad);
  assert.equal(d.issues.length, 0);
  assert.equal(d.healthy, false);
});

test('exFAT checksum matches the fixture made by the real mkfs', () => {
  const good = fixture('exfat');
  assert.equal(E.exfatRegionValid(good.subarray(0, 12 * 512), 512), true);
  assert.equal(E.exfatRegionValid(good.subarray(12 * 512, 24 * 512), 512), true);
});

const GAP = 1024 * 1024;
function withMbr(volume, { entries = [], bootcode = false } = {}) {
  const disk = Buffer.alloc(GAP + volume.length);
  volume.copy(disk, GAP);
  if (bootcode) disk.fill(0x90, 0, 440);
  entries.forEach((e, i) => { const o = 446 + 16 * i; disk[o + 4] = e.type; disk.writeUInt32LE(e.lba, o + 8); disk.writeUInt32LE(e.count, o + 12); });
  if (entries.length || bootcode) { disk[510] = 0x55; disk[511] = 0xAA; }
  return disk;
}

for (const [name, kind, type] of [['fat16', 'FAT16', 0x06], ['fat32', 'FAT32', 0x0C], ['exfat', 'exFAT', 0x07], ['ntfs', 'NTFS', 0x07]]) {
  test(`${kind}: a lost partition table is rebuilt, the drive opens the normal way and every file is there`, async () => {
    const vol = fixture(name);
    const disk = withMbr(vol);                                         // no table at all: the drive "asks to be formatted"
    const before = await filesOf(vol);
    assert.equal((await quickVolumes(sourceOf(disk))).filter((v) => v.start === GAP).length, 0, 'the normal way in is closed');
    const d = await diag(disk);
    assert.equal(d.layout, 'none');
    assert.equal(d.issues.length, 1);
    assert.equal(d.issues[0].id, 'partition-table');
    assert.equal(d.issues[0].writes.length, 1);
    assert.equal(d.issues[0].writes[0].offset, 0);
    assert.equal(d.issues[0].writes[0].data.length, 512, 'only the first sector is written');
    const { dir, f } = await tmpImage(disk);
    await repair(f, d.issues[0], path.join(dir, 'undo.json'));
    const fixed = await fsp.readFile(f);
    assert.equal(fixed.subarray(GAP).equals(disk.subarray(GAP)), true, 'not one byte of the volume itself changed');
    assert.equal(fixed[446 + 4], type);
    assert.equal(fixed.readUInt32LE(446 + 8), GAP / 512);
    const quick = await quickVolumes(sourceOf(fixed));
    assert.equal(quick.length, 1, 'the volume is now reachable through the table');
    assert.equal(quick[0].start, GAP);
    assert.deepEqual(await filesOf(fixed), before);
    assert.equal((await diag(fixed)).healthy, true);
  });
}

test('a wrong partition entry is replaced, and an unrelated one is kept; old boot code is preserved', async () => {
  const vol = fixture('fat16');
  const sectors = vol.length / 512;
  const wrongOverlapping = { type: 0x0B, lba: GAP / 512 - 8, count: sectors };      // starts 8 sectors early: points at nothing
  const unrelated = { type: 0x83, lba: (GAP + vol.length) / 512 + 100, count: 50 };
  const disk = Buffer.concat([withMbr(vol, { entries: [wrongOverlapping, unrelated], bootcode: true }), Buffer.alloc(100 * 512 + 50 * 512)]);
  const d = await diag(disk);
  assert.equal(d.issues[0].id, 'partition-table');
  const out = Buffer.from(d.issues[0].writes[0].data);
  const types = [0, 1, 2, 3].map((i) => out[446 + 16 * i + 4]).filter(Boolean).sort((x, y) => x - y);
  assert.deepEqual(types, [0x06, 0x83], 'the wrong entry is gone, the unrelated one stays, the new one is added');
  assert.equal(out[0], 0x90, 'boot code is preserved');
  assert.equal(out[510], 0x55); assert.equal(out[511], 0xAA);
  const { dir, f } = await tmpImage(disk);
  await repair(f, d.issues[0], path.join(dir, 'u.json'));
  assert.equal((await quickVolumes(sourceOf(await fsp.readFile(f)))).some((v) => v.start === GAP), true);
});

test('never touched: a drive whose sector 0 is a boot sector, a GPT disk, an extended partition, a healthy drive', async () => {
  for (const n of ['fat32', 'ntfs']) assert.equal((await diag(fixture(n))).issues.length, 0, n);
  const vol = fixture('fat16');
  const gpt = withMbr(vol, { entries: [{ type: 0xEE, lba: 1, count: 0xFFFFFFFF }] });
  const g = await diag(gpt);
  assert.equal(g.layout, 'gpt');
  assert.equal(g.issues.length, 0);
  assert.match(g.notes.join(' '), /GPT/);
  const ext = withMbr(vol, { entries: [{ type: 0x05, lba: 2, count: 100 }] });
  const e = await diag(ext);
  assert.equal(e.issues.length, 0);
  assert.match(e.notes.join(' '), /extended partition/);
});

test('a blank drive has nothing to restore and says so', async () => {
  const d = await diag(Buffer.alloc(4 * 1024 * 1024));
  assert.equal(d.volumes.length, 0);
  assert.equal(d.issues.length, 0);
  assert.match(d.notes.join(' '), /No volume was found/);
});

test('diagnosing never writes anything', async () => {
  const bad = Buffer.from(fixture('fat32')); bad.fill(0, 0, 512);
  const copy = Buffer.from(bad);
  await diag(bad);
  assert.equal(bad.equals(copy), true);
});

// -- the writer ------------------------------------------------------------------------------------------------

test('writer: refuses unsafe plans before touching anything', () => {
  const ok = { offset: 512, data: Buffer.alloc(512, 1) };
  assert.doesNotThrow(() => validatePlan([ok], { size: 4096 }));
  const bad = (w, re, o) => assert.throws(() => validatePlan(w, o || { size: 4096 }), (e) => e instanceof FixWriteError && re.test(e.message));
  bad([], /nothing to write/);
  bad([{ offset: 100, data: Buffer.alloc(512) }], /sector boundary/);
  bad([{ offset: 0, data: Buffer.alloc(100) }], /whole number of sectors/);
  bad([{ offset: 4096, data: Buffer.alloc(512) }], /past the end/);
  bad([ok, { offset: 512, data: Buffer.alloc(512) }], /overlap/);
  bad([{ offset: 0, data: Buffer.alloc(128 * 1024) }], /more than expected/, { size: 1e9 });
  bad(Array.from({ length: 40 }, (_, i) => ({ offset: i * 512, data: Buffer.alloc(512) })), /longer than expected/, { size: 1e9 });
  bad([{ offset: -512, data: Buffer.alloc(512) }], /sector boundary/);
});

test('writer: needs somewhere to keep the undo file, and writes nothing without it', async () => {
  const { f } = await tmpImage(Buffer.alloc(4096));
  const fh = await fsp.open(f, 'r+');
  await assert.rejects(applyWrites(fh, [{ offset: 0, data: Buffer.alloc(512, 7) }], { size: 4096 }), /undo file/);
  await fh.close();
  assert.equal((await fsp.readFile(f)).every((b) => b === 0), true);
});

test('writer: a write the drive does not keep is detected and everything is put back', async () => {
  const { dir, f } = await tmpImage(Buffer.alloc(8192, 0xAA));
  const real = await fsp.open(f, 'r+');
  let writes = 0;
  const lying = { read: (...a) => real.read(...a), sync: () => real.sync(),
    write: async (buf, off, len, pos) => { writes++; if (writes === 2) return { bytesWritten: len }; return real.write(buf, off, len, pos); } };   // the second write is silently dropped
  await assert.rejects(applyWrites(lying, [{ offset: 0, data: Buffer.alloc(512, 1) }, { offset: 1024, data: Buffer.alloc(512, 2) }], { undoPath: path.join(dir, 'u.json'), size: 8192 }), (e) => e.code === 'VERIFY' && /did not keep/.test(e.message));
  await real.close();
  assert.equal((await fsp.readFile(f)).every((b) => b === 0xAA), true, 'the first write was rolled back');
});

test('writer: a refused write explains how to get permission, and nothing changes', async () => {
  const { dir, f } = await tmpImage(Buffer.alloc(4096, 0xAA));
  const real = await fsp.open(f, 'r+');
  const denied = { read: (...a) => real.read(...a), sync: () => real.sync(), write: async () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); } };
  await assert.rejects(applyWrites(denied, [{ offset: 0, data: Buffer.alloc(512, 1) }], { undoPath: path.join(dir, 'u.json'), size: 4096 }), /Run as administrator/);
  await real.close();
  assert.equal((await fsp.readFile(f)).every((b) => b === 0xAA), true);
});

test('undo: refused if the drive was written to after the repair, unless forced', async () => {
  const { dir, f } = await tmpImage(Buffer.alloc(4096, 0xAA));
  const undo = path.join(dir, 'u.json');
  const fh = await fsp.open(f, 'r+');
  await applyWrites(fh, [{ offset: 512, data: Buffer.alloc(512, 5), why: 'test' }], { undoPath: undo, size: 4096 });
  await fh.write(Buffer.alloc(512, 9), 0, 512, 512);                  // someone saved a file there afterwards
  await assert.rejects(undoWrites(fh, undo), (e) => e.code === 'CHANGED');
  await undoWrites(fh, undo, { force: true });
  await fh.close();
  assert.equal((await fsp.readFile(f)).every((b) => b === 0xAA), true);
  await assert.rejects(undoWrites(await fsp.open(f, 'r+'), path.join(dir, 'missing.json')), /could not be read/);
  await fsp.writeFile(path.join(dir, 'x.json'), '{"format":"other"}');
  await assert.rejects(undoWrites(await fsp.open(f, 'r+'), path.join(dir, 'x.json')), /not a YoRecover undo file/);
});
