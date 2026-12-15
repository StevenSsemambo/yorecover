'use strict';
// The whole "fix without erasing" flow on an ordinary file standing in for the drive: diagnose, repair, check, undo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { diagnoseDrive, applyFix, undoFix, undoIdOk, FixRefused } = require('../fixdrive.cjs');

const WWW = path.join(__dirname, '..', '..', 'public');
const fixture = (n) => zlib.gunzipSync(fs.readFileSync(path.join(__dirname, '..', '..', 'testdata', `${n}.img.gz`)));

async function drive(buf) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-fd-'));
  const f = path.join(dir, 'disk.img');
  await fsp.writeFile(f, buf);
  return { f, undoDir: path.join(dir, 'undo'), target: { path: f, size: buf.length, sector: 512 } };
}

test('a damaged boot sector: diagnose shows a plain description (no bytes), repair fixes it, undo puts it back', async () => {
  const good = fixture('ntfs');
  const bad = Buffer.from(good); bad.fill(0, 0, 512);
  const { f, undoDir, target } = await drive(bad);
  const d = await diagnoseDrive(target, { www: WWW });
  assert.equal(d.healthy, false);
  assert.equal(d.issues.length, 1);
  assert.deepEqual(Object.keys(d.issues[0]).sort(), ['detail', 'id', 'sectors', 'title'], 'the window gets no bytes to write');
  assert.equal(d.issues[0].id, 'boot-sector');
  assert.ok(d.lines.length >= 1);
  const r = await applyFix(target, 'boot-sector', { www: WWW, undoDir });
  assert.equal(r.fixed, true);
  assert.equal(r.after.healthy, true);
  assert.equal(undoIdOk(r.undoId), true);
  assert.equal((await fsp.readFile(f)).subarray(0, 512).equals(good.subarray(0, 512)), true);
  await undoFix(target, r.undoId, { undoDir });
  assert.equal((await fsp.readFile(f)).equals(bad), true);
});

test('repair refuses a problem that is not on the drive, and changes nothing', async () => {
  const good = fixture('fat32');
  const { f, undoDir, target } = await drive(good);
  await assert.rejects(applyFix(target, 'boot-sector', { www: WWW, undoDir }), (e) => e instanceof FixRefused && /no longer found/.test(e.message));
  await assert.rejects(applyFix(target, 'made-up', { www: WWW, undoDir }), FixRefused);
  assert.equal((await fsp.readFile(f)).equals(good), true);
  assert.equal(fs.existsSync(undoDir) ? fs.readdirSync(undoDir).length : 0, 0, 'no undo file for a repair that did not happen');
});

test('a lost partition table is rebuilt through the same path', async () => {
  const vol = fixture('fat32');
  const GAP = 1024 * 1024;
  const disk = Buffer.alloc(GAP + vol.length); vol.copy(disk, GAP);
  const { f, undoDir, target } = await drive(disk);
  const d = await diagnoseDrive(target, { www: WWW });
  assert.equal(d.issues[0].id, 'partition-table');
  const r = await applyFix(target, 'partition-table', { www: WWW, undoDir });
  assert.equal(r.fixed, true);
  assert.equal(r.after.healthy, true);
  assert.equal((await fsp.readFile(f)).subarray(GAP).equals(vol), true, 'the files were not touched');
  await undoFix(target, r.undoId, { undoDir });
  assert.equal((await fsp.readFile(f)).equals(disk), true);
});

test('undo: only YoRecover-named files, and only for the drive they were made for', async () => {
  const bad = Buffer.from(fixture('fat32')); bad.fill(0, 0, 512);
  const { undoDir, target } = await drive(bad);
  const r = await applyFix(target, 'boot-sector', { www: WWW, undoDir });
  for (const id of ['../x.json', 'undo.json', '/etc/passwd', 'yorecover-undo-../../x.json', null]) {
    await assert.rejects(undoFix(target, id, { undoDir }), FixRefused, String(id));
  }
  await assert.rejects(undoFix({ ...target, path: '/dev/sdz' }, r.undoId, { undoDir }), /different drive/);
  await assert.rejects(undoFix(target, 'yorecover-undo-1-none.json', { undoDir }), /could not be found/);
});

test('a refused write opening explains how to get permission', async () => {
  const bad = Buffer.from(fixture('fat32')); bad.fill(0, 0, 512);
  const { f, undoDir, target } = await drive(bad);
  const open = async (p, flags) => { if (flags === 'r+') throw Object.assign(new Error('nope'), { code: 'EACCES' }); return fsp.open(p, flags); };
  await assert.rejects(applyFix(target, 'boot-sector', { www: WWW, undoDir, open }), (e) => e.code === 'PERMISSION' && /administrator|sudo/.test(e.message));
  assert.equal((await fsp.readFile(f)).equals(bad), true);
});
