'use strict';
// Runs on a real Windows machine (CI: windows-latest). Not part of `npm test`.
// Checks the native drive lister against what Windows itself says (Get-Disk, Get-Partition), then times both ways
// of making the drive list and prints the log of each.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const assert = require('node:assert/strict');
const D = require('../drives.cjs');
const R = require('../repair.cjs');

const exe = path.join(__dirname, '..', 'bin', 'yodrives.exe');
const psJson = (cmd) => { const t = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout: 120000 }).trim(); return t ? [].concat(JSON.parse(t)) : []; };
const ok = (m) => console.log('  ok   ' + m);

(async () => {
  let t = Date.now();
  const raw = execFileSync(exe, { encoding: 'utf8', timeout: 30000 });
  const helperMs = Date.now() - t;
  const helper = JSON.parse(raw);
  console.log(`yodrives answered in ${helperMs} ms:\n${JSON.stringify(helper, null, 1).slice(0, 3000)}`);
  assert.ok(helper.disks.length >= 1, 'at least one disk');
  assert.ok(helperMs < 10000, 'the native lister is fast');
  ok(`the helper listed ${helper.disks.length} disk(s) in ${helperMs} ms`);

  const gd = psJson('Get-Disk | Select-Object Number, Size, LogicalSectorSize | ConvertTo-Json -Compress');
  console.log('Get-Disk says: ' + JSON.stringify(gd));
  for (const g of gd) {
    const h = helper.disks.find((d) => d.Index === g.Number);
    assert.ok(h, `Get-Disk ${g.Number} is missing from the helper's list`);
    assert.equal(h.Size, String(g.Size), `size of disk ${g.Number}`);
    assert.equal(h.BytesPerSector, g.LogicalSectorSize, `sector size of disk ${g.Number}`);
    assert.ok(h.Model, `disk ${g.Number} has a name`);
  }
  ok('every disk, its exact size and its sector size match Get-Disk');

  const gp = psJson("Get-Partition | Select-Object DiskNumber, PartitionNumber, Offset, Size, @{n='L';e={[string]$_.DriveLetter}} | ConvertTo-Json -Compress");
  console.log('Get-Partition says: ' + JSON.stringify(gp));
  for (const p of gp) {
    const h = helper.disks.find((d) => d.Index === p.DiskNumber);
    if (!h) continue;
    const m = h.Partitions.find((x) => x.Start === String(p.Offset) && x.Size === String(p.Size));
    assert.ok(m, `partition ${p.PartitionNumber} of disk ${p.DiskNumber} (start ${p.Offset}, size ${p.Size}) is missing from the helper's list`);
    const letter = /^[A-Za-z]$/.test(p.L || '') ? p.L.toUpperCase() + ':' : undefined;   // no letter is reported as a NUL character
    assert.equal(m.Letter, letter, `drive letter of partition ${p.PartitionNumber}`);
  }
  ok('every partition start and size, and every drive letter, match Get-Partition');
  const c = helper.disks.find((d) => d.Letters.includes('C:'));
  assert.ok(c, 'C: belongs to a disk');
  const cp = c.Partitions.find((p) => p.Letter === 'C:');
  assert.ok(cp && cp.FS === 'NTFS' && Number(cp.Free) > 0, 'C: has a file system name and free space: ' + JSON.stringify(cp));
  ok('C: is found with its file system and free space');

  // The two ways of making the list, as the app runs them
  const results = {};
  for (const mode of ['helper', 'ps']) {
    const lines = [];
    t = Date.now();
    const list = await D.listDrives('win32', { ...process.env, SystemDrive: 'C:', YORECOVER_DRIVELIST: mode === 'ps' ? 'ps' : '' }, { log: (l) => lines.push(l) });
    const ms = Date.now() - t;
    console.log(`\n--- ${mode}: ${ms} ms, ${list.length} drive(s)\n${lines.join('\n')}`);
    assert.ok(list.length >= 1, mode + ' listed drives');
    const sys = list.find((d) => d.system);
    assert.ok(sys, mode + ': the system disk is flagged');
    assert.ok(sys.mountpoints.includes('C:'), mode + ': C: is on the system disk');
    assert.equal(sys.path, '\\\\.\\PhysicalDrive' + c.Index, mode + ': same disk as C:');
    results[mode] = { ms, list };
    if (mode === 'helper') assert.ok(lines.some((l) => /Using the native drive lister/.test(l)), 'the helper was really used');
    else assert.ok(lines.some((l) => /PowerShell finished/.test(l)), 'PowerShell was really used');
  }
  // Win32_DiskDrive (PowerShell way) rounds the size down to whole cylinders; the native helper gives the exact size.
  const hs = results.helper.list.find((d) => d.system).size, ps = results.ps.list.find((d) => d.system).size;
  console.log(`size of the system disk: native ${hs}, PowerShell ${ps}, difference ${hs - ps}`);
  assert.ok(R.sizeMatches(hs, ps), 'the erase check accepts that rounding');
  assert.equal(hs, c.Size === undefined ? hs : Number(c.Size), 'native size is the exact one');
  for (const k of ['path', 'sector', 'system']) assert.equal(results.helper.list.find((d) => d.system)[k], results.ps.list.find((d) => d.system)[k], 'both ways agree on ' + k);
  ok(`both ways agree on the system disk. Native ${results.helper.ms} ms, PowerShell ${results.ps.ms} ms`);
})().catch((e) => { console.error('FAILED:', e && e.stack || e); process.exit(1); });
