'use strict';
// Quick fixes done with the operating system's own tools, none of which erase anything:
//   * "the drive is offline", "the drive is write-protected (read-only flag)", "the drive has no letter"
//   * checking and repairing the file system in place (chkdsk on Windows; fsck.vfat, fsck.exfat, ntfsfix, e2fsck on Linux)
// Like repair.cjs, the commands are built by pure functions, the Windows scripts repeat the "not the system disk, same
// size, USB/SD" checks themselves, and everything that runs goes through an injectable `ex` so tests run without a drive.

const repair = require('./repair.cjs');
const { winGuard, psq, winDiskNumber } = repair;

const SKIP_TYPES = /^(reserved|system|recovery|msr)$/i;
const MIN_VOLUME = 1024 * 1024;

const defaultEx = () => ({ ps: (s, t = 120000) => repair.runPs(s, t), cmd: (f, a, t = 3600000) => repair.runCmd(f, a, t) });

// -- Windows ---------------------------------------------------------------------------------------------------

function winStateScript(target) {
  const n = winDiskNumber(target.path);
  return [
    winGuard(target),
    `Write-Output ('OFFLINE=' + $d.IsOffline)`,
    `Write-Output ('READONLY=' + $d.IsReadOnly)`,
    `Get-Partition -DiskNumber ${n} -ErrorAction SilentlyContinue | ForEach-Object { Write-Output ('PART=' + $_.PartitionNumber + '|' + $(if ([int]$_.DriveLetter -gt 0) { [string]$_.DriveLetter } else { '' }) + '|' + $_.Type + '|' + $_.Size) }`,
  ].join('\n');
}

function parseWinState(out) {
  const st = { offline: false, readOnly: false, parts: [] };
  for (const line of String(out).split(/\r?\n/)) {
    let m;
    if ((m = /^OFFLINE=(True|False)/i.exec(line))) st.offline = /true/i.test(m[1]);
    else if ((m = /^READONLY=(True|False)/i.exec(line))) st.readOnly = /true/i.test(m[1]);
    else if ((m = /^PART=(\d+)\|([A-Za-z]?)\|([^|]*)\|(\d+)/.exec(line))) st.parts.push({ number: Number(m[1]), letter: m[2].toUpperCase(), type: m[3], size: Number(m[4]) });
  }
  return st;
}

function winFixScript(target, issue, state) {
  const n = winDiskNumber(target.path);
  const head = [winGuard(target)];
  if (issue.id === 'offline') return [...head, `Set-Disk -Number ${n} -IsOffline $false`, `if ((Get-Disk -Number ${n}).IsOffline) { throw 'Windows kept the disk offline.' }`, `Write-Output 'DONE'`].join('\n');
  if (issue.id === 'readonly') return [...head, `if ($d.IsOffline) { Set-Disk -Number ${n} -IsOffline $false }`, `Set-Disk -Number ${n} -IsReadOnly $false`, `if ((Get-Disk -Number ${n}).IsReadOnly) { throw 'The drive is still read-only. If it has a small lock switch, slide it to unlock and plug it in again.' }`, `Write-Output 'DONE'`].join('\n');
  const m = /^noletter-(\d+)$/.exec(issue.id);
  if (m) return [...head, `Add-PartitionAccessPath -DiskNumber ${n} -PartitionNumber ${Number(m[1])} -AssignDriveLetter`, `Write-Output 'DONE'`].join('\n');
  throw new Error('Unknown fix');
}

// -- Linux -----------------------------------------------------------------------------------------------------

const FS_TOOLS = {
  vfat: { scan: ['fsck.vfat', '-n'], fix: ['fsck.vfat', '-a'], fixOk: [0, 1], errors: [1, 2] },
  fat: { scan: ['fsck.vfat', '-n'], fix: ['fsck.vfat', '-a'], fixOk: [0, 1], errors: [1, 2] },
  exfat: { scan: ['fsck.exfat', '-n'], fix: ['fsck.exfat', '-p'], fixOk: [0, 1], errors: [1, 2] },
  ntfs: { scan: ['ntfsfix', '-n'], fix: ['ntfsfix', '-d'], fixOk: [0], errors: [1, 2] },
  ntfs3: { scan: ['ntfsfix', '-n'], fix: ['ntfsfix', '-d'], fixOk: [0], errors: [1, 2] },
  ext2: { scan: ['e2fsck', '-n', '-f'], fix: ['e2fsck', '-p', '-f'], fixOk: [0, 1, 2], errors: [4] },
  ext3: { scan: ['e2fsck', '-n', '-f'], fix: ['e2fsck', '-p', '-f'], fixOk: [0, 1, 2], errors: [4] },
  ext4: { scan: ['e2fsck', '-n', '-f'], fix: ['e2fsck', '-p', '-f'], fixOk: [0, 1, 2], errors: [4] },
};
const fsKey = (fs) => String(fs || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function linuxVolumes(target) {
  return (target.partitions || []).filter((p) => p.devicePath && /^\/dev\/(sd[a-z]{1,2}\d{1,2}|mmcblk\d{1,2}p\d{1,2}|loop\d{1,3}p\d{1,2})$/.test(p.devicePath));
}

// -- state and diagnosis ------------------------------------------------------------------------------------------

async function readState(target, ex = defaultEx()) {
  if (target.platform === 'win32') {
    const st = parseWinState(await ex.ps(winStateScript(target), 60000));
    return { platform: 'win32', ...st };
  }
  let ro = false;
  try { ro = String(await ex.cmd('blockdev', ['--getro', target.path], 15000)).trim() === '1'; } catch { /* unknown: assume writable */ }
  return { platform: 'linux', offline: false, readOnly: ro, parts: linuxVolumes(target).map((p) => ({ number: 0, letter: '', fs: p.fs || '', devicePath: p.devicePath, size: p.size || 0 })) };
}

/** Pure: what is wrong, from the state. Every item here can be fixed without erasing. */
function diagnoseState(state) {
  const issues = [];
  if (state.offline) issues.push({ id: 'offline', title: 'The drive is switched off in Windows (offline)', detail: 'Windows is keeping the drive disconnected, so it cannot be opened. Switching it back on changes nothing on the drive.' });
  if (state.readOnly) issues.push({ id: 'readonly', title: 'The drive is marked read-only', detail: 'It can be read but nothing can be saved or repaired. If it has a small lock switch, slide it to unlock first. Otherwise this software flag can be cleared.' });
  if (state.platform === 'win32') {
    for (const p of state.parts) {
      if (!p.letter && !SKIP_TYPES.test(p.type) && p.size >= MIN_VOLUME) issues.push({ id: `noletter-${p.number}`, title: `A partition has no drive letter (${(p.size / 1e9).toFixed(1)} GB)`, detail: 'Without a letter it does not show in File Explorer. Giving it one changes nothing on the drive.' });
    }
  }
  return issues;
}

async function diagnose(target, ex = defaultEx()) {
  const state = await readState(target, ex);
  const issues = diagnoseState(state);
  return { state, issues, volumes: state.parts.filter((p) => p.letter || p.devicePath).map((p) => p.letter ? `${p.letter}:` : p.devicePath) };
}

async function applyQuick(target, issueId, ex = defaultEx()) {
  const before = await readState(target, ex);
  const issue = diagnoseState(before).find((i) => i.id === issueId);
  if (!issue) throw Object.assign(new Error('That problem is no longer found on the drive, so nothing was changed.'), { code: 'REFUSED' });
  if (target.platform === 'win32') await ex.ps(winFixScript(target, issue, before), 60000);
  else if (issue.id === 'readonly') await ex.cmd('blockdev', ['--setrw', target.path], 15000);
  else throw Object.assign(new Error('This fix is for Windows.'), { code: 'REFUSED' });
  const after = await diagnose(target, ex);
  return { fixed: !after.issues.some((i) => i.id === issue.id), after };
}

// -- file-system check and repair ----------------------------------------------------------------------------------

function interpretWin(code, fix) {
  if (fix) return code === 0 || code === 1 ? { status: code === 1 ? 'fixed' : 'clean' } : { status: 'failed' };
  return code === 0 ? { status: 'clean' } : code === 1 || code === 3 ? { status: 'errors' } : { status: 'failed' };
}

/**
 * Checks every volume on the drive, and repairs what has errors when fix is true. The check never changes anything.
 * Returns [{ volume, status: clean|errors|fixed|failed|unsupported, line }].
 */
async function fsCheck(target, { fix = false } = {}, ex = defaultEx()) {
  const state = await readState(target, ex);
  const out = [];
  if (target.platform === 'win32') {
    if (state.offline) return [{ volume: target.name, status: 'failed', line: 'The drive is offline. Switch it on first (see the fixes above).' }];
    for (const p of state.parts.filter((x) => x.letter)) {
      const v = `${p.letter}:`;
      let code = 0;
      try { await ex.cmd('chkdsk.exe', fix ? [v, '/x'] : [v], 3600000); } catch (e) { code = typeof e.code === 'number' ? e.code : -1; if (code === -1) { out.push({ volume: v, status: 'failed', line: `${v} could not be checked: ${e.message}` }); continue; } }
      const r = interpretWin(code, fix);
      out.push({ volume: v, ...r, line: lineFor(v, r.status, fix) });
    }
    if (!out.length) out.push({ volume: target.name, status: 'unsupported', line: 'No partition with a drive letter was found. If a partition has no letter, give it one first.' });
    return out;
  }
  const vols = state.parts;
  if (!vols.length) return [{ volume: target.name, status: 'unsupported', line: 'No partitions were found on this drive. If the partition table was lost, try the fix that keeps your files first.' }];
  for (const p of vols) {
    const tool = FS_TOOLS[fsKey(p.fs)];
    if (!tool) { out.push({ volume: p.devicePath, status: 'unsupported', line: `${p.devicePath}: ${p.fs || 'an unknown file system'} cannot be checked here.` }); continue; }
    await ex.cmd('umount', [p.devicePath], 30000).catch(() => {});
    const argv = [...(fix ? tool.fix : tool.scan), p.devicePath];
    let code = 0;
    try { await ex.cmd(argv[0], argv.slice(1), 3600000); } catch (e) {
      if (e.code === 'ENOENT' || /not installed/.test(e.message)) { out.push({ volume: p.devicePath, status: 'failed', line: `${argv[0]} is not installed on this computer, so ${p.devicePath} cannot be checked.` }); continue; }
      code = typeof e.code === 'number' ? e.code : -1;
    }
    let status;
    if (fix) status = tool.fixOk.includes(code) ? (code === 0 ? 'clean' : 'fixed') : 'failed';
    else status = code === 0 ? 'clean' : tool.errors.includes(code) ? 'errors' : 'failed';
    out.push({ volume: p.devicePath, status, line: lineFor(p.devicePath, status, fix) });
  }
  return out;
}

function lineFor(v, status, fix) {
  switch (status) {
    case 'clean': return `${v}: no problems found.`;
    case 'errors': return `${v}: file-system errors were found. They can be repaired in place, and your files stay.`;
    case 'fixed': return `${v}: errors were found and repaired.`;
    default: return fix ? `${v}: the repair could not finish. The drive may be failing; copy your files off it now.` : `${v}: the check could not finish.`;
  }
}

module.exports = { winStateScript, parseWinState, winFixScript, diagnoseState, readState, diagnose, applyQuick, fsCheck, FS_TOOLS, linuxVolumes, interpretWin };
