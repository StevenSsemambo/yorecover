'use strict';
// "Make this drive work again": who may be erased, the commands that are built, the health check, and the
// write-and-read test (including a drive that lies about its size). Nothing here touches a real drive.

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const R = require('../repair.cjs');
const { AlignedReader } = require('../rawdisk.cjs');

const MIB = 1024 * 1024;
const flash = (o = {}) => ({ path: '\\\\.\\PhysicalDrive2', name: 'SanDisk Ultra USB Device', size: 15700000000, sector: 512, removable: true, usb: true, system: false, mountpoints: ['E:'], partitions: [{ id: 'x#0', letter: 'E:', system: false }], ...o });
const WIN = { platform: 'win32' };
const refusal = (known, fresh, opts, re) => assert.throws(() => R.checkTarget(known, fresh, opts), (e) => e instanceof R.RepairRefused && e.code === 'REFUSED' && re.test(e.message), String(re));

test('a USB flash disk the person chose may be repaired', () => {
  const d = flash();
  const t = R.checkTarget(d, flash(), WIN);
  assert.equal(t.path, d.path);
  assert.equal(t.platform, 'win32');
});

test('refused: the system disk, in every way it can be recognised', () => {
  refusal(flash({ system: true }), flash({ system: true }), WIN, /runs from/);
  const sysPart = { partitions: [{ id: 'a', letter: 'C:', system: true }] };
  refusal(flash(sysPart), flash(sysPart), WIN, /runs from/);
  refusal(flash({ path: '\\\\.\\PhysicalDrive0' }), flash({ path: '\\\\.\\PhysicalDrive0' }), WIN, /Disk 0/);
});

test('refused: drives that are not removable, too big, too small, or oddly named', () => {
  const internal = { removable: false, usb: false };
  refusal(flash(internal), flash(internal), WIN, /Only USB/);
  refusal(flash({ size: 2e12 }), flash({ size: 2e12 }), WIN, /over 1 TB/);
  refusal(flash({ size: 1000 }), flash({ size: 1000 }), WIN, /too small/);
  refusal(flash({ path: 'C:\\' }), flash({ path: 'C:\\' }), WIN, /expects/);
  refusal(flash({ path: '\\\\.\\PhysicalDrive2; calc' }), flash({ path: '\\\\.\\PhysicalDrive2; calc' }), WIN, /expects/);
});

test('refused: the drive that is there now is not the one the person was shown', () => {
  refusal(flash(), undefined, WIN, /no longer connected/);
  refusal(flash(), flash({ size: 31000000000 }), WIN, /changed/);
  refusal(flash(), flash({ name: 'Another USB Device' }), WIN, /changed/);
  refusal(flash(), flash({ path: '\\\\.\\PhysicalDrive3' }), WIN, /changed/);
});

test('refused while another job is running', () => {
  refusal(flash(), flash(), { ...WIN, busy: 'A disk copy is being made. Wait for it to finish first.' }, /disk copy/);
});

test('linux: only sd and memory card devices; never anything mounted from the system; loop devices only when allowed', () => {
  const L = { platform: 'linux' };
  const usb = (o = {}) => flash({ path: '/dev/sdb', mountpoints: ['/media/me/USB'], partitions: [{ id: '/dev/sdb1', devicePath: '/dev/sdb1', system: false }], ...o });
  assert.ok(R.checkTarget(usb(), usb(), L));
  assert.ok(R.checkTarget(usb({ path: '/dev/mmcblk0' }), usb({ path: '/dev/mmcblk0' }), L));
  refusal(usb({ path: '/dev/nvme0n1' }), usb({ path: '/dev/nvme0n1' }), L, /not a USB/);
  refusal(usb({ path: '/dev/sdb; rm' }), usb({ path: '/dev/sdb; rm' }), L, /not a USB/);
  refusal(usb({ mountpoints: ['/home'] }), usb({ mountpoints: ['/home'] }), L, /in use by the system/);
  refusal(usb({ path: '/dev/loop3', removable: false, usb: false }), usb({ path: '/dev/loop3', removable: false, usb: false }), L, /Only USB|not a USB/);
  const loop = usb({ path: '/dev/loop3', removable: false, usb: false });
  assert.ok(R.checkTarget(loop, loop, { ...L, allowLoop: true }), 'a loop device is allowed only for testing');
  refusal(flash(), flash(), { platform: 'darwin' }, /Windows and Linux/);
});

test('FAT32 is offered only up to 32 GB', () => {
  assert.equal(R.chooseFs(16e9, 'fat32'), 'fat32');
  assert.throws(() => R.chooseFs(64e9, 'fat32'), R.RepairRefused);
  assert.equal(R.chooseFs(64e9, undefined), 'exfat');
  assert.equal(R.chooseFs(64e9, 'rm -rf'), 'exfat', 'anything unknown becomes the default');
});

test('the size check accepts the rounding Windows applies to the same disk and still refuses a different disk', () => {
  // the same flash disk as the two Windows tools describe it: the drive list rounds down to whole cylinders
  const exact = 15376318464;
  for (const bps of [512, 4096]) {
    const cyl = 255 * 63 * bps;
    const listed = Math.floor(exact / cyl) * cyl;
    assert.ok(listed < exact);
    assert.ok(R.sizeMatches(listed, exact), `${bps}-byte sectors: ${listed} vs ${exact}`);
  }
  assert.ok(R.sizeMatches(exact, exact));
  assert.equal(R.sizeMatches(15376318464, 31914983424), false, 'a 16 GB card is not a 32 GB card');
  assert.equal(R.sizeMatches(15376318464, 0), false, 'a drive that reports no size is refused');
  assert.equal(R.sizeMatches(15376318464, NaN), false);
  assert.ok(R.SIZE_SLACK >= 255 * 63 * 4096, 'room for the largest rounding Windows makes');
  const t = { path: '\\\\.\\PhysicalDrive2', size: 15376318464 - 8225280 + 1000, platform: 'win32' };
  assert.match(R.winGuard(t), /Abs\(\[int64\]\$d\.Size - \d+\) -gt 70000000/);
  assert.equal(R.winGuard(t).includes('"'), false);
});

test('windows scripts: every one starts with the safety guard, uses no double quotes, and balances its brackets', () => {
  const t = { path: '\\\\.\\PhysicalDrive2', size: 15700000000, platform: 'win32' };
  for (const s of [R.winClearScript(t), R.winFormatScript(t, { fsName: 'exfat', full: false }), R.winFormatScript(t, { fsName: 'fat32', full: true }), R.winCycleScript(t)]) {
    assert.equal(s.includes('"'), false);
    for (const [a, b] of [['{', '}'], ['(', ')'], ['[', ']']]) assert.equal(s.split(a).length, s.split(b).length, a + b);
    assert.equal((s.match(/'/g) || []).length % 2, 0);
    assert.match(s, /Get-Disk -Number 2/);
    assert.match(s, /IsSystem -or \$d\.IsBoot/);
    assert.match(s, /\[math\]::Abs\(\[int64\]\$d\.Size - 15700000000\) -gt 70000000/, 'the expected size is checked inside the script too, with room for Windows rounding');
    assert.match(s, /'USB', 'SD', 'MMC'/);
    assert.ok(s.indexOf('IsSystem') < s.search(/Clear-Disk|New-Partition|Set-Disk -Number 2 -IsOffline \$true/), 'the guard comes before anything is changed');
    assert.equal(s.includes('Select-Object -First'), false);
  }
  assert.match(R.winFormatScript(t, { fsName: 'exfat', full: false }), /-FileSystem exFAT .*-Full:\$false/);
  assert.match(R.winFormatScript(t, { fsName: 'fat32', full: true }), /-FileSystem FAT32 .*-Full:\$true/);
  assert.match(R.winClearScript(t), /write-protected/);
});

test('windows scripts cannot be steered by a crafted path or size', () => {
  assert.equal(R.winDiskNumber('\\\\.\\PhysicalDrive12'), 12);
  assert.equal(R.winDiskNumber('\\\\.\\PhysicalDrive2; Clear-Disk -Number 0'), -1);
  assert.equal(R.winDiskNumber('\\\\.\\PhysicalDrive'), -1);
});

test('linux plan: unmount, wipe, partition, format, mount, in that order, with the right partition name', () => {
  const t = { path: '/dev/sdb', partitions: [{ devicePath: '/dev/sdb1' }], platform: 'linux' };
  const p = R.linuxPlan(t, { fsName: 'exfat', mountDir: '/tmp/m' });
  assert.deepEqual(p.cmds.map((c) => c.id), ['unmount', 'unmount', 'discard', 'wipe', 'partition', 'settle', 'reread', 'format', 'mount']);
  assert.deepEqual(p.cmds[2].cmd, ['blkdiscard', '/dev/sdb']);
  assert.deepEqual(p.cmds[3].cmd, ['wipefs', '--all', '--force', '/dev/sdb']);
  assert.deepEqual(p.cmds[7].cmd, ['mkfs.exfat', '-n', 'FLASHDISK', '/dev/sdb1']);
  assert.deepEqual(R.linuxPlan(t, { fsName: 'fat32', mountDir: '/tmp/m' }).cmds[7].cmd, ['mkfs.vfat', '-F', '32', '-n', 'FLASHDISK', '/dev/sdb1']);
  assert.equal(R.partPath('/dev/mmcblk0'), '/dev/mmcblk0p1');
  assert.equal(R.partPath('/dev/sdc'), '/dev/sdc1');
  for (const c of p.cmds) for (const a of c.cmd) assert.equal(typeof a, 'string');
});

// -- health check -----------------------------------------------------------------------------------------

async function makeDisk(sectors, pattern = (s) => (s % 251) + 1) {
  const buf = Buffer.alloc(sectors * 512);
  for (let s = 0; s < sectors; s++) buf.fill(pattern(s), s * 512, s * 512 + 512);
  const f = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rp-')), 'disk.img');
  await fsp.writeFile(f, buf);
  return { f, buf };
}
function flaky(fh, size, bad) {
  const set = new Set(bad);
  return new AlignedReader({ read: async (b, o, l, pos) => {
    for (let s = pos / 512; s < (pos + l) / 512; s++) if (set.has(s)) throw Object.assign(new Error('I/O error'), { code: 'EIO' });
    return fh.read(b, o, l, pos);
  } }, size, 512);
}

test('health check: a clean drive is "good" and nothing is written', async () => {
  const { f, buf } = await makeDisk(8192);                 // 4 MB
  const fh = await fsp.open(f, 'r');
  const h = await R.healthCheck(flaky(fh, buf.length, []), { samples: 20, chunk: 64 * 1024 });
  assert.equal(h.verdict, 'good');
  assert.equal(h.failed + h.partial, 0);
  assert.equal(h.looksBlank, false);
  assert.equal((await fsp.readFile(f)).equals(buf), true, 'the file is untouched');
  await fh.close();
});

test('health check: a few bad spots are "doubtful", many are "failing", and the positions are reported', async () => {
  const { f, buf } = await makeDisk(8192);
  const fh = await fsp.open(f, 'r');
  const few = await R.healthCheck(flaky(fh, buf.length, [4000]), { samples: 40, chunk: 64 * 1024 });
  assert.equal(few.verdict, 'doubtful');
  assert.ok(few.failed + few.partial >= 1 && few.failedAt.length >= 1);
  const lots = await R.healthCheck(flaky(fh, buf.length, Array.from({ length: 4000 }, (_, i) => 2000 + i)), { samples: 40, chunk: 64 * 1024 });
  assert.equal(lots.verdict, 'failing');
  assert.match(R.describeHealth(lots)[0], /probably failing/);
  await fh.close();
});

test('health check: a blank drive is described as wiped, and a boot sector is noticed', async () => {
  const { f, buf } = await makeDisk(2048, () => 0);
  const fh = await fsp.open(f, 'r');
  const h = await R.healthCheck(flaky(fh, buf.length, []), { samples: 10, chunk: 64 * 1024 });
  assert.equal(h.looksBlank, true);
  assert.match(R.describeHealth(h).join(' '), /empty/);
  await fh.close();
  const withBoot = Buffer.from(buf); withBoot[510] = 0x55; withBoot[511] = 0xaa;
  await fsp.writeFile(f, withBoot);
  const fh2 = await fsp.open(f, 'r');
  assert.equal((await R.healthCheck(flaky(fh2, buf.length, []), { samples: 10, chunk: 64 * 1024 })).bootSignature, true);
  await fh2.close();
});

test('health check can be stopped', async () => {
  const { f, buf } = await makeDisk(2048);
  const fh = await fsp.open(f, 'r');
  const ctrl = new AbortController(); ctrl.abort();
  await assert.rejects(R.healthCheck(flaky(fh, buf.length, []), { samples: 10, chunk: 64 * 1024, signal: ctrl.signal }), { name: 'AbortError' });
  await fh.close();
});

// -- the write-and-read test ----------------------------------------------------------------------------------

/** A store in memory. `wrapAt` makes it behave like a fake-capacity drive: block i lands where block i % wrapAt did. */
function memStore({ wrapAt = Infinity, corrupt = new Set(), failWriteAt = Infinity, cold = true } = {}) {
  const m = new Map();
  return {
    async write(i, b) { if (i >= failWriteAt) throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' }); m.set(i % wrapAt, Buffer.from(b)); },
    async flush() {},
    async read(i) { const b = m.get(i % wrapAt); if (!b) return null; if (corrupt.has(i)) { const c = Buffer.from(b); c[7] ^= 1; return c; } return b; },
    async between() { return cold; },
  };
}

test('capacity test: an honest drive passes', async () => {
  const r = await R.capacityTest(memStore(), { blocks: 40, blockSize: 4096 });
  assert.equal(r.passed, true);
  assert.equal(r.good, 40);
  assert.equal(r.cold, true);
  assert.equal(R.describeTest(r, 'thorough').ok, true);
});

test('capacity test: a fake-capacity drive that silently wraps around is caught at the exact block', async () => {
  const r = await R.capacityTest(memStore({ wrapAt: 25 }), { blocks: 40, blockSize: 4096 });
  assert.equal(r.passed, false);
  assert.equal(r.firstBad, 0, 'the first blocks were overwritten by the later ones');
  assert.ok(r.good < 40);
  const d = R.describeTest(r, 'thorough');
  assert.equal(d.ok, false);
  assert.match(d.lines.join(' '), /fake|worn/);
});

test('capacity test: one flipped bit anywhere is found, and so is a block that cannot be read', async () => {
  const r = await R.capacityTest(memStore({ corrupt: new Set([33]) }), { blocks: 40, blockSize: 4096 });
  assert.equal(r.passed, false);
  assert.equal(r.firstBad, 33);
  assert.equal(r.good, 39);
  const s = memStore(); const read = s.read; s.read = async (i) => { if (i === 5) throw new Error('EIO'); return read(i); };
  const u = await R.capacityTest(s, { blocks: 10, blockSize: 4096 });
  assert.equal(u.unreadable, 1);
  assert.equal(u.passed, false);
});

test('capacity test: a drive that stops accepting data is reported with how far it got', async () => {
  const r = await R.capacityTest(memStore({ failWriteAt: 12 }), { blocks: 40, blockSize: 4096 });
  assert.equal(r.passed, false);
  assert.equal(r.written, 12);
  assert.match(r.writeError, /No space/);
  assert.match(R.describeTest(r, 'quick').lines[0], /stopped accepting data/);
});

test('capacity test: if the cache could not be emptied, a pass is worded as a good sign, not a proof', async () => {
  const r = await R.capacityTest(memStore({ cold: false }), { blocks: 10, blockSize: 4096 });
  assert.equal(r.passed, true);
  assert.equal(r.cold, false);
  assert.match(R.describeTest(r, 'thorough').lines.join(' '), /not a complete proof/);
  assert.match(R.describeTest(await R.capacityTest(memStore(), { blocks: 10, blockSize: 4096 }), 'quick').lines.join(' '), /quick test/);
});

test('capacity test: blocks are unique and repeatable, so wrap-around cannot go unnoticed', () => {
  const a = R.testBlock('s', 1, 4096), b = R.testBlock('s', 2, 4096);
  assert.equal(a.equals(R.testBlock('s', 1, 4096)), true);
  assert.equal(a.equals(b), false);
  assert.equal(a.equals(R.testBlock('t', 1, 4096)), false);
});

test('capacity test can be stopped', async () => {
  const ctrl = new AbortController(); ctrl.abort();
  await assert.rejects(R.capacityTest(memStore(), { blocks: 10, blockSize: 4096, signal: ctrl.signal }), { name: 'AbortError' });
});

test('file store: writes and reads back real files in a folder, then removes every one of them', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-fs-'));
  const store = R.fileStore(dir, { blockSize: 4096, perFile: 4 });
  const r = await R.capacityTest(store, { blocks: 11, blockSize: 4096 });
  assert.equal(r.passed, true);
  assert.equal((await fsp.readdir(dir)).length, 3, 'eleven blocks at four per file make three files');
  await store.cleanup();
  assert.deepEqual(await fsp.readdir(dir), []);
});

// -- the whole repair, with the operating system's tools replaced by recorders ---------------------------------

function fakeDeps(dir, { failOn = '', cold = true } = {}) {
  const log = [];
  return {
    log,
    runPs: async (script) => {
      const kind = /Clear-Disk|Initialize-Disk/.test(script) ? 'clear' : /Format-Volume/.test(script) ? 'format' : /IsOffline \$true/.test(script) ? 'cycle' : '?';
      log.push('ps:' + kind);
      if (failOn === kind) throw Object.assign(new Error('Access is denied.'), { detail: 'Access is denied.' });
      return kind === 'format' ? 'LETTER=e\r\n' : kind === 'clear' ? 'CLEARED' : 'CYCLED';
    },
    runCmd: async (cmd, args) => { log.push([cmd, ...args].join(' ')); if (failOn === cmd) throw new Error(`${cmd} failed`); return ''; },
    fileStore: (_d, o) => R.fileStore(dir, { ...o, blockSize: MIB, perFile: 4 }),
    capacityTest: (s, o) => R.capacityTest(s, { ...o, blockSize: MIB }),
    mkdtemp: async () => dir,
    rmdir: async () => { log.push('rmdir'); },
    statfs: async () => ({ bavail: 200, bsize: MIB }),
    exists: async () => true,
    sleep: async () => {},
  };
}
const winTarget = () => R.checkTarget(flash(), flash(), WIN);

test('repair on Windows: clear, format, test (with the disk cycled so reads are not served from memory), then clean up', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  const deps = fakeDeps(dir);
  const seen = [];
  const res = await R.repairDrive(winTarget(), { mode: 'quick', onProgress: (p) => seen.push(p.stage) }, deps);
  assert.deepEqual(deps.log, ['ps:clear', 'ps:format', 'ps:cycle']);
  assert.equal(res.ok, true);
  assert.equal(res.mount, 'E:\\');
  assert.equal(res.fs, 'exfat');
  assert.equal(res.test.cold, true);
  assert.ok(seen.includes('prepare') && seen.includes('format') && seen.includes('test') && seen.at(-1) === 'done');
  assert.deepEqual(await fsp.readdir(dir), [], 'the test files were removed');
  assert.ok(res.steps.length >= 3);
});

test('repair: the thorough test fills the free space; the quick one uses a small amount', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  const quick = await R.repairDrive(winTarget(), { mode: 'quick' }, fakeDeps(dir));
  const thorough = await R.repairDrive(winTarget(), { mode: 'thorough' }, fakeDeps(dir));
  assert.equal(quick.test.blocks, 100, 'half of the 200 MB free');
  assert.equal(thorough.test.blocks, 184, 'all of the free space except a 16 MB safety margin');
});

test('repair: if erasing is refused, the person is told nothing was changed and how to fix it', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  await assert.rejects(R.repairDrive(winTarget(), {}, fakeDeps(dir, { failOn: 'clear' })), (e) => e instanceof R.RepairFailed && /Run as administrator/.test(e.message) && /Nothing was changed/.test(e.state));
});

test('repair: if formatting fails after the erase, the person is told exactly what state the drive is in', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  await assert.rejects(R.repairDrive(winTarget(), {}, fakeDeps(dir, { failOn: 'format' })), (e) => e instanceof R.RepairFailed && /erased but not set up/.test(e.state));
});

test('repair: a drive that fails the test is reported as failing, not as ready', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  const deps = fakeDeps(dir);
  deps.fileStore = (_d, o) => { const real = R.fileStore(dir, { ...o, blockSize: MIB, perFile: 4 }); const rd = real.read; real.read = async (i) => { const b = await rd(i); if (i === 7) b[100] ^= 1; return b; }; return real; };
  const res = await R.repairDrive(winTarget(), { mode: 'quick' }, deps);
  assert.equal(res.ok, false);
  assert.equal(res.test.firstBad, 7);
  assert.deepEqual(await fsp.readdir(dir), [], 'the test files are removed even when the test fails');
});

test('repair: stopping during the test cleans up and says so', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  const ctrl = new AbortController();
  await assert.rejects(R.repairDrive(winTarget(), { signal: ctrl.signal, onProgress: (p) => { if (p.stage === 'test') ctrl.abort(); } }, fakeDeps(dir)), { name: 'AbortError' });
  assert.deepEqual(await fsp.readdir(dir), []);
});

test('repair on Linux: the commands run in order, the disk is remounted for the read-back, and the mount is released at the end', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  const deps = fakeDeps(dir);
  const t = { path: '/dev/sdb', size: 15700000000, platform: 'linux', partitions: [{ devicePath: '/dev/sdb1' }], mountpoints: [] };
  const res = await R.repairDrive(t, { mode: 'quick' }, deps);
  assert.equal(res.ok, true);
  const order = deps.log.map((l) => l.split(' ')[0]);
  assert.deepEqual(order.slice(0, 9), ['umount', 'umount', 'blkdiscard', 'wipefs', 'parted', 'udevadm', 'partprobe', 'mkfs.exfat', 'mount']);
  assert.deepEqual(order.slice(9), ['umount', 'mount', 'umount', 'rmdir'], 'remount for the read-back, then release');
});

test('repair on Linux: a missing tool gives an install hint; a failed format says the drive was erased', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  const t = { path: '/dev/sdb', size: 15700000000, platform: 'linux', partitions: [], mountpoints: [] };
  const deps = fakeDeps(dir);
  deps.runCmd = async (cmd) => { if (cmd === 'mkfs.exfat') throw Object.assign(new Error('mkfs.exfat is not installed on this computer'), { detail: '' }); return ''; };
  await assert.rejects(R.repairDrive(t, {}, deps), (e) => /exfatprogs/.test(e.message) && /erased but not set up/.test(e.state));
});

test('explain(): common failures become plain sentences', () => {
  assert.match(R.explain(new Error('Access is denied.'), 'Erasing the drive'), /administrator/);
  assert.match(R.explain(new Error('The media is write protected.'), 'Erasing the drive'), /lock switch/);
  assert.match(R.explain(new Error('A device attached to the system is not functioning. I/O error'), 'Formatting the drive'), /replaced/);
  assert.match(R.explain(new Error('something odd'), 'Formatting the drive'), /^Formatting the drive failed: something odd/);
});

test('repair: a fake-capacity drive is found by the thorough test, then set up again at its real size and passes', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  const REAL = 120;                                                  // blocks that are really there; the drive claims 200
  const wrapStore = () => { const m = new Map(); return { async write(i, b) { m.set(i % REAL, Buffer.from(b)); }, async flush() {}, async read(i) { return m.get(i % REAL) || null; }, async between() { return true; }, async cleanup() {} }; };
  const fakeDrive = (free) => ({ ...fakeDeps(dir), statfs: async () => ({ bavail: free, bsize: MIB }), fileStore: () => wrapStore() });
  const first = await R.repairDrive(winTarget(), { mode: 'thorough' }, fakeDrive(200));
  assert.equal(first.ok, false);
  assert.ok(first.fake, 'the fake is recognised');
  assert.equal(first.fake.realBytes, REAL * MIB);
  const limit = R.realSizeLimit(first.fake.realBytes);
  assert.equal(limit, 116 * MIB);
  let formatScript = '';
  const deps = fakeDrive(110);                                       // the new, smaller volume really has this much free
  const ps = deps.runPs; deps.runPs = async (s) => { if (/Format-Volume/.test(s)) formatScript = s; return ps(s); };
  const second = await R.repairDrive(winTarget(), { mode: 'thorough', limitBytes: limit }, deps);
  assert.match(formatScript, new RegExp(`-Size ${limit} `));
  assert.equal(second.ok, true, 'within the real space the data comes back correctly');
  assert.equal(second.limited, limit);
});

test('repair: a nonsense size is refused before anything is touched', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yr-rep-'));
  for (const bad of [100, -5, NaN, 1e15]) {
    const deps = fakeDeps(dir);
    await assert.rejects(R.repairDrive(winTarget(), { limitBytes: bad }, deps), /not valid/);
    assert.deepEqual(deps.log, []);
  }
});

test('rebuild: the discard step is optional (a drive that cannot do it is still erased), the registry write-protect is named, Windows retrims after the format', () => {
  const p = R.linuxPlan({ path: '/dev/sdb', partitions: [] }, { fsName: 'exfat', mountDir: '/mnt/x' });
  assert.equal(p.cmds.find((c) => c.id === 'discard').ignoreFail, true);
  const t = { path: '\\\\.\\PhysicalDrive2', size: 15700000000, platform: 'win32' };
  assert.match(R.winClearScript(t), /StorageDevicePolicies.*WriteProtect.*-eq 1\) \{ throw 'Windows is set to block writing to USB drives/);
  assert.ok(R.winClearScript(t).indexOf('WriteProtect') < R.winClearScript(t).indexOf('Clear-Disk'), 'checked before anything is erased');
  assert.match(R.winFormatScript(t, { fsName: 'exfat', full: false }), /Optimize-Volume .* -ReTrim -ErrorAction Stop \| Out-Null \} catch \{ \}/);
});
