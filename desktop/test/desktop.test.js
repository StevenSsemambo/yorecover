'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');

const { normalizeLinux, normalizeWindows, isOnSourceDrive } = require('../drives.cjs');
const { AlignedReader, copyDisk, formatMap } = require('../rawdisk.cjs');
const { safeName, openUnique, OutFile } = require('../writer.cjs');

const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'fr-'));

// -- drive lists ---------------------------------------------------------------------------------------

test('linux: USB stick first, system disk flagged, loop and empty devices skipped', () => {
  const json = { blockdevices: [
    { name: 'sda', path: '/dev/sda', size: 512110190592, model: 'Samsung SSD', vendor: 'ATA     ', tran: 'sata', rm: false, hotplug: false, type: 'disk', 'log-sec': 512,
      mountpoints: [null], children: [{ name: 'sda2', type: 'part', mountpoints: ['/'] }, { name: 'sda1', type: 'part', mountpoints: ['/boot/efi'] }] },
    { name: 'sdb', path: '/dev/sdb', size: 15931539456, model: 'Cruzer Blade', vendor: 'SanDisk ', tran: 'usb', rm: '1', hotplug: '1', type: 'disk', 'log-sec': 512,
      mountpoints: [null] },
    { name: 'sdc', path: '/dev/sdc', size: 0, model: null, vendor: null, tran: 'usb', rm: true, type: 'disk', mountpoints: [null] },
    { name: 'loop0', path: '/dev/loop0', size: 1000, type: 'loop', mountpoints: [null] },
    { name: 'zram0', path: '/dev/zram0', size: 0, type: 'disk', mountpoints: [null] },
  ] };
  const list = normalizeLinux(json);
  assert.deepEqual(list.map((d) => d.path), ['/dev/sdb', '/dev/sda']);
  assert.equal(list[0].name, 'SanDisk Cruzer Blade');
  assert.equal(list[0].usb, true);
  assert.equal(list[0].removable, true);
  assert.equal(list[1].system, true);
  assert.deepEqual(list[1].mountpoints.sort(), ['/', '/boot/efi']);
  assert.equal(normalizeLinux(json, { allowLoop: true }).length, 3);
});

test('linux: older lsblk with a single "mountpoint" string works', () => {
  const list = normalizeLinux({ blockdevices: [{ path: '/dev/sdb', size: 1e9, type: 'disk', rm: '1', mountpoint: null, children: [{ type: 'part', mountpoint: '/media/x' }] }] });
  assert.deepEqual(list[0].mountpoints, ['/media/x']);
});

test('windows: one drive as a bare object, drive letters, system drive', () => {
  const one = normalizeWindows({ DeviceID: '\\\\.\\PHYSICALDRIVE1', Model: 'SanDisk Ultra USB Device', Size: '15518924800', BytesPerSector: 512, MediaType: 'Removable Media', InterfaceType: 'USB', PNPDeviceID: 'USBSTOR\\DISK&VEN_SANDISK', Letters: 'E:' });
  assert.equal(one.length, 1);
  assert.equal(one[0].path, '\\\\.\\PhysicalDrive1');
  assert.equal(one[0].size, 15518924800);
  assert.equal(one[0].removable, true);
  assert.deepEqual(one[0].mountpoints, ['E:']);

  const two = normalizeWindows([
    { DeviceID: '\\\\.\\PHYSICALDRIVE0', Model: 'NVMe', Size: '512110190592', BytesPerSector: 512, MediaType: 'Fixed hard disk media', InterfaceType: 'SCSI', Letters: ['C:'] },
    { DeviceID: '\\\\.\\PHYSICALDRIVE2', Model: 'Card', Size: '0', Letters: [] },
    { DeviceID: 'weird', Model: 'x', Size: '10' },
    ...one.map(() => ({ DeviceID: '\\\\.\\PHYSICALDRIVE1', Model: 'USB', Size: '1000000', InterfaceType: 'USB', Letters: [] })),
  ], { systemDrive: 'C:' });
  assert.deepEqual(two.map((d) => d.path), ['\\\\.\\PhysicalDrive1', '\\\\.\\PhysicalDrive0']);
  assert.equal(two[1].system, true);
  assert.equal(two[0].name, 'USB');
  assert.deepEqual(normalizeWindows([]), []);
});

test('saving onto the drive being recovered is detected', () => {
  const usb = { mountpoints: ['E:'], system: false };
  assert.equal(isOnSourceDrive('E:\\Recovered', usb, 'win32'), true);
  assert.equal(isOnSourceDrive('e:\\', usb, 'win32'), true);
  assert.equal(isOnSourceDrive('D:\\Recovered', usb, 'win32'), false);
  const lin = { mountpoints: ['/media/stevo/USB'], system: false };
  assert.equal(isOnSourceDrive('/media/stevo/USB/out', lin, 'linux'), true);
  assert.equal(isOnSourceDrive('/media/stevo/USB2/out', lin, 'linux'), false);
  assert.equal(isOnSourceDrive('/home/stevo', { mountpoints: ['/'], system: true }, 'linux'), false);
});

// -- aligned reading -------------------------------------------------------------------------------------

async function makeFile(bytes) {
  const dir = await tmp();
  const f = path.join(dir, 'disk.img');
  await fsp.writeFile(f, bytes);
  return { dir, f };
}
const pattern = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 8)) & 255);

test('reads that are not on sector boundaries return the right bytes', async () => {
  const data = pattern(512 * 40 + 100);          // trailing partial sector is ignored
  const { f } = await makeFile(data);
  const fh = await fsp.open(f, 'r');
  const seen = [];
  const strict = { read: async (b, o, l, pos) => { seen.push([pos, l]); return fh.read(b, o, l, pos); } };
  const r = new AlignedReader(strict, data.length, 512);
  assert.equal(r.size, 512 * 40);
  const got = await r.read(700, 1000);
  assert.deepEqual([...got], [...data.subarray(700, 1700)]);
  for (const [pos, l] of seen) { assert.equal(pos % 512, 0); assert.equal(l % 512, 0); }
  const end = await r.read(512 * 40 - 10, 100);
  assert.equal(end.length, 10);
  assert.equal((await r.read(512 * 40, 10)).length, 0);
  await fh.close();
});

test('unreadable sectors become zeros, are counted, and reading goes on', async () => {
  const data = pattern(512 * 64).map((v) => v | 1);
  const { f } = await makeFile(data);
  const fh = await fsp.open(f, 'r');
  const flaky = { read: async (b, o, l, pos) => {
    if (pos <= 512 * 10 && 512 * 10 < pos + l) throw Object.assign(new Error('I/O error'), { code: 'EIO' });
    return fh.read(b, o, l, pos);
  } };
  const r = new AlignedReader(flaky, data.length, 512);
  const got = await r.read(0, 512 * 20);
  assert.deepEqual([...got.subarray(0, 512 * 10)], [...data.subarray(0, 512 * 10)]);
  assert.ok(got.subarray(512 * 10, 512 * 11).every((v) => v === 0));
  assert.deepEqual([...got.subarray(512 * 11)], [...data.subarray(512 * 11, 512 * 20)]);
  assert.equal(r.badSectors, 1);
  await fh.close();
});

test('a removed drive stops the read with a clear error instead of returning zeros', async () => {
  const gone = { read: async () => { throw Object.assign(new Error('x'), { code: 'ENODEV' }); } };
  const r = new AlignedReader(gone, 512 * 10, 512);
  await assert.rejects(r.read(0, 512), (e) => e.code === 'GONE');
  const denied = { read: async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } };
  await assert.rejects(new AlignedReader(denied, 512 * 10, 512).read(0, 512), (e) => e.code === 'PERMISSION');
});

test('copyDisk makes an exact copy and can be cancelled', async () => {
  const data = pattern(512 * 2500 + 37);
  const { dir, f } = await makeFile(data);
  const fh = await fsp.open(f, 'r');
  const reader = new AlignedReader(fh, data.length, 512);
  const outPath = path.join(dir, 'copy.img');
  const out = await fsp.open(outPath, 'w');
  const progress = [];
  const res = await copyDisk(reader, out, { chunk: 64 * 1024, onProgress: (p) => progress.push(p.done) });
  await out.close();
  assert.equal(res.bytes, 512 * 2500);
  assert.deepEqual([...await fsp.readFile(outPath)], [...data.subarray(0, 512 * 2500)]);
  assert.equal(progress.at(-1), 512 * 2500);

  const ctrl = new AbortController();
  const out2 = await fsp.open(path.join(dir, 'c2.img'), 'w');
  await assert.rejects(copyDisk(new AlignedReader(fh, data.length, 512), out2, { signal: ctrl.signal, chunk: 4096, onProgress: () => ctrl.abort() }), { name: 'AbortError' });
  await out2.close();
  await fh.close();
});

// -- writing files -----------------------------------------------------------------------------------------

test('unsafe names are cleaned and nothing can leave the folder', async () => {
  assert.equal(safeName('..'), '_');
  assert.equal(safeName('a/b\\c:d'), 'a_b_c_d');
  assert.equal(safeName('CON.txt'), '_CON.txt');
  assert.equal(safeName('name. '), 'name');
  const root = await tmp();
  const { fh, full, savedAs } = await openUnique(root, ['..', '..', 'evil', '..\\..\\x.txt']);
  await fh.close();
  assert.ok(full.startsWith(root + path.sep));
  assert.equal(savedAs, '_/_/evil/.._.._x.txt');
  await assert.rejects(openUnique(root, []));
});

test('existing files and repeated names are never overwritten', async () => {
  const root = await tmp();
  await fsp.writeFile(path.join(root, 'photo.jpg'), 'mine');
  const used = new Set();
  const a = await openUnique(root, ['photo.jpg'], used);
  const b = await openUnique(root, ['photo (2).JPG'], used);   // same name apart from case, already used
  const c = await openUnique(root, ['sub', 'x.txt'], used);
  await Promise.all([a.fh.close(), b.fh.close(), c.fh.close()]);
  assert.equal(a.savedAs, 'photo (2).jpg');
  assert.equal(b.savedAs, 'photo (2) (2).JPG');
  assert.equal(await fsp.readFile(path.join(root, 'photo.jpg'), 'utf8'), 'mine');
  assert.equal(c.savedAs, 'sub/x.txt');
});

test('OutFile writes chunks, sets the date, and abort removes the partial file', async () => {
  const root = await tmp();
  const a = await openUnique(root, ['a.bin']);
  const o = new OutFile(a.fh, a.full);
  const big = new Uint8Array(100).fill(7);
  await o.write(big.subarray(10, 20));
  await o.write(new Uint8Array([1, 2, 3]));
  await o.close(Date.UTC(2020, 0, 2));
  assert.deepEqual([...await fsp.readFile(a.full)], [...new Uint8Array(10).fill(7), 1, 2, 3]);
  assert.equal((await fsp.stat(a.full)).mtimeMs, Date.UTC(2020, 0, 2));

  const b = await openUnique(root, ['b.bin']);
  const o2 = new OutFile(b.fh, b.full);
  await o2.write(new Uint8Array(5));
  await o2.abort();
  await assert.rejects(fsp.stat(b.full));
});

test('bad sectors are recorded as ranges and written as a map that YoRecover reads back', async () => {
  const data = pattern(512 * 64).map((v) => v | 1);
  const { f } = await makeFile(data);
  const fh = await fsp.open(f, 'r');
  const bad = new Set([10, 11, 40]);                                   // sectors that cannot be read
  const flaky = { read: async (b, o, l, pos) => {
    for (let s = pos / 512; s < (pos + l) / 512; s++) if (bad.has(s)) throw Object.assign(new Error('I/O error'), { code: 'EIO' });
    return fh.read(b, o, l, pos);
  } };
  const r = new AlignedReader(flaky, data.length, 512);
  const out = await fsp.open(path.join(await tmp(), 'c.img'), 'w');
  const res = await copyDisk(r, out, { chunk: 16 * 512 });
  await out.close();
  assert.deepEqual(res.badRanges, [[10 * 512, 2 * 512], [40 * 512, 512]]);
  const text = formatMap(r.size, res.badRanges);
  const E = await import(require('node:url').pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'engine', 'mapfile.js')).href);
  const map = E.parseMapfile(text, r.size);
  assert.equal(map.unreadable, 3 * 512);
  assert.equal(E.mapOverlap(map, [[0, 512 * 10]]), 0);
  assert.equal(E.mapOverlap(map, [[10 * 512 - 100, 300]]), 200);
  await fh.close();
});

test('formatMap with no bad sectors is one good block', () => {
  assert.match(formatMap(4096, []), /0x00000000  0x00001000  \+\n$/);
});
