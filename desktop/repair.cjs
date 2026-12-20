'use strict';
// "Make this drive work again": erases a flash disk or memory card and sets it up fresh, then proves it can
// store and return data. This is the only part of YoRecover that writes to a drive, so it is built to be hard to
// use by mistake:
//   * checkTarget() refuses anything that is not a removable drive of a sensible size, the system disk, a drive
//     whose identity changed since the person looked at it, and device paths of an unexpected shape.
//   * The erasing itself is done by the operating system's own storage tools (PowerShell storage cmdlets on
//     Windows, wipefs/parted/mkfs on Linux). This program never writes raw sectors.
//   * The Windows script repeats the safety checks (system disk, size) itself, so a bug here cannot wipe another disk.
//   * Afterwards a write-and-read test (capacityTest) finds failing and fake-capacity flash disks.
// Everything that decides or builds is a pure function, tested without touching any drive.

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const GB = 1e9;
const MAX_SIZE = 1.1e12;          // flash disks and memory cards, not backup drives
const MIN_SIZE = 8 * 1024 * 1024;
const LABEL = 'FLASHDISK';
const MIB = 1024 * 1024;

class RepairRefused extends Error {
  constructor(message) { super(message); this.name = 'RepairRefused'; this.code = 'REFUSED'; }
}
class RepairFailed extends Error {
  constructor(message, state) { super(message); this.name = 'RepairFailed'; this.code = 'REPAIR_FAILED'; this.state = state; }
}
const abortError = () => Object.assign(new Error('Stopped'), { name: 'AbortError' });

// -- who may be repaired ----------------------------------------------------------------------------------

/** Windows: the number in \\.\PhysicalDriveN, or -1. */
function winDiskNumber(p) {
  const m = /^\\\\\.\\PHYSICALDRIVE(\d{1,3})$/i.exec(String(p || ''));
  return m ? Number(m[1]) : -1;
}
function linuxDeviceOk(p, allowLoop) {
  return /^\/dev\/(sd[a-z]{1,2}|mmcblk\d{1,2})$/.test(String(p || '')) || (allowLoop && /^\/dev\/loop\d{1,3}$/.test(String(p || '')));
}

/**
 * Decides whether a drive may be erased. `known` is what the person was shown ({ path, size, name }); `fresh` is the
 * drive as listed just now (or undefined if it is gone). Throws RepairRefused with a plain-language reason.
 */
function checkTarget(known, fresh, { platform = process.platform, allowLoop = false, busy = '' } = {}) {
  if (busy) throw new RepairRefused(busy);
  if (!known || !fresh) throw new RepairRefused('That drive is no longer connected. Plug it in again and start over.');
  if (fresh.path !== known.path || fresh.size !== known.size || (known.name && fresh.name !== known.name)) {
    throw new RepairRefused('The drive changed since you chose it (it was unplugged or another drive took its place). Nothing was changed. Choose the drive again.');
  }
  if (fresh.system || (fresh.partitions || []).some((p) => p.system)) {
    throw new RepairRefused('This is the drive your computer runs from. It will never be erased by YoRecover.');
  }
  const isLoop = allowLoop && /^\/dev\/loop\d+$/.test(fresh.path);
  if (!fresh.removable && !fresh.usb && !isLoop) {
    throw new RepairRefused('Only USB flash disks and memory cards can be repaired here. This drive is not one.');
  }
  if (fresh.size > MAX_SIZE) throw new RepairRefused('This drive is larger than a flash disk or memory card (over 1 TB), so YoRecover will not erase it.');
  if (fresh.size < MIN_SIZE) throw new RepairRefused('This drive is too small to set up.');
  if (platform === 'win32') {
    if (winDiskNumber(fresh.path) < 0) throw new RepairRefused('Windows did not describe this drive in the way YoRecover expects, so it will not erase it.');
    if (winDiskNumber(fresh.path) === 0) throw new RepairRefused('Disk 0 is almost always the computer\'s own disk, so YoRecover will not erase it.');
  } else if (platform === 'linux') {
    if (!linuxDeviceOk(fresh.path, allowLoop)) throw new RepairRefused('This device is not a USB drive or memory card, so YoRecover will not erase it.');
    if ((fresh.mountpoints || []).some((m) => m === '/' || m.startsWith('/boot') || m.startsWith('/usr') || m.startsWith('/var') || m.startsWith('/home') || m === '/etc')) {
      throw new RepairRefused('Part of this drive is in use by the system, so YoRecover will not erase it.');
    }
  } else {
    throw new RepairRefused('Repairing drives is supported on Windows and Linux.');
  }
  return { path: fresh.path, size: fresh.size, name: fresh.name, sector: fresh.sector || 512, mountpoints: fresh.mountpoints || [], partitions: fresh.partitions || [], platform };
}

/** FAT32 can only be made up to 32 GB by Windows; exFAT is the default. */
function chooseFs(size, wanted) {
  if (wanted === 'fat32') {
    if (size > 32 * GB + 1e9) throw new RepairRefused('FAT32 is only available for drives up to 32 GB. Choose exFAT.');
    return 'fat32';
  }
  return 'exfat';
}

// -- the commands (built, never concatenated from user text) ---------------------------------------------------

// Windows describes the same disk with two slightly different sizes: the drive list (Win32_DiskDrive) rounds the size
// down to a whole number of "cylinders" (up to 255 x 63 x 4096 = 65.8 MB on drives with 4096-byte sectors), while
// Get-Disk, which the erase script asks, gives the exact size. Comparing them exactly refused to erase healthy drives.
// A different drive has a very different size, and the disk number, bus type and system-disk checks still apply.
const SIZE_SLACK = 70 * 1000 * 1000;
const sizeMatches = (expected, actual) => Number.isFinite(expected) && Number.isFinite(actual) && Math.abs(expected - actual) <= SIZE_SLACK;

const psq = (v) => "'" + String(v).replace(/'/g, "''") + "'";

/** The guard that every Windows script starts with: the numbered disk must still be what we expect. */
function winGuard(target) {
  const n = winDiskNumber(target.path);
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$d = Get-Disk -Number ${n}`,
    `if ($d.IsSystem -or $d.IsBoot) { throw 'This is the system disk. Nothing was changed.' }`,
    `if ([math]::Abs([int64]$d.Size - ${Math.round(target.size)}) -gt ${SIZE_SLACK}) { throw ('The disk is not the size it was when you chose it (it is ' + [string]$d.Size + ' bytes now, it was ${Math.round(target.size)}). Nothing was changed.') }`,
    `if (@('USB', 'SD', 'MMC') -notcontains [string]$d.BusType) { throw 'This is not a USB or memory card disk. Nothing was changed.' }`,
  ].join('\n');
}

function winClearScript(target) {
  const n = winDiskNumber(target.path);
  return [
    winGuard(target),
    `if ((Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\StorageDevicePolicies' -Name WriteProtect -ErrorAction SilentlyContinue).WriteProtect -eq 1) { throw 'Windows is set to block writing to USB drives (a computer setting, not the drive). Turn that setting off first, using the fix named Windows is set to block writing to USB drives. Nothing was changed.' }`,
    `if ($d.IsOffline) { Set-Disk -Number ${n} -IsOffline $false }`,
    `if ($d.IsReadOnly) { Set-Disk -Number ${n} -IsReadOnly $false }`,
    `$d = Get-Disk -Number ${n}`,
    `if ($d.IsReadOnly) { throw 'The drive is write-protected (check for a lock switch on it). Nothing was changed.' }`,
    `if ($d.PartitionStyle -ne 'RAW') { Clear-Disk -Number ${n} -RemoveData -RemoveOEM -Confirm:$false }`,
    `$d = Get-Disk -Number ${n}`,
    `if ($d.PartitionStyle -eq 'RAW') { Initialize-Disk -Number ${n} -PartitionStyle MBR }`,
    `Write-Output 'CLEARED'`,
  ].join('\n');
}

function winFormatScript(target, { fsName, full, limitBytes = 0 }) {
  const n = winDiskNumber(target.path);
  const fsWin = fsName === 'fat32' ? 'FAT32' : 'exFAT';
  return [
    winGuard(target),
    `$p = New-Partition -DiskNumber ${n} ${limitBytes ? `-Size ${Math.floor(limitBytes)}` : '-UseMaximumSize'} -AssignDriveLetter`,
    `$null = Format-Volume -Partition $p -FileSystem ${fsWin} -NewFileSystemLabel ${psq(LABEL)} -Full:$${full ? 'true' : 'false'} -Confirm:$false`,
    `$q = @(Get-Partition -DiskNumber ${n} | Where-Object { $_.DriveLetter })`,
    `try { Optimize-Volume -DriveLetter $q[$q.Count - 1].DriveLetter -ReTrim -ErrorAction Stop | Out-Null } catch { }`,   // tells the drive everything is free (what SD formatters do); drives that cannot do it just skip
    `Write-Output ('LETTER=' + $q[$q.Count - 1].DriveLetter)`,
  ].join('\n');
}

/** Taking the disk offline and online again makes Windows forget what it cached, so the read-back comes from the drive. */
function winCycleScript(target) {
  const n = winDiskNumber(target.path);
  return [
    winGuard(target),
    `Set-Disk -Number ${n} -IsOffline $true`,
    `Start-Sleep -Seconds 2`,
    `Set-Disk -Number ${n} -IsOffline $false`,
    `Write-Output 'CYCLED'`,
  ].join('\n');
}

const partPath = (dev) => dev + (/\d$/.test(dev) ? 'p1' : '1');

/** Linux: the commands in order. Each is [program, ...args]. */
function linuxPlan(target, { fsName, mountDir, limitBytes = 0 }) {
  const dev = target.path;
  const part = partPath(dev);
  const cmds = [];
  for (const p of target.partitions || []) if (p.devicePath) cmds.push({ id: 'unmount', ignoreFail: true, cmd: ['umount', p.devicePath] });
  cmds.push({ id: 'unmount', ignoreFail: true, cmd: ['umount', dev] });
  cmds.push({ id: 'discard', ignoreFail: true, cmd: ['blkdiscard', dev] });   // tell the flash everything is free (resets its mapping, like an SD formatter); skipped when unsupported
  cmds.push({ id: 'wipe', cmd: ['wipefs', '--all', '--force', dev] });
  cmds.push({ id: 'partition', cmd: ['parted', '--script', dev, 'mklabel', 'msdos', 'mkpart', 'primary', fsName === 'fat32' ? 'fat32' : 'ntfs', '1MiB', limitBytes ? `${1 + Math.floor(limitBytes / MIB)}MiB` : '100%'] });
  cmds.push({ id: 'settle', ignoreFail: true, cmd: ['udevadm', 'settle'] });
  cmds.push({ id: 'reread', ignoreFail: true, cmd: ['partprobe', dev] });
  cmds.push({ id: 'format', cmd: fsName === 'fat32' ? ['mkfs.vfat', '-F', '32', '-n', LABEL, part] : ['mkfs.exfat', '-n', LABEL, part] });
  cmds.push({ id: 'mount', cmd: ['mount', part, mountDir] });
  return { cmds, part, remount: [{ cmd: ['umount', mountDir] }, { cmd: ['mount', part, mountDir] }], unmount: ['umount', mountDir] };
}

// -- running programs ----------------------------------------------------------------------------------------

function runCmd(cmd, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 4 * MIB }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout));
      const detail = String(stderr || stdout || '').replace(/#< CLIXML[\s\S]*$/, '').replace(/\s+/g, ' ').trim().slice(0, 500);
      const e = new Error(err.killed ? `${path.basename(cmd)} took too long and was stopped` : err.code === 'ENOENT' ? `${path.basename(cmd)} is not installed on this computer` : (detail || `${path.basename(cmd)} failed (exit code ${err.code})`));
      e.code = err.code; e.detail = detail; e.timedOut = !!err.killed;
      reject(e);
    });
  });
}
const runPs = (script, timeout) => runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], timeout);

/** Plain-language version of the usual failures. */
function explain(e, what) {
  const m = String((e && (e.detail || e.message)) || e);
  if (/access is denied|not have the required|requires elevation|permission denied|operation not permitted/i.test(m)) {
    return `${what} was refused. Close YoRecover, right-click it and choose Run as administrator (on Linux, start it with sudo).`;
  }
  if (/write.?protect|read.?only/i.test(m)) return `${what} failed because the drive is write-protected. Look for a small lock switch on it, then try again.`;
  if (/not installed/i.test(m)) return `${what} could not run: ${m}. Install it (on Linux: parted, dosfstools and exfatprogs) and try again.`;
  if (/took too long/i.test(m)) return `${what} took too long and was stopped. The drive may be failing.`;
  if (/I\/O error|input\/output|data error|cyclic redundancy|device is not ready|not ready|unexpected|hardware|media/i.test(m)) {
    return `${what} failed because the drive returned errors. A flash disk that does this is usually worn out or broken and should be replaced. (${m.slice(0, 200)})`;
  }
  return `${what} failed: ${m.slice(0, 300)}`;
}

// -- read-only health check ------------------------------------------------------------------------------------

/**
 * Reads the first and last megabyte and about `samples` evenly spaced chunks, without writing anything. `reader` is
 * { size, sector, rawRead(buf, position) -> bytes read, allocBuffer?(n) }. Says whether the drive reads cleanly, and how fast.
 */
async function healthCheck(reader, { samples = 160, chunk = MIB, signal, onProgress, now = Date.now } = {}) {
  const sector = reader.sector || 512;
  const size = reader.size;
  const len = Math.max(sector, Math.min(chunk, size) - (Math.min(chunk, size) % sector));
  const offs = new Set([0, Math.max(0, size - len - ((size - len) % sector))]);
  for (let i = 1; i < samples - 1; i++) offs.add(Math.floor((size - len) * (i / (samples - 1)) / sector) * sector);
  const list = [...offs].sort((a, b) => a - b);
  const buf = reader.allocBuffer ? await reader.allocBuffer(len) : Buffer.alloc(len);
  let failed = 0, partial = 0, zeroBlocks = 0, bytes = 0, elapsed = 0;
  const failedAt = [];
  let bootSignature = false;
  for (let i = 0; i < list.length; i++) {
    if (signal && signal.aborted) throw abortError();
    const t0 = now();
    const got = await reader.rawRead(buf.subarray(0, len), list[i]);
    elapsed += Math.max(1, now() - t0);
    bytes += got;
    if (got === 0) { failed++; if (failedAt.length < 5) failedAt.push(list[i]); } else if (got < len) { partial++; if (failedAt.length < 5) failedAt.push(list[i]); }
    if (got === len && !buf.some((b) => b !== 0)) zeroBlocks++;
    if (list[i] === 0 && got >= 512 && buf[510] === 0x55 && buf[511] === 0xaa) bootSignature = true;
    if (onProgress) onProgress({ done: i + 1, total: list.length });
  }
  const bad = failed + partial;
  const mbps = bytes / MIB / (elapsed / 1000);
  let verdict = 'good';
  if (bad > 0) verdict = bad / list.length >= 0.05 ? 'failing' : 'doubtful';
  else if (mbps < 0.5) verdict = 'doubtful';
  return { verdict, checked: list.length, failed, partial, zeroBlocks, mbps: Math.round(mbps * 10) / 10, failedAt, bootSignature, looksBlank: zeroBlocks === list.length };
}

/** Plain-language lines for the screen. */
function describeHealth(h) {
  const lines = [];
  if (h.verdict === 'failing') lines.push(`Many of the places we tried to read (${h.failed + h.partial} of ${h.checked}) did not answer. This flash disk is probably failing. You can still try to erase and test it, but do not trust it with important files.`);
  else if (h.verdict === 'doubtful') lines.push(h.failed + h.partial > 0
    ? `A few places on the flash disk did not answer (${h.failed + h.partial} of ${h.checked}). It may be wearing out. Test it before trusting it.`
    : `It reads very slowly (about ${h.mbps} MB per second). That often means a worn flash disk. Test it before trusting it.`);
  else lines.push(`Every place we tried to read answered (${h.checked} spots, about ${h.mbps} MB per second). The chip itself seems to work.`);
  if (h.looksBlank) lines.push('The parts we looked at are completely empty, as if the drive was wiped.');
  return lines;
}

// -- the write-and-read test -------------------------------------------------------------------------------------

/** The bytes of block `index`: deterministic, different for every block, fast (AES keystream). */
function testBlock(seed, index, size = MIB) {
  const key = crypto.createHash('sha256').update(seed).digest();
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(index), 8);
  return crypto.createCipheriv('aes-256-ctr', key, iv).update(Buffer.alloc(size));
}

/**
 * Writes `blocks` unique blocks through `store` and reads them all back. Because every block is unique, a drive that
 * silently wraps (a fake-capacity flash disk) or loses data (worn cells) shows up as the first block that differs.
 * store: { write(index, buf), flush(), read(index) -> buf|null, between() } (between runs after all writes, to empty caches).
 */
async function capacityTest(store, { blocks, blockSize = MIB, seed = crypto.randomBytes(8).toString('hex'), signal, onProgress } = {}) {
  let written = 0;
  let writeError = null;
  for (let i = 0; i < blocks; i++) {
    if (signal && signal.aborted) throw abortError();
    try { await store.write(i, testBlock(seed, i, blockSize)); } catch (e) { writeError = e; break; }
    written++;
    if (onProgress && i % 8 === 0) onProgress({ phase: 'writing', done: i + 1, total: blocks });
  }
  try { await store.flush(); } catch (e) { writeError = writeError || e; }
  const cold = store.between ? await store.between() !== false : false;
  let good = 0, firstBad = -1, lastBad = -1, unreadable = 0;
  for (let i = 0; i < written; i++) {
    if (signal && signal.aborted) throw abortError();
    let got = null;
    try { got = await store.read(i); } catch { got = null; }
    if (got && got.length === blockSize && Buffer.compare(Buffer.from(got.buffer, got.byteOffset, got.length), testBlock(seed, i, blockSize)) === 0) good++;
    else { if (firstBad < 0) firstBad = i; lastBad = i; if (!got) unreadable++; }
    if (onProgress && i % 8 === 0) onProgress({ phase: 'reading', done: i + 1, total: written });
  }
  return { blocks, written, good, firstBad, lastBad, unreadable, writeError: writeError ? writeError.message : '', cold, blockSize, passed: !writeError && written === blocks && good === blocks };
}

/** A store of 1 MiB blocks inside files in `dir` (256 blocks per file, so FAT32's 4 GB limit is never hit). */
function fileStore(dir, { blockSize = MIB, perFile = 256, between } = {}) {
  const names = new Set();
  const nameOf = (i) => path.join(dir, `yorecover-test-${String(Math.floor(i / perFile)).padStart(4, '0')}.bin`);
  let fh = null, cur = null;
  const open = async (i, flag) => {
    const n = nameOf(i);
    if (cur !== n) { if (fh) await fh.close(); fh = await fsp.open(n, flag); cur = n; names.add(n); }
    return fh;
  };
  return {
    names,
    async write(i, buf) {
      const f = await open(i, i % perFile === 0 ? 'w' : 'r+');
      let w = 0;
      while (w < buf.length) { const { bytesWritten } = await f.write(buf, w, buf.length - w, (i % perFile) * blockSize + w); w += bytesWritten; }
    },
    async flush() { if (fh) { await fh.sync(); await fh.close(); fh = null; cur = null; } },
    async read(i) {
      const f = await open(i, 'r');
      const b = Buffer.alloc(blockSize);
      const { bytesRead } = await f.read(b, 0, blockSize, (i % perFile) * blockSize);
      return bytesRead === blockSize ? b : null;
    },
    async between() { if (fh) { await fh.close(); fh = null; cur = null; } return between ? between() : false; },
    async cleanup() {
      if (fh) { await fh.close().catch(() => {}); fh = null; }
      for (const n of names) await fsp.unlink(n).catch(() => {});
    },
  };
}

/**
 * A fake-capacity drive keeps only R real bytes and either wraps around (block i lands on block i - R, so blocks
 * 0..N-R-1 are overwritten) or throws away what is past R. Both leave ONE unbroken run of bad blocks and exactly R good
 * ones. A worn drive scatters its bad blocks instead. So: one unbroken run of bad blocks after a full write means
 * "fake", and the number of good blocks is the real size. Needs a full-drive (thorough) test to mean anything.
 */
function estimateRealSize(t) {
  if (!t || t.passed || t.writeError || t.written !== t.blocks || t.blocks < 32 || t.good < 8 || t.firstBad < 0) return null;
  const bad = t.written - t.good;
  if (t.lastBad - t.firstBad + 1 !== bad) return null;         // scattered: wear, not fake capacity
  if (bad < Math.max(8, t.blocks * 0.03)) return null;          // a few bad blocks are wear, whatever their position
  return { realBytes: t.good * t.blockSize, testedBytes: t.written * t.blockSize };
}

/** Plain-language result of the test. */
function describeTest(t, mode) {
  const mb = (n) => (n * t.blockSize / MIB).toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (t.passed) {
    return { ok: true, lines: [`The flash disk stored and returned ${mb(t.blocks)} MB of test data correctly.`]
      .concat(t.cold ? [] : ['The computer may have answered part of the read-back from its own memory, so this is a good sign but not a complete proof.'])
      .concat(mode === 'quick' ? ['This was the quick test. Run the thorough test (it fills the whole drive) before trusting it with important work.'] : []) };
  }
  if (t.writeError && t.written < t.blocks) {
    return { ok: false, lines: [`The flash disk stopped accepting data after about ${mb(t.written)} MB (${t.writeError}). It is faulty. Replace it.`] };
  }
  const fake = mode === 'thorough' ? estimateRealSize(t) : null;
  if (fake) {
    const gb = (n) => (n / 1e9).toLocaleString('en-US', { maximumFractionDigits: 1 });
    return { ok: false, fake, lines: [`This drive is a fake-capacity drive. It claims more space than it has: only about ${gb(fake.realBytes)} GB (of the ${gb(fake.testedBytes)} GB tested) stored data correctly, and the rest silently overwrote it.`, 'It still works for the real space. You can set it up again using only that real size, so nothing is lost silently. Never store the only copy of something important on it.'] };
  }
  if (t.firstBad >= 0) {
    return { ok: false, lines: [`The data written to the flash disk did not come back correctly, starting about ${mb(t.firstBad)} MB in. Only ${mb(t.good)} of ${mb(t.written)} MB tested came back right.`, 'It is either worn out or a fake with less real space than it claims. Do not trust it with important files.'] };
  }
  return { ok: false, lines: ['The test could not finish. The flash disk may be faulty.'] };
}

// -- the repair ----------------------------------------------------------------------------------------------------

const realDeps = { runPs, runCmd, fileStore, capacityTest, mkdtemp: (p) => fsp.mkdtemp(p), rmdir: (p) => fsp.rmdir(p), statfs: (p) => fsp.statfs(p), exists: (p) => fsp.stat(p).then(() => true, () => false), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * Erases and sets up the target, then tests it. `target` comes from checkTarget(). Reports progress as
 * { stage, label, pct }. Resolves with { ok, mount, fs, health: { ok, lines }, steps }.
 * A failure after the erase started throws RepairFailed with `state` saying what condition the drive is left in.
 */
/** The size to set up for a drive found to be fake: a little under what stored data correctly, in whole MiB. */
function realSizeLimit(realBytes) {
  const lim = Math.floor((realBytes * 0.97) / MIB) * MIB;
  return lim >= 16 * MIB ? lim : 0;
}

async function repairDrive(target, { mode = 'quick', fs: fsWanted = 'exfat', limitBytes = 0, signal, onProgress } = {}, deps = realDeps) {
  if (limitBytes !== 0 && (!Number.isFinite(limitBytes) || limitBytes < 16 * MIB || limitBytes > target.size)) throw new RepairRefused('That size is not valid for this drive.');
  const fsName = chooseFs(target.size, fsWanted);
  const full = mode === 'thorough';
  const say = (stage, label, pct) => { if (onProgress) onProgress({ stage, label, pct }); };
  const steps = [];
  let erased = false;
  const fail = (e, what) => {
    throw new RepairFailed(explain(e, what), erased ? 'The drive was erased but not set up. Its contents are gone, and Windows may ask you to format it.' : 'Nothing was changed on the drive.');
  };
  let dir = null, cleanupMount = null, store = null;
  try {
    say('prepare', 'Erasing the old, damaged structure', 5);
    if (target.platform === 'win32') {
      try { await deps.runPs(winClearScript(target), 180000); } catch (e) { fail(e, 'Erasing the drive'); }
      erased = true; steps.push('Erased the old structure');
      say('format', full ? 'Formatting the whole drive (this checks every part and can take a long time)' : 'Setting up a fresh, empty drive', 20);
      let out;
      const formatMs = full ? 600000 + (target.size / (2 * MIB)) * 1000 : 600000;
      try { out = await deps.runPs(winFormatScript(target, { fsName, full, limitBytes }), Math.min(formatMs, 6 * 3600 * 1000)); } catch (e) { fail(e, 'Formatting the drive'); }
      const m = /LETTER=([A-Za-z])/.exec(out);
      if (!m) fail(new Error('Windows did not give the new drive a letter'), 'Setting up the drive');
      dir = `${m[1].toUpperCase()}:\\`;
      steps.push('Created a new ' + (fsName === 'fat32' ? 'FAT32' : 'exFAT') + ' volume');
      for (let i = 0; i < 20 && !(await deps.exists(dir)); i++) await deps.sleep(500);
    } else {
      const mountDir = await deps.mkdtemp(path.join(os.tmpdir(), 'yorecover-mnt-'));
      cleanupMount = mountDir;
      const plan = linuxPlan(target, { fsName, mountDir, limitBytes });
      let n = 0;
      for (const c of plan.cmds) {
        say(c.id, { unmount: 'Releasing the drive', wipe: 'Erasing the old, damaged structure', partition: 'Creating the new partition', settle: 'Waiting for the system', reread: 'Waiting for the system', format: 'Setting up a fresh, empty drive', mount: 'Opening the new drive' }[c.id] || c.id, 5 + Math.round((n++ / plan.cmds.length) * 30));
        try { await deps.runCmd(c.cmd[0], c.cmd.slice(1), 600000); } catch (e) { if (!c.ignoreFail) fail(e, { wipe: 'Erasing the drive', partition: 'Creating the partition', format: 'Formatting the drive', mount: 'Opening the new drive' }[c.id] || 'A step'); }
        if (c.id === 'wipe') { erased = true; steps.push('Erased the old structure'); }
        if (c.id === 'format') steps.push('Created a new ' + (fsName === 'fat32' ? 'FAT32' : 'exFAT') + ' volume');
      }
      dir = mountDir;
      cleanupMount = { mountDir, unmount: plan.unmount, remount: plan.remount };
    }

    // The write-and-read test
    say('test', 'Testing that the drive stores data correctly', 40);
    let free = 0;
    try { const st = await deps.statfs(dir); free = st.bavail * st.bsize; } catch { /* the test below reports it */ }
    const wantBytes = full ? Math.max(0, free - Math.max(16 * MIB, free * 0.02)) : Math.min(128 * MIB, free * 0.5);
    const blocks = Math.max(1, Math.floor(wantBytes / MIB));
    const between = async () => {
      try {
        if (target.platform === 'win32') {
          await deps.runPs(winCycleScript(target), 120000);
          for (let i = 0; i < 40 && !(await deps.exists(dir)); i++) await deps.sleep(500);
          return await deps.exists(dir);
        }
        for (const c of cleanupMount.remount) await deps.runCmd(c.cmd[0], c.cmd.slice(1), 120000);
        return true;
      } catch { return false; }
    };
    store = deps.fileStore(dir, { between });
    let test;
    try {
      test = await deps.capacityTest(store, {
        blocks, signal,
        onProgress: (p) => say('test', p.phase === 'writing' ? 'Writing test data to the drive' : 'Reading the test data back', 40 + Math.round(((p.phase === 'writing' ? 0 : 0.5) + 0.5 * p.done / Math.max(1, p.total)) * 55)),
      });
    } finally {
      await store.cleanup().catch(() => {});
    }
    steps.push('Tested the drive with ' + blocks + ' MB of data');
    say('done', 'Finished', 100);
    const health = describeTest(test, mode);
    return { ok: health.ok, mount: target.platform === 'win32' ? dir : '', fs: fsName, mode, health, test, steps, fake: health.fake || null, limited: limitBytes || 0 };
  } finally {
    if (cleanupMount && typeof cleanupMount === 'object') {
      await deps.runCmd(cleanupMount.unmount[0], cleanupMount.unmount.slice(1), 60000).catch(() => {});
      await deps.rmdir(cleanupMount.mountDir).catch(() => {});
    } else if (typeof cleanupMount === 'string') {
      await deps.rmdir(cleanupMount).catch(() => {});
    }
  }
}

module.exports = {
  RepairRefused, RepairFailed, SIZE_SLACK, sizeMatches, winGuard, psq, runCmd, runPs, checkTarget, chooseFs, winDiskNumber, winClearScript, winFormatScript, winCycleScript, linuxPlan, partPath,
  estimateRealSize, realSizeLimit, healthCheck, describeHealth, testBlock, capacityTest, fileStore, describeTest, repairDrive, explain, LABEL, MAX_SIZE,
};
