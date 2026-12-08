'use strict';
// Finds the drives on this computer. The two normalize functions are pure (they take the tool's JSON),
// so they are tested with sample output; listDrives() runs the real tool.

const { execFile } = require('node:child_process');

const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const toBool = (v) => v === true || v === 1 || v === '1' || v === 'true';
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** Output of lsblk -J -b -o NAME,PATH,SIZE,MODEL,VENDOR,TRAN,RM,HOTPLUG,TYPE,MOUNTPOINTS,LOG-SEC,LABEL,FSTYPE */
function normalizeLinux(json, { allowLoop = false } = {}) {
  const out = [];
  const mounts = (d) => {
    const own = asArray(d.mountpoints).concat(asArray(d.mountpoint)).filter((m) => typeof m === 'string' && m);
    return own.concat(...asArray(d.children).map(mounts));
  };
  for (const d of asArray(json && json.blockdevices)) {
    const type = d.type;
    if (type !== 'disk' && !(allowLoop && type === 'loop')) continue;
    const size = num(d.size);
    if (size <= 0 || !d.path) continue;
    const mountpoints = [...new Set(mounts(d))];
    const removable = toBool(d.rm) || toBool(d.hotplug) || d.tran === 'usb';
    const model = [d.vendor, d.model].map((s) => (s || '').trim()).filter((s) => s && !/^0x/i.test(s)).join(' ');
    const isSys = (m) => m === '/' || m === '/boot' || m === '/boot/efi' || m === '[SWAP]';
    const partitions = [];
    for (const c of asArray(d.children)) {
      const psize = num(c.size);
      if (c.type !== 'part' || psize <= 0 || !c.path) continue;
      const pm = asArray(c.mountpoints).concat(asArray(c.mountpoint)).filter((m) => typeof m === 'string' && m);
      partitions.push({
        id: c.path, letter: pm.find((m) => m !== '[SWAP]') || '', label: String(c.label || '').trim(), fs: String(c.fstype || '').trim(),
        size: psize, start: 0, devicePath: c.path, system: pm.some(isSys), free: null,
      });
    }
    out.push({
      path: d.path,
      name: model || (type === 'loop' ? 'Disk image' : 'Unnamed drive'),
      size,
      sector: num(d['log-sec']) || 512,
      removable,
      usb: d.tran === 'usb',
      system: mountpoints.some(isSys),
      mountpoints,
      partitions,
    });
  }
  return sortDrives(out);
}

/** Output of the PowerShell script in WINDOWS_SCRIPT. */
function normalizeWindows(json, { systemDrive = 'C:' } = {}) {
  const out = [];
  const bad = asArray(json).find((d) => d && d.ScriptError);
  if (bad) throw Object.assign(new Error('Windows could not list the drives: ' + String(bad.ScriptError).replace(/\s+/g, ' ').trim().slice(0, 400)), { code: 'LISTING' });
  for (const d of asArray(json)) {
    const size = num(d.Size);
    const id = String(d.DeviceID || '');
    if (size <= 0 || !/^\\\\\.\\PHYSICALDRIVE\d+$/i.test(id)) continue;
    const letters = asArray(d.Letters).map((l) => String(l).toUpperCase()).filter((l) => /^[A-Z]:$/.test(l));
    const usb = String(d.InterfaceType || '').toUpperCase() === 'USB' || /^USBSTOR/i.test(String(d.PNPDeviceID || ''));
    const removable = usb || /removable/i.test(String(d.MediaType || ''));
    const path = id.replace(/physicaldrive/i, 'PhysicalDrive');
    const partitions = [];
    for (const p of asArray(d.Partitions)) {
      const psize = num(p.Size), start = num(p.Start);
      if (psize <= 0 || start < 0 || start + psize > size) continue;
      const letter = /^[A-Za-z]:$/.test(String(p.Letter || '')) ? String(p.Letter).toUpperCase() : '';
      partitions.push({
        id: `${path}#${num(p.Index)}`, letter, label: String(p.Label || '').trim(), fs: String(p.FS || '').trim(),
        size: psize, start, devicePath: null, system: letter === String(systemDrive).toUpperCase(),
        free: p.Free == null || p.Free === '' ? null : num(p.Free),
        ...(d.LabelError ? { fsUnknown: true } : {}),
      });
    }
    out.push({
      path,
      name: String(d.Model || '').trim() || 'Unnamed drive',
      size,
      sector: num(d.BytesPerSector) || 512,
      removable,
      usb,
      system: letters.includes(String(systemDrive).toUpperCase()),
      mountpoints: letters,
      partitions,
      ...(d.PartError ? { partitionsError: String(d.PartError).replace(/\s+/g, ' ').trim().slice(0, 300) } : {}),
    });
  }
  return sortDrives(out);
}

/**
 * Phones that are plugged in. Output of PHONES_SCRIPT: Windows "portable devices" (WPD). A phone shows up here
 * as a media device, not as a drive, which is exactly why a disk scan cannot read it. Drives and memory cards
 * also use this class, so only devices on the USB bus that are not USB storage are kept.
 */
function normalizePhones(json) {
  const seen = new Set(), out = [];
  for (const d of asArray(json)) {
    const name = String(d.FriendlyName || '').trim();
    const id = String(d.InstanceId || '');
    if (!name || !/^USB\\/i.test(id) || /^USBSTOR/i.test(id) || /^[A-Za-z]:\\?$/.test(name)) continue;
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ name });
  }
  return out;
}

const PHONES_SCRIPT = `
$ErrorActionPreference = 'Stop'
$out = Get-PnpDevice -PresentOnly | Where-Object { $_.Class -eq 'WPD' -or $_.Class -eq 'PortableDevices' } | Select-Object FriendlyName, InstanceId
ConvertTo-Json -InputObject @($out) -Depth 3 -Compress
`;

function sortDrives(list) {
  return list.sort((a, b) => (Number(b.removable) - Number(a.removable)) || a.path.localeCompare(b.path, undefined, { numeric: true }));
}

const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  $disks = @(Get-CimInstance Win32_DiskDrive -OperationTimeoutSec 20)
  $partErr = ''; $labelErr = ''
  $parts = @(); $logs = @(); $links = @()
  try { $parts = @(Get-CimInstance Win32_DiskPartition -OperationTimeoutSec 15) } catch { $partErr = [string]$_.Exception.Message }
  try { $links = @(Get-CimInstance Win32_LogicalDiskToPartition -OperationTimeoutSec 15) } catch { if (-not $partErr) { $partErr = [string]$_.Exception.Message } }
  try { $logs = @(Get-CimInstance Win32_LogicalDisk -OperationTimeoutSec 15) } catch { $labelErr = [string]$_.Exception.Message }
  $letterOf = @{}
  foreach ($k in $links) { $letterOf[[string]$k.Antecedent.DeviceID] = [string]$k.Dependent.DeviceID }
  $logOf = @{}
  foreach ($l in $logs) { $logOf[[string]$l.DeviceID] = $l }
  $out = @()
  foreach ($d in $disks) {
    $mine = @(); $letters = @()
    foreach ($p in $parts) {
      if ([string]$p.DiskIndex -ne [string]$d.Index) { continue }
      $letter = $letterOf[[string]$p.DeviceID]
      $label = $null; $fs = $null; $free = ''
      if ($letter) {
        $letters += $letter
        $l = $logOf[$letter]
        if ($l) { $label = $l.VolumeName; $fs = $l.FileSystem; $free = [string]$l.FreeSpace }
      }
      $mine += [pscustomobject]@{ Index = $p.Index; Start = [string]$p.StartingOffset; Size = [string]$p.Size; Letter = $letter; Label = $label; FS = $fs; Free = $free }
    }
    $out += [pscustomobject]@{
      DeviceID = $d.DeviceID; Model = $d.Model; Size = [string]$d.Size; BytesPerSector = $d.BytesPerSector;
      MediaType = $d.MediaType; InterfaceType = $d.InterfaceType; PNPDeviceID = $d.PNPDeviceID;
      Letters = @($letters); Partitions = @($mine); PartError = $partErr; LabelError = $labelErr
    }
  }
  ConvertTo-Json -InputObject @($out) -Depth 5 -Compress
} catch {
  ConvertTo-Json -InputObject @([pscustomobject]@{ ScriptError = ([string]$_.Exception.Message + ' ' + [string]$_.InvocationInfo.PositionMessage) }) -Compress
}
`;

function run(cmd, args, timeout = 70000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        // The default message repeats the whole command line. Say what happened instead.
        const detail = String(stderr || '').replace(/#< CLIXML[\s\S]*$/, '').replace(/\s+/g, ' ').trim().slice(0, 400);
        const why = err.killed ? 'it took too long' : err.code === 'ENOENT' ? 'it was not found' : err.code != null ? `exit code ${err.code}` : 'it failed';
        const e = new Error(`${cmd} did not finish (${why})` + (detail ? ': ' + detail : ''));
        e.code = err.code; e.stderr = stderr;
        reject(e);
      } else resolve(stdout);
    });
  });
}

async function listDrives(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const stdout = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT]);
    const text = stdout.trim().replace(/^﻿/, '');
    return normalizeWindows(text ? JSON.parse(text) : [], { systemDrive: env.SystemDrive || 'C:' });
  }
  if (platform === 'linux') {
    const stdout = await run('lsblk', ['-J', '-b', '-o', 'NAME,PATH,SIZE,MODEL,VENDOR,TRAN,RM,HOTPLUG,TYPE,MOUNTPOINTS,LOG-SEC,LABEL,FSTYPE']);
    return normalizeLinux(JSON.parse(stdout), { allowLoop: env.YORECOVER_ALLOW_LOOP === '1' });
  }
  throw Object.assign(new Error('Reading drives directly is supported on Windows and Linux. On a Mac, make a disk copy with dd and open it in the app.'), { code: 'UNSUPPORTED' });
}

async function listPhones(platform = process.platform) {
  if (platform !== 'win32') return [];                 // best effort: only Windows tells us what is plugged in
  try {
    const stdout = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PHONES_SCRIPT], 30000);
    const text = stdout.trim().replace(/^\uFEFF/, '');
    return normalizePhones(text ? JSON.parse(text) : []);
  } catch { return []; }
}

/** True when `dest` is on one of the source drive's own volumes (saving there would overwrite what we recover). */
function isOnSourceDrive(dest, drive, platform = process.platform) {
  const win = platform === 'win32';
  const norm = (p) => (win ? p.replace(/\//g, '\\').toLowerCase() : p);
  const d = norm(dest);
  for (const mpRaw of drive.mountpoints || []) {
    if (!win && mpRaw === '/') continue;           // the system disk: the warning is shown instead
    if (win && drive.system && mpRaw.toUpperCase() === 'C:') continue;
    const mp = norm(mpRaw);
    if (win) { if (d.startsWith(mp + '\\') || d === mp) return true; }
    else if (d === mp || d.startsWith(mp.endsWith('/') ? mp : mp + '/')) return true;
  }
  return false;
}

module.exports = { normalizeLinux, normalizeWindows, normalizePhones, listDrives, listPhones, isOnSourceDrive, WINDOWS_SCRIPT, PHONES_SCRIPT };
