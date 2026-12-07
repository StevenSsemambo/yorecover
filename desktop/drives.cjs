'use strict';
// Finds the drives on this computer. The two normalize functions are pure (they take the tool's JSON),
// so they are tested with sample output; listDrives() runs the real tool.

const { execFile } = require('node:child_process');

const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const toBool = (v) => v === true || v === 1 || v === '1' || v === 'true';
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** Output of lsblk -J -b -o NAME,PATH,SIZE,MODEL,VENDOR,TRAN,RM,HOTPLUG,TYPE,MOUNTPOINTS,LOG-SEC */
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
    out.push({
      path: d.path,
      name: model || (type === 'loop' ? 'Disk image' : 'Unnamed drive'),
      size,
      sector: num(d['log-sec']) || 512,
      removable,
      usb: d.tran === 'usb',
      system: mountpoints.some((m) => m === '/' || m === '/boot' || m === '/boot/efi' || m === '[SWAP]'),
      mountpoints,
    });
  }
  return sortDrives(out);
}

/** Output of the PowerShell script in WINDOWS_SCRIPT. */
function normalizeWindows(json, { systemDrive = 'C:' } = {}) {
  const out = [];
  for (const d of asArray(json)) {
    const size = num(d.Size);
    const id = String(d.DeviceID || '');
    if (size <= 0 || !/^\\\\\.\\PHYSICALDRIVE\d+$/i.test(id)) continue;
    const letters = asArray(d.Letters).map((l) => String(l).toUpperCase()).filter((l) => /^[A-Z]:$/.test(l));
    const usb = String(d.InterfaceType || '').toUpperCase() === 'USB' || /^USBSTOR/i.test(String(d.PNPDeviceID || ''));
    const removable = usb || /removable/i.test(String(d.MediaType || ''));
    out.push({
      path: id.replace(/physicaldrive/i, 'PhysicalDrive'),
      name: String(d.Model || '').trim() || 'Unnamed drive',
      size,
      sector: num(d.BytesPerSector) || 512,
      removable,
      usb,
      system: letters.includes(String(systemDrive).toUpperCase()),
      mountpoints: letters,
    });
  }
  return sortDrives(out);
}

function sortDrives(list) {
  return list.sort((a, b) => (Number(b.removable) - Number(a.removable)) || a.path.localeCompare(b.path, undefined, { numeric: true }));
}

const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$out = foreach ($d in Get-CimInstance Win32_DiskDrive) {
  $letters = @()
  foreach ($p in (Get-CimAssociatedInstance -InputObject $d -ResultClassName Win32_DiskPartition)) {
    foreach ($l in (Get-CimAssociatedInstance -InputObject $p -ResultClassName Win32_LogicalDisk)) { $letters += $l.DeviceID }
  }
  [pscustomobject]@{
    DeviceID = $d.DeviceID; Model = $d.Model; Size = [string]$d.Size; BytesPerSector = $d.BytesPerSector
    MediaType = $d.MediaType; InterfaceType = $d.InterfaceType; PNPDeviceID = $d.PNPDeviceID; Letters = @($letters)
  }
}
ConvertTo-Json -InputObject @($out) -Depth 4 -Compress
`;

function run(cmd, args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); } else resolve(stdout);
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
    const stdout = await run('lsblk', ['-J', '-b', '-o', 'NAME,PATH,SIZE,MODEL,VENDOR,TRAN,RM,HOTPLUG,TYPE,MOUNTPOINTS,LOG-SEC']);
    return normalizeLinux(JSON.parse(stdout), { allowLoop: env.YORECOVER_ALLOW_LOOP === '1' });
  }
  throw Object.assign(new Error('Reading drives directly is supported on Windows and Linux. On a Mac, make a disk copy with dd and open it in the app.'), { code: 'UNSUPPORTED' });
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

module.exports = { normalizeLinux, normalizeWindows, listDrives, isOnSourceDrive, WINDOWS_SCRIPT };
