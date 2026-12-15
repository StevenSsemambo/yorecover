'use strict';
// How the Windows drive list is made: the native helper first, then ONE PowerShell process, with a log of every step.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const D = require('../drives.cjs');

const HELPER_JSON = JSON.stringify({
  disks: [
    { DeviceID: '\\\\.\\PHYSICALDRIVE0', Index: 0, Model: 'Samsung SSD', Size: '500107862016', BytesPerSector: 512, MediaType: 'Fixed hard disk media', InterfaceType: 'NVMe', PNPDeviceID: '', Letters: ['C:'],
      Partitions: [{ Index: 0, Start: '1048576', Size: '499000000000', Letter: 'C:', Label: 'OS', FS: 'NTFS', Free: '1000000000' }] },
    { DeviceID: '\\\\.\\PHYSICALDRIVE2', Index: 2, Model: 'SanDisk Ultra Fit', Size: '15376318464', BytesPerSector: 512, MediaType: 'Removable Media', InterfaceType: 'USB', PNPDeviceID: '', Letters: ['E:'],
      Partitions: [{ Index: 0, Start: '4194304', Size: '15372124160', Letter: 'E:', Label: 'FLASH', FS: 'FAT32', Free: '2000000' }, { Index: 1, Start: '15376000000', Size: '300000' }] },
  ],
  warnings: ['PhysicalDrive3 did not answer within 8 seconds and was left out'],
});
const logger = () => { const lines = []; const f = (l) => lines.push(l); f.lines = lines; return f; };
const win = (deps, env = { SystemDrive: 'C:' }) => { const log = logger(); return D.listDrives('win32', env, { log, deps }).then((r) => ({ r, log }), (e) => Promise.reject(Object.assign(e, { log }))); };

test('the native helper answers: its disks become the list, the system disk is flagged, warnings are logged, PowerShell is never started', async () => {
  let psCalled = false;
  const { r, log } = await win({ helperPath: () => 'C:\\app\\bin\\yodrives.exe', run: async (exe) => { assert.match(exe, /yodrives/); return HELPER_JSON; }, psStream: async () => { psCalled = true; return { sections: {}, why: 'x', ms: 0 }; } });
  assert.equal(psCalled, false);
  assert.equal(r.length, 2);
  const flash = r.find((d) => d.path === '\\\\.\\PhysicalDrive2');
  assert.equal(flash.name, 'SanDisk Ultra Fit'); assert.equal(flash.size, 15376318464); assert.equal(flash.usb, true); assert.equal(flash.removable, true);
  assert.deepEqual(flash.mountpoints, ['E:']);
  assert.equal(flash.partitions.length, 2);
  assert.equal(flash.partitions[0].letter, 'E:'); assert.equal(flash.partitions[0].label, 'FLASH'); assert.equal(flash.partitions[1].letter, '', 'a partition without a letter is still listed');
  assert.equal(r.find((d) => d.path.endsWith('0')).system, true);
  assert.equal(r[0].path, '\\\\.\\PhysicalDrive2', 'removable drives first');
  assert.ok(log.lines.some((l) => /did not answer within 8 seconds/.test(l)), 'the warning is in the log');
});

test('the helper failing or finding nothing falls back to PowerShell, and the log says why', async () => {
  const ps = async () => ({ why: 'complete', ms: 900, sections: {
    disks: { data: [{ DeviceID: '\\\\.\\PHYSICALDRIVE2', Index: 2, Model: 'Kingston', Size: '8000000000', BytesPerSector: 512, MediaType: 'Removable Media', InterfaceType: 'USB', PNPDeviceID: 'USBSTOR\\x' }] },
    parts: { data: [] }, links: { data: [] }, logs: { data: [] } } });
  for (const run of [async () => { throw new Error('yodrives.exe did not finish (it took too long)'); }, async () => JSON.stringify({ disks: [], warnings: [] }), async () => 'not json']) {
    const { r, log } = await win({ helperPath: () => 'x.exe', run, psStream: ps });
    assert.equal(r.length, 1); assert.equal(r[0].name, 'Kingston');
    assert.ok(log.lines.some((l) => /PowerShell finished \(complete\)/.test(l)));
    assert.ok(log.lines.some((l) => /yodrives (failed|found no disks)/.test(l)));
  }
});

test('no helper in this build: PowerShell is used, and YORECOVER_DRIVELIST=ps switches the helper off', async () => {
  const ps = async () => ({ why: 'partial', ms: 26000, sections: { disks: { data: [{ DeviceID: '\\\\.\\PHYSICALDRIVE1', Index: 1, Model: 'Card', Size: '4000000000', BytesPerSector: 512, InterfaceType: 'USB', MediaType: '' }] } } });
  let helperRun = false;
  const a = await win({ helperPath: () => null, run: async () => { helperRun = true; }, psStream: ps });
  assert.equal(a.r.length, 1);
  assert.equal(a.r[0].partitionsError !== undefined || a.r[0].partitions.length === 0, true, 'letters and labels that did not arrive are simply missing');
  const b = await win({ helperPath: () => 'x.exe', run: async () => { helperRun = true; }, psStream: ps }, { SystemDrive: 'C:', YORECOVER_DRIVELIST: 'ps' });
  assert.equal(b.r.length, 1);
  assert.equal(helperRun, false);
  assert.ok(b.log.lines.some((l) => /switched off/.test(l)));
});

test("PowerShell's first query failing tries Get-Disk; if everything fails the error names what happened and the log keeps it", async () => {
  const bad = async () => ({ why: 'timeout', ms: 120000, sections: {} });
  const alt = JSON.stringify([{ DeviceID: '\\\\.\\PHYSICALDRIVE4', Index: 4, Model: 'Alt', Size: '2000000000', BytesPerSector: 512, InterfaceType: 'USB', MediaType: '' }]);
  const ok = await win({ helperPath: () => null, psStream: bad, run: async (cmd, args) => { assert.ok(args.join(' ').includes('Get-Disk')); return alt; } });
  assert.equal(ok.r[0].name, 'Alt');
  await assert.rejects(win({ helperPath: () => null, psStream: bad, run: async () => { throw new Error('powershell.exe did not finish (it took too long)'); } }),
    (e) => e.code === 'LISTING' && /it took too long/.test(e.message) && e.log.lines.some((l) => /Get-Disk failed: powershell.exe did not finish/.test(l)) && e.log.lines.some((l) => /^FAILED/.test(l)));
});

test('parseSections reads sections as they complete, in any chunking, and flags unreadable ones', () => {
  const text = "@@disks\r\n[{\"a\":1}]\r\n@@/disks\r\n@@parts\r\n[]\r\n@@/parts\r\n@@links\r\n[{\"x\":";
  const s = D.parseSections(text);
  assert.deepEqual(Object.keys(s), ['disks', 'parts']);
  assert.deepEqual(s.disks.data, [{ a: 1 }]);
  assert.equal(D.parseSections('@@disks\nnot json\n@@/disks').disks.error.length > 0, true);
  assert.deepEqual(D.parseSections('@@disks\n\n@@/disks').disks.data, []);
});

function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.killed = false; c.kill = () => { c.killed = true; setImmediate(() => c.emit('close')); };
  return c;
}
const sec = (n, d) => `@@${n}\r\n${JSON.stringify(d)}\r\n@@/${n}\r\n`;

test('psStream: finishes as soon as every section is in, even if the text arrives in pieces; the process is stopped', async () => {
  const c = fakeChild();
  const p = D.psStream({ spawnFn: () => c, graceMs: 60000, totalMs: 60000 });
  const all = sec('disks', [{ k: 1 }]) + sec('parts', []) + sec('links', []) + sec('logs', []);
  for (let i = 0; i < all.length; i += 17) c.stdout.emit('data', Buffer.from(all.slice(i, i + 17)));
  const r = await p;
  assert.equal(r.why, 'complete'); assert.equal(c.killed, true); assert.equal(Object.keys(r.sections).length, 4);
});

test('psStream: a slow label query costs only the labels. After the grace time it returns the disks and stops PowerShell', async () => {
  const c = fakeChild();
  const t0 = Date.now();
  const p = D.psStream({ spawnFn: () => c, graceMs: 700, totalMs: 60000 });
  c.stdout.emit('data', sec('disks', [{ k: 1 }]) + sec('parts', []));      // links and logs never come (a damaged flash disk)
  const r = await p;
  assert.equal(r.why, 'partial'); assert.ok(Date.now() - t0 < 5000); assert.equal(c.killed, true);
  assert.deepEqual(Object.keys(r.sections).sort(), ['disks', 'parts']);
});

test('psStream: nothing at all by the deadline gives up with what it has; a missing PowerShell is reported, not thrown', async () => {
  const c = fakeChild();
  const r = await D.psStream({ spawnFn: () => c, graceMs: 100, totalMs: 300 });
  assert.equal(r.why, 'timeout'); assert.deepEqual(r.sections, {}); assert.equal(c.killed, true);
  const lines = [];
  const r2 = await D.psStream({ spawnFn: () => { throw new Error('spawn powershell.exe ENOENT'); }, log: (l) => lines.push(l) });
  assert.match(r2.why, /ENOENT/); assert.ok(lines.length);
});

test('helperPath finds the program next to the app and in the packaged resources', () => {
  assert.equal(D.helperPath(() => false), null);
  assert.match(D.helperPath((p) => /bin[\\/]yodrives\.exe$/.test(p)), /yodrives\.exe$/);
});
