'use strict';
// "My files became shortcuts": a common flash-disk virus hides every folder on the drive and leaves fake shortcuts
// (.lnk files) in their place that start the virus. The files are almost always still there, only hidden.
// This finds the fake shortcuts and hidden program files in the drive's top folder, MOVES them into a folder named
// YoRecover-removed-viruses (renamed so they can never be run by mistake), and makes the hidden folders and files
// visible again. Nothing is ever opened or run, and nothing is permanently deleted.
// All logic works on a small "file layer" (list, readHead, setVisible, move, mkdir), so it is tested in memory;
// winLayer() is the real one for Windows, built on attrib and PowerShell with no shell string building.

const path = require('node:path');
const { execFile } = require('node:child_process');

const QUARANTINE = 'YoRecover-removed-viruses';
const A = { READONLY: 1, HIDDEN: 2, SYSTEM: 4, DIR: 16 };
const PROGRAM = new Set(['.exe', '.scr', '.pif', '.com', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.bat', '.cmd', '.hta', '.cpl']);
const KEEP_HIDDEN = new Set(['system volume information', '$recycle.bin', 'recycler', 'recycled', 'found.000', 'desktop.ini', 'thumbs.db', '.trashes', '.spotlight-v100', '.fseventsd', 'config.msi', 'msdownld.tmp', quarantineLower()]);
// What a fake shortcut points at: a command interpreter or script host, not a file or folder.
const BAD_TARGET = [/cmd(\.exe)?\b/i, /wscript/i, /cscript/i, /powershell/i, /mshta/i, /rundll32/i, /%cd%/i, /\.vbs\b/i, /\.vbe\b/i, /\.bat\b/i, /\.hta\b/i, /\bstart\s+/i];
const EXE = /\.exe\b/i;       // alone it proves nothing (a person may link to their own program); with a folder's name it does

function quarantineLower() { return QUARANTINE.toLowerCase(); }
const ext = (n) => path.extname(n).toLowerCase();
const lower = (n) => n.toLowerCase();

/** True if a shortcut's bytes show it launching something rather than opening a file or folder. */
function lnkLooksFake(bytes, { folderNamed = false } = {}) {
  const buf = Buffer.from(bytes);
  const text = `${buf.toString('latin1')}\n${buf.toString('utf16le')}\n${buf.subarray(1).toString('utf16le')}`.replace(/\0/g, '');
  return BAD_TARGET.some((re) => re.test(text)) || (folderNamed && EXE.test(text));
}

/**
 * Decides what to do from the top-level entries of the drive. `heads` maps a shortcut's name to its first bytes.
 * Pure: returns { unhide, quarantine, notes } where each item is { name, why }.
 */
function analyse(entries, heads = {}) {
  const unhide = [], quarantine = [], notes = [];
  const folders = new Set(entries.filter((e) => e.attrs & A.DIR).map((e) => lower(e.name)));
  const hiddenFolders = new Set(entries.filter((e) => (e.attrs & A.DIR) && (e.attrs & A.HIDDEN)).map((e) => lower(e.name)));
  for (const e of entries) {
    const n = lower(e.name);
    if (n === quarantineLower()) continue;
    const isDir = !!(e.attrs & A.DIR);
    const hidden = !!(e.attrs & (A.HIDDEN | A.SYSTEM));
    const x = ext(e.name);
    if (!isDir && n === 'autorun.inf') { quarantine.push({ name: e.name, why: 'autorun.inf starts programs when the drive is plugged in' }); continue; }
    if (!isDir && x === '.lnk') {
      const base = lower(path.basename(e.name, '.lnk'));
      const fake = heads[e.name] ? lnkLooksFake(heads[e.name], { folderNamed: folders.has(base) }) : false;
      if (fake) quarantine.push({ name: e.name, why: hiddenFolders.has(base) || folders.has(base) ? 'a fake shortcut standing in for the folder of the same name' : 'a shortcut that launches a program instead of opening a file' });
      continue;                                              // a shortcut that points at a normal file or folder is the person's own
    }
    if (!isDir && PROGRAM.has(x)) {
      const disguised = folders.has(lower(path.basename(e.name, x)));
      if (hidden) quarantine.push({ name: e.name, why: 'a hidden program file in the top folder of a flash disk' });
      else if (disguised) quarantine.push({ name: e.name, why: 'a program with the same name as a folder, a common way these viruses spread' });
      continue;                                              // other visible programs may be the person's own portable apps
    }
    if (hidden && !KEEP_HIDDEN.has(n)) unhide.push({ name: e.name, why: isDir ? 'a folder hidden on the drive' : 'a file hidden on the drive' });
  }
  if (!unhide.length && !quarantine.length) notes.push('Nothing here looks like the shortcut virus: no hidden folders, no fake shortcuts and no hidden programs in the top folder.');
  return { unhide, quarantine, notes };
}

function plainLines(plan) {
  const out = [];
  if (plan.quarantine.length) out.push(`${plan.quarantine.length} suspicious item${plan.quarantine.length === 1 ? '' : 's'} will be moved into a folder named ${QUARANTINE} and made harmless (they are never run): ${plan.quarantine.map((q) => q.name).slice(0, 6).join(', ')}${plan.quarantine.length > 6 ? ', …' : ''}.`);
  if (plan.unhide.length) out.push(`${plan.unhide.length} hidden folder${plan.unhide.length === 1 ? '' : 's'} and file${plan.unhide.length === 1 ? '' : 's'} will be shown again: ${plan.unhide.map((q) => q.name).slice(0, 8).join(', ')}${plan.unhide.length > 8 ? ', …' : ''}.`);
  for (const n of plan.notes) out.push(n);
  return out;
}

async function scan(layer, root) {
  const entries = await layer.list(root);
  const heads = {};
  for (const e of entries) if (!(e.attrs & A.DIR) && ext(e.name) === '.lnk' && e.size < 64 * 1024) heads[e.name] = await layer.readHead(path.win32.join(root, e.name), 64 * 1024);
  const plan = analyse(entries, heads);
  return { ...plan, lines: plainLines(plan) };
}

/** Applies a plan worked out here (never one supplied by the window). Returns counts of what was done. */
async function fix(layer, root) {
  const plan = await scan(layer, root);
  const done = { moved: 0, shown: 0, failed: [] };
  const w = (n) => path.win32.join(root, n);
  if (plan.quarantine.length) {
    const qdir = w(QUARANTINE);
    await layer.mkdir(qdir);
    const existing = new Set((await layer.list(qdir)).map((e) => lower(e.name)));
    for (const q of plan.quarantine) {
      let target = `${q.name}.removed`, i = 1;
      while (existing.has(lower(target))) target = `${q.name}.removed${i++}`;
      existing.add(lower(target));
      try { await layer.setVisible(w(q.name)); await layer.move(w(q.name), path.win32.join(qdir, target)); done.moved++; } catch (e) { done.failed.push(`${q.name}: ${e.message}`); }
    }
  }
  for (const u of plan.unhide) {
    try { await layer.setVisible(w(u.name)); done.shown++; } catch (e) { done.failed.push(`${u.name}: ${e.message}`); }
  }
  return { ...done, plan };
}

// -- the real thing, Windows only ---------------------------------------------------------------------------------

const run = (file, args, opts = {}) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 60000, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => (err ? reject(Object.assign(new Error((stderr || err.message).trim()), { code: err.code })) : resolve(stdout)));
});

/** Only a bare drive letter such as "E:" is accepted, so a path can never be steered somewhere else. */
function rootFor(letter) {
  if (!/^[A-Za-z]:$/.test(letter || '')) throw Object.assign(new Error('That is not a drive letter.'), { code: 'REFUSED' });
  return `${letter.toUpperCase()}\\`;
}

function winLayer() {
  const ps = (script, env) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { env: { ...process.env, ...env } });
  return {
    async list(dir) {
      const out = await ps("Get-ChildItem -LiteralPath $env:YR_DIR -Force -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}|{2}' -f [int]$_.Attributes, $(if ($_.PSIsContainer) { 0 } else { $_.Length }), $_.Name }", { YR_DIR: dir });
      return out.split(/\r?\n/).filter(Boolean).map((l) => { const [a, s, ...n] = l.split('|'); return { attrs: Number(a), size: Number(s), name: n.join('|') }; });
    },
    async readHead(file, n) {
      const out = await ps("$b = [System.IO.File]::ReadAllBytes($env:YR_FILE); [Convert]::ToBase64String($b, 0, [Math]::Min($b.Length, [int]$env:YR_N))", { YR_FILE: file, YR_N: String(n) });
      return Buffer.from(out.trim(), 'base64');
    },
    async setVisible(p) { await run('attrib.exe', ['-h', '-s', '-r', p]); },
    async move(from, to) { await ps('Move-Item -LiteralPath $env:YR_FROM -Destination $env:YR_TO -Force', { YR_FROM: from, YR_TO: to }); },
    async mkdir(p) { await ps('New-Item -ItemType Directory -Force -Path $env:YR_DIR | Out-Null', { YR_DIR: p }); },
  };
}

module.exports = { analyse, scan, fix, lnkLooksFake, plainLines, rootFor, winLayer, QUARANTINE, A };
