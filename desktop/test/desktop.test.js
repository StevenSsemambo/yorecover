'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');

const { normalizeLinux, normalizeWindows, normalizePhones, isOnSourceDrive } = require('../drives.cjs');
const { AlignedReader, SliceReader } = require('../rawdisk.cjs');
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

// -- one drive letter at a time, and phones -----------------------------------------------------------------

test('windows: each partition is listed with its letter, label, file system, start and size', () => {
  const GB = 1024 ** 3;
  const [disk] = normalizeWindows({
    DeviceID: '\\\\.\\PHYSICALDRIVE0', Model: 'Samsung SSD 970', Size: String(466 * GB), BytesPerSector: 512, MediaType: 'Fixed hard disk media', InterfaceType: 'SCSI', Letters: ['C:', 'D:'],
    Partitions: [
      { Index: 0, Start: '1048576', Size: String(100 * 1024 * 1024), Letter: null, Label: null, FS: null, Free: '' },
      { Index: 1, Start: '420000000', Size: String(300 * GB), Letter: 'C:', Label: 'Windows', FS: 'NTFS', Free: String(80 * GB) },
      { Index: 2, Start: String(300 * GB + 420000000), Size: String(150 * GB), Letter: 'd:', Label: 'Data', FS: 'NTFS', Free: '5' },
      { Index: 3, Start: String(999 * GB), Size: '1000', Letter: 'Z:', Label: 'outside the disk', FS: 'NTFS' },
    ],
  });
  assert.equal(disk.partitions.length, 3, 'a partition that runs off the end of the disk is dropped');
  const c = disk.partitions.find((p) => p.letter === 'C:');
  assert.deepEqual([c.label, c.fs, c.start, c.size, c.system, c.free], ['Windows', 'NTFS', 420000000, 300 * GB, true, 80 * GB]);
  assert.equal(disk.partitions.find((p) => p.letter === 'D:').system, false, 'letters are upper-cased');
  assert.equal(disk.partitions[0].letter, '', 'a hidden partition has no letter');
  assert.equal(new Set(disk.partitions.map((p) => p.id)).size, 3, 'ids are unique');
  assert.ok(disk.partitions.every((p) => p.devicePath === null));
});

test('windows: a flash disk that asks to be formatted still has a letter, with no file system name', () => {
  const [usb] = normalizeWindows({
    DeviceID: '\\\\.\\PHYSICALDRIVE2', Model: 'Kingston DataTraveler', Size: '15518924800', BytesPerSector: 512, InterfaceType: 'USB', Letters: 'E:',
    Partitions: { Index: 0, Start: '1048576', Size: '15517876224', Letter: 'E:', Label: '', FS: '', Free: '' },
  });
  assert.equal(usb.partitions.length, 1, 'a single partition given as a bare object works');
  assert.deepEqual([usb.partitions[0].letter, usb.partitions[0].fs, usb.partitions[0].free], ['E:', '', null]);
});

test('linux: partitions are their own devices, with label, file system and mount point', () => {
  const [d] = normalizeLinux({ blockdevices: [{
    path: '/dev/sdb', size: '16000000000', type: 'disk', rm: true, tran: 'usb', vendor: 'SanDisk ', model: 'Ultra', 'log-sec': 512,
    children: [
      { path: '/dev/sdb1', size: '15900000000', type: 'part', label: 'PHOTOS', fstype: 'exfat', mountpoints: ['/media/me/PHOTOS'] },
      { path: '/dev/sdb2', size: '0', type: 'part' },
    ],
  }] });
  assert.equal(d.partitions.length, 1);
  assert.deepEqual([d.partitions[0].devicePath, d.partitions[0].label, d.partitions[0].fs, d.partitions[0].letter], ['/dev/sdb1', 'PHOTOS', 'exfat', '/media/me/PHOTOS']);
});

test('a slice reader sees only its own partition, and cannot read into the next one', async () => {
  const data = pattern(512 * 100);
  const { f } = await makeFile(data);
  const fh = await fsp.open(f, 'r');
  const base = new AlignedReader(fh, data.length, 512);
  const part = new SliceReader(base, 512 * 10, 512 * 20);
  assert.equal(part.size, 512 * 20);
  assert.deepEqual([...await part.read(0, 600)], [...data.subarray(512 * 10, 512 * 10 + 600)], 'offset 0 is the start of the partition');
  assert.deepEqual([...await part.read(700, 100)], [...data.subarray(512 * 10 + 700, 512 * 10 + 800)], 'unaligned reads work');
  const tail = await part.read(512 * 20 - 10, 500);
  assert.equal(tail.length, 10, 'a read is cut off at the end of the partition');
  assert.deepEqual([...tail], [...data.subarray(512 * 30 - 10, 512 * 30)]);
  assert.equal((await part.read(512 * 20, 10)).length, 0, 'nothing past the end');
  assert.throws(() => new SliceReader(base, 512 * 90, 512 * 20), RangeError, 'a partition past the end of the disk is refused');
  assert.throws(() => new SliceReader(base, -512, 512), RangeError);
  await fh.close();
});

test('a slice reader reports bad sectors as offsets inside the partition', async () => {
  const data = pattern(512 * 100);
  const { f } = await makeFile(data);
  const fh = await fsp.open(f, 'r');
  const flaky = { read: async (b, o, l, pos) => { if (pos <= 512 * 15 && pos + l > 512 * 15) { const e = new Error('io'); e.code = 'EIO'; throw e; } return fh.read(b, o, l, pos); } };
  const part = new SliceReader(new AlignedReader(flaky, data.length, 512), 512 * 10, 512 * 20);
  await part.read(0, 512 * 20);
  assert.equal(part.badSectors, 1);
  assert.deepEqual(part.badRanges, [[512 * 5, 512]], 'sector 15 of the disk is sector 5 of the partition');
  await fh.close();
});

test('phones: only USB media devices are listed, never drives or memory cards', () => {
  const list = normalizePhones([
    { FriendlyName: 'SM-A125F', InstanceId: 'USB\\VID_04E8&PID_6860\\R58N1234' },
    { FriendlyName: 'SM-A125F', InstanceId: 'USB\\VID_04E8&PID_6860&MI_00\\7&1' },
    { FriendlyName: 'E:\\', InstanceId: 'SWD\\WPDBUSENUM\\_??_USBSTOR#DISK' },
    { FriendlyName: 'Kingston', InstanceId: 'USBSTOR\\DISK&VEN_KINGSTON' },
    { FriendlyName: 'F:\\', InstanceId: 'USB\\VID_1&PID_2\\3' },
    { FriendlyName: '', InstanceId: 'USB\\VID_9' },
  ]);
  assert.deepEqual(list, [{ name: 'SM-A125F' }]);
  assert.deepEqual(normalizePhones([]), []);
  assert.deepEqual(normalizePhones(null), []);
  assert.equal(normalizePhones({ FriendlyName: 'Pixel 7', InstanceId: 'USB\\VID_18D1' }).length, 1, 'a single device given as a bare object works');
});

test('scanning one drive letter: a real NTFS image placed inside a bigger disk is found and recovered through the slice reader', async () => {
  const E = await import('../../public/js/engine/index.js');
  const { gunzipSync } = require('node:zlib');
  const { createHash } = require('node:crypto');
  const dir = path.join(__dirname, '..', '..', 'testdata');
  const ntfs = new Uint8Array(gunzipSync(fs.readFileSync(path.join(dir, 'ntfs.img.gz'))));
  const exp = JSON.parse(fs.readFileSync(path.join(dir, 'ntfs-expected.json'), 'utf8'));
  // A disk: 1 MB of other data (a different drive letter that must stay invisible), then our drive, then more other data.
  const lead = 1024 * 1024, tail = 512 * 64;
  const disk = Buffer.alloc(lead + ntfs.length + tail, 0xE7);
  Buffer.from(ntfs).copy(disk, lead);
  const f = path.join(await tmp(), 'disk.bin');
  await fsp.writeFile(f, disk);
  const fh = await fsp.open(f, 'r');
  try {
    const slice = new SliceReader(new AlignedReader(fh, disk.length, 512), lead, ntfs.length);
    const src = { size: slice.size, read: (off, len) => slice.read(off, len) };
    const vols = await E.findVolumes(src);
    assert.equal(vols.length, 1, 'exactly this drive letter is found');
    assert.equal(vols[0].start, 0, 'its start is 0 inside the slice, not at the partition offset');
    await vols[0].loadFat();
    const ents = [];
    for await (const e of vols[0].walk({ includeDeleted: true })) if (!e.isDir) ents.push(e);
    const bin = ents.filter((e) => e.recycle);
    assert.ok(bin.length >= 2, 'Recycle Bin items are marked, so the Recycle Bin tab can show them');
    assert.ok(bin.every((e) => e.path.startsWith('Recycle Bin/')), 'with original folders');
    const live = Object.entries(exp.live)[0];
    const e = ents.find((x) => !x.deleted && x.path === live[0]);
    assert.ok(e, 'a live file is found');
    const parts = [];
    for await (const c of E.fileChunks(vols[0], e, {})) parts.push(c);
    assert.equal(createHash('sha256').update(E.concat(parts)).digest('hex'), live[1].sha256, 'and its bytes are exactly right');
    assert.equal(slice.badSectors, 0);
  } finally { await fh.close(); }
});

test('windows: a script failure comes back as a short readable error, not the whole command line', () => {
  assert.throws(
    () => normalizeWindows([{ ScriptError: 'Access is denied.\r\n   at line:3 char:5' }]),
    (e) => e.code === 'LISTING' && /^Windows could not list the drives: Access is denied\. at line:3 char:5$/.test(e.message),
  );
});

test('windows: if only the drive letters failed, the disks are still listed, with the reason', () => {
  const [d] = normalizeWindows([{ DeviceID: '\\\\.\\PHYSICALDRIVE1', Model: 'USB Flash', Size: '1000000000', BytesPerSector: 512, InterfaceType: 'USB', Letters: [], Partitions: [], PartError: 'Invalid class   "Win32_LogicalDiskToPartition"' }]);
  assert.equal(d.name, 'USB Flash');
  assert.deepEqual(d.partitions, []);
  assert.equal(d.partitionsError, 'Invalid class "Win32_LogicalDiskToPartition"');
  const [ok] = normalizeWindows([{ DeviceID: '\\\\.\\PHYSICALDRIVE1', Size: '1000000000', Letters: [], Partitions: [], PartError: '' }]);
  assert.equal('partitionsError' in ok, false, 'no error field when nothing went wrong');
});

test('the PowerShell text is self-consistent and uses no double quotes (they break Windows command lines)', () => {
  const { WINDOWS_SCRIPT, PHONES_SCRIPT } = require('../drives.cjs');
  for (const src of [WINDOWS_SCRIPT, PHONES_SCRIPT]) {
    assert.equal(src.includes('"'), false);
    for (const [a, b] of [['{', '}'], ['(', ')'], ['[', ']']]) assert.equal(src.split(a).length, src.split(b).length, a + b);
    assert.equal((src.match(/'/g) || []).length % 2, 0, 'single quotes pair up');
  }
  assert.equal(WINDOWS_SCRIPT.includes('Select-Object -First'), false, 'the piped -First that was the suspect is gone');
});

test('windows listing: every WMI query has its own time limit, so one stuck drive cannot hang the whole list', () => {
  const { WINDOWS_SCRIPT } = require('../drives.cjs');
  const queries = WINDOWS_SCRIPT.match(/Get-CimInstance [^|]*?-OperationTimeoutSec \d+/g) || [];
  assert.equal(queries.length, 5 - 1);                       // the fifth query (Get-Disk) is the fallback and has no CIM call
  assert.equal((WINDOWS_SCRIPT.match(/Get-CimInstance/g) || []).length, queries.length, 'every CIM query has a time limit');
});

test('windows listing: if the volume labels could not be read, partitions are marked unknown, not damaged', () => {
  const base = { DeviceID: '\\\\.\\PHYSICALDRIVE1', Size: '8000000000', Letters: ['E:'], Partitions: [{ Index: 0, Start: '1048576', Size: '7000000000', Letter: 'E:', Label: null, FS: null, Free: '' }] };
  const [slow] = normalizeWindows([{ ...base, LabelError: 'Operation timed out' }]);
  assert.equal(slow.partitions[0].fsUnknown, true);
  const [fine] = normalizeWindows([{ ...base, LabelError: '' }]);
  assert.equal('fsUnknown' in fine.partitions[0], false);
});

// -- packaging -----------------------------------------------------------------------------------------

// The installed app crashed on launch with "Cannot find module './rescue.cjs'" because main.cjs required a file
// that package.json's build.files did not list. Unpackaged runs (tests, e2e) cannot see that, so check it here.
test('packaging: every file the app requires is included in the installer', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const patterns = pkg.build.files.filter((f) => !f.startsWith('!'));
  const toRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/\*/g, '.*').replace(/\*/g, '[^/]*') + '$');
  const included = (rel) => patterns.some((g) => toRe(g).test(rel));

  const entry = pkg.main;
  const seen = new Set();
  const queue = [entry, 'preload.cjs']; // preload is loaded by name from main.cjs, not required
  while (queue.length) {
    const rel = queue.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    assert.ok(included(rel), `${rel} is required by the app but is not in build.files, so the installed app would crash`);
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      queue.push(path.normalize(path.join(path.dirname(rel), m[1])));
    }
  }
  assert.ok(seen.has('rescue.cjs'), 'the walk should have reached rescue.cjs');
});

// -- a damaged flash disk must not stop the drive list ------------------------------------------------------

test('windows listing: the file-system queries are separate runs, so a hang there still leaves the disk listed', () => {
  const { mergeWindows } = require('../drives.cjs');
  const disks = { data: [{ DeviceID: '\\\\.\\PHYSICALDRIVE2', Index: 2, Model: 'USB Flash', Size: '16000000000', BytesPerSector: 512, InterfaceType: 'USB', PNPDeviceID: 'USBSTOR\\X' }] };
  const parts = { data: [{ DeviceID: 'Disk #2, Partition #0', DiskIndex: 2, Index: 0, Start: '1048576', Size: '15000000000' }] };
  // the drive letter, label and free space queries all timed out (what a corrupted volume does)
  const [d] = normalizeWindows(mergeWindows({ disks, parts, links: { error: 'it took too long' }, logs: { error: 'it took too long' } }));
  assert.equal(d.name, 'USB Flash');
  assert.equal(d.removable, true);
  assert.equal(d.partitions.length, 1);
  assert.equal(d.partitions[0].fsUnknown, true, 'the volume is shown as unreadable-to-Windows, not hidden');
  assert.match(d.partitionsError, /too long/);
  // everything answered: letters, labels and free space are joined up
  const [g] = normalizeWindows(mergeWindows({
    disks, parts,
    links: { data: [{ Part: 'Disk #2, Partition #0', Letter: 'E:' }] },
    logs: { data: [{ DeviceID: 'E:', Label: 'WORK', FS: 'FAT32', Free: '5000' }] },
  }));
  assert.deepEqual([g.partitions[0].letter, g.partitions[0].label, g.partitions[0].fs, g.partitions[0].free], ['E:', 'WORK', 'FAT32', 5000]);
  assert.deepEqual(g.mountpoints, ['E:']);
});

test('windows listing: if the main disk query fails, the storage stack list is used; if both fail the error is readable', () => {
  const { mergeWindows } = require('../drives.cjs');
  const alt = { data: [{ DeviceID: '\\\\.\\PHYSICALDRIVE3', Index: 3, Model: 'Generic Flash', Size: '8000000000', BytesPerSector: 512, InterfaceType: 'USB', PNPDeviceID: '' }] };
  const [d] = normalizeWindows(mergeWindows({ disks: { error: 'powershell.exe did not finish (it took too long)' }, disksAlt: alt }));
  assert.equal(d.name, 'Generic Flash');
  assert.equal(d.usb, true);
  assert.throws(() => mergeWindows({ disks: { error: 'it took too long' }, disksAlt: { error: 'x' } }), (e) => e.code === 'LISTING' && /^Windows could not list the drives: it took too long$/.test(e.message));
  assert.throws(() => mergeWindows({ disks: { data: [{ ScriptError: 'Access is denied.' }] }, disksAlt: { data: [] } }), /Access is denied/);
});
