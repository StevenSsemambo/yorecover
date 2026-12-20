'use strict';
// YoRecover desktop: the same app as the web version, plus direct, read-only access to drives.
// The window only ever loads the bundled app (app://yorecover/). It cannot name a file path:
// drives come from the list made here, and save locations are chosen in native dialogs and handed
// back as opaque tokens.

const { app, BrowserWindow, Menu, dialog, ipcMain, protocol, session, shell } = require('electron');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');

const { listDrives, listPhones, isOnSourceDrive } = require('./drives.cjs');
const { AlignedReader, SliceReader, MAX_READ } = require('./rawdisk.cjs');
const { rescue, openCopyTarget, writeMapFile, FINISHED } = require('./rescue.cjs');
const { openUnique, OutFile } = require('./writer.cjs');
const repair = require('./repair.cjs');
const fixdrive = require('./fixdrive.cjs');
const shortcutfix = require('./shortcutfix.cjs');
const osfix = require('./osfix.cjs');
const triage = require('./triage.cjs');
const assess = require('./assess.cjs');

const ORIGIN = 'app://yorecover';
const WWW = path.join(__dirname, 'www');

if (process.platform === 'linux') app.commandLine.appendSwitch('no-sandbox'); // AppImage + root: the sandbox helper cannot run
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain; charset=utf-8',
};

let win = null;
let lastDrives = [];
const disks = new Map();      // id -> { reader, fh, drive|null, path }
const tokens = new Map();     // token -> { kind: 'folder'|'file'|'copy', path }
const writers = new Map();    // id -> { out: OutFile, used }
const usedNames = new Map();  // folder token -> Set of names used
let imaging = null;
let repairing = null;     // { ctrl } while a repair is running
let lastFake = null;      // { path, realBytes } when the last thorough test found a fake-capacity drive

const newId = () => crypto.randomBytes(8).toString('hex');

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    const url = event.senderFrame && event.senderFrame.url;
    if (!url || !url.startsWith(ORIGIN + '/')) return { __error: true, code: 'DENIED', message: 'Not allowed.' };
    try {
      return await fn(event, ...args);
    } catch (e) {
      return { __error: true, code: e.code || 'ERROR', name: e.name, message: e.message || String(e) };
    }
  });
}

function permissionHint(e) {
  if (e.code === 'PERMISSION' || e.code === 'EACCES' || e.code === 'EPERM') {
    return Object.assign(new Error(process.platform === 'win32'
      ? 'Windows refused access to the drive. Close YoRecover, then right-click it and choose Run as administrator.'
      : 'Permission to read the drive was refused. Start YoRecover with sudo, or add your user to the "disk" group.'), { code: 'PERMISSION' });
  }
  return e;
}

// -- drives ------------------------------------------------------------------------------------------------

// Every drive-list attempt is written here, so "Windows could not list the drives" can be explained afterwards.
const driveLogFile = () => path.join(app.getPath('userData'), 'drive-list.log');
function driveLog() {
  const file = driveLogFile();
  try { if (fs.statSync(file).size > 200 * 1024) fs.renameSync(file, file + '.old'); } catch { /* first run */ }
  const t0 = Date.now();
  try { fs.appendFileSync(file, `\n=== ${new Date().toISOString()} (${process.platform}, YoRecover ${app.getVersion()}) ===\n`); } catch { /* the log is a help, not a need */ }
  return (line) => { try { fs.appendFileSync(file, `+${String(Date.now() - t0).padStart(6)} ms  ${line}\n`); } catch { /* ignore */ } };
}
async function listDrivesLogged() {
  try { return await listDrives(process.platform, process.env, { log: driveLog() }); } catch (e) {
    if (e && e.code === 'LISTING') e.message += ` (What was tried is saved in ${driveLogFile()})`;
    throw e;
  }
}

handle('drives:list', async () => {
  lastDrives = await listDrivesLogged();
  return lastDrives.map((d) => ({ ...d, mountpoints: d.mountpoints.slice(), hardware: triage.classifyDrive(d) }));
});

// partId (optional): one partition of that drive, picked from the list made here. The window never names an offset.
handle('drive:open', async (_e, drivePath, partId) => {
  if (repairing) throw new Error('A drive repair is running. Wait for it to finish.');
  if (!lastDrives.length) lastDrives = await listDrivesLogged();
  const drive = lastDrives.find((d) => d.path === drivePath);
  if (!drive) throw Object.assign(new Error('That drive is no longer listed. Refresh the list.'), { code: 'GONE' });
  const part = partId == null ? null : (drive.partitions || []).find((p) => p.id === partId);
  if (partId != null && !part) throw Object.assign(new Error('That drive is no longer listed. Refresh the list.'), { code: 'GONE' });
  let fh;
  try { fh = await fsp.open(part && part.devicePath ? part.devicePath : drive.path, 'r'); } catch (e) { throw permissionHint(e); }
  let reader;
  try {
    if (part && part.devicePath) reader = new AlignedReader(fh, part.size, drive.sector);       // Linux: the partition is its own device
    else if (part) reader = new SliceReader(new AlignedReader(fh, drive.size, drive.sector), part.start, part.size);
    else reader = new AlignedReader(fh, drive.size, drive.sector);
    await reader.read(0, drive.sector);
  } catch (e) { await fh.close().catch(() => {}); throw permissionHint(e); }
  const id = newId();
  disks.set(id, { reader, fh, drive, path: part && part.devicePath ? part.devicePath : drive.path });
  const label = part ? [part.letter, part.label].filter(Boolean).join(' ') || 'Partition' : '';
  return { id, size: reader.size, sector: drive.sector, name: part ? `${label} on ${drive.name}` : drive.name, system: part ? !!part.system : drive.system, url: `${ORIGIN}/_disk/${id}` };
});

handle('phones:list', async () => listPhones());

handle('drive:bad', async (_e, id) => {
  const d = disks.get(id);
  return d ? d.reader.badSectors : 0;
});

handle('drive:close', async (_e, id) => {
  const d = disks.get(id);
  if (!d) return true;
  disks.delete(id);
  await d.fh.close().catch(() => {});
  return true;
});

handle('copy:open', async (_e, token) => {
  const t = tokens.get(token);
  if (!t || t.kind !== 'copy') throw new Error('Unknown disk copy.');
  const fh = await fsp.open(t.path, 'r');
  const st = await fh.stat();
  const reader = new AlignedReader(fh, st.size, 1);
  const id = newId();
  disks.set(id, { reader, fh, drive: null, path: t.path });
  return { id, size: reader.size, sector: 512, name: path.basename(t.path), system: false, url: `${ORIGIN}/_disk/${id}` };
});

handle('copy:map', async (_e, token) => {
  const t = tokens.get(token);
  if (!t || t.kind !== 'copy') throw new Error('Unknown disk copy.');
  try { return await fsp.readFile(t.path + '.map', 'utf8'); } catch { return null; }
});

// -- choosing where to save --------------------------------------------------------------------------------

function refuseSameDrive(dest, driveId) {
  const d = driveId && disks.get(driveId);
  if (d && d.drive && isOnSourceDrive(dest, d.drive)) {
    throw Object.assign(new Error('That location is on the drive you are recovering from. Choose a folder on a different drive, so the files being recovered are not overwritten.'), { code: 'SAME_DRIVE' });
  }
}

handle('pick:folder', async (_e, driveId) => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose where to save the recovered files', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const p = await fsp.realpath(r.filePaths[0]);
  refuseSameDrive(p, driveId);
  const token = newId();
  tokens.set(token, { kind: 'folder', path: p });
  usedNames.set(token, new Set());
  return { token, label: p };
});

handle('pick:file', async (_e, name, kind, driveId) => {
  const filters = kind === 'zip' ? [{ name: 'ZIP file', extensions: ['zip'] }]
    : kind === 'image' ? [{ name: 'Disk copy', extensions: ['img'] }] : [];
  const r = await dialog.showSaveDialog(win, { title: 'Save as', defaultPath: String(name || 'file'), filters });
  if (r.canceled || !r.filePath) return null;
  refuseSameDrive(path.dirname(r.filePath), driveId);
  const token = newId();
  tokens.set(token, { kind: 'file', path: r.filePath });
  return { token, label: path.basename(r.filePath) };
});

handle('write:open', async (_e, token, parts) => {
  const t = tokens.get(token);
  if (!t) throw new Error('Unknown save location.');
  const wid = newId();
  if (t.kind === 'folder') {
    const { fh, full, savedAs } = await openUnique(t.path, parts, usedNames.get(token));
    writers.set(wid, new OutFile(fh, full));
    return { wid, savedAs };
  }
  if (t.kind === 'file') {
    const fh = await fsp.open(t.path, 'w');
    writers.set(wid, new OutFile(fh, t.path));
    return { wid, savedAs: path.basename(t.path) };
  }
  throw new Error('Not a save location.');
});

const writer = (wid) => {
  const w = writers.get(wid);
  if (!w) throw new Error('The file is not open for writing.');
  return w;
};
handle('write:chunk', async (_e, wid, chunk) => {
  if (!(chunk instanceof Uint8Array)) throw new Error('Bad data.');
  await writer(wid).write(chunk);
  return true;
});
handle('write:close', async (_e, wid, mtimeMs) => { await writer(wid).close(mtimeMs); writers.delete(wid); return true; });
handle('write:abort', async (_e, wid) => {
  const w = writers.get(wid);
  if (w) { writers.delete(wid); await w.abort(); }
  return true;
});

// -- saving a copy of the whole drive ------------------------------------------------------------------------

handle('image:start', async (event, id) => {
  const d = disks.get(id);
  if (!d) throw new Error('The drive is not open.');
  if (imaging) throw new Error('A disk copy is already being made.');
  if (repairing) throw new Error('A drive repair is running. Wait for it to finish.');
  const r = await dialog.showSaveDialog(win, {
    title: 'Save a copy of the drive as (to continue an earlier copy, choose the same file again)',
    defaultPath: 'flash-disk-copy.img', filters: [{ name: 'Disk copy', extensions: ['img'] }],
  });
  if (r.canceled || !r.filePath) return null;
  refuseSameDrive(path.dirname(r.filePath), id);
  const size = d.reader.size;
  const imagePath = r.filePath;
  // A copy that was stopped earlier (its map and image are both here) continues; anything else starts fresh.
  const { out, map, resumed } = await openCopyTarget(fsp, imagePath, size);
  if (!resumed) {
    try {
      const st = await fsp.statfs(path.dirname(imagePath));
      if (st.bavail * st.bsize < size + 16 * 1024 * 1024) {
        await out.close().catch(() => {});
        await fsp.unlink(imagePath).catch(() => {});
        throw Object.assign(new Error('There is not enough free space for the copy. It needs ' + Math.ceil(size / 1e9) + ' GB.'), { code: 'NO_SPACE' });
      }
    } catch (e) { if (e.code === 'NO_SPACE') throw e; }
  }
  // Linux: read the drive without the kernel cache, so a bad sector does not take its healthy neighbours with it.
  const direct = d.drive && !(d.reader instanceof SliceReader) ? await AlignedReader.openDirect(fsp, d.path, size, d.reader.sector) : null;
  const source = direct || d.reader;
  const ctrl = new AbortController();
  imaging = ctrl;
  const command = 'YoRecover desktop, ' + d.path;
  let last = 0, stopped = false, failure = null;
  try {
    await rescue({
      source, out, map, sector: d.reader.sector, retries: 1, signal: ctrl.signal,
      saveMap: (m) => writeMapFile(fsp, imagePath, m, command),
      onProgress: (p) => {
        const now = Date.now();
        if (now - last > 200) { last = now; event.sender.send('image:progress', { ...p, resumed }); }
      },
    });
  } catch (e) {
    if (e && e.name === 'AbortError') stopped = true; else failure = e;
  }
  // Whatever happened, what was copied so far stays on disk, with its map, so the copy can be continued.
  await out.close().catch(() => {});
  if (direct) await direct.fh.close().catch(() => {});
  await writeMapFile(fsp, imagePath, map, command).catch(() => {});
  imaging = null;
  const token = newId();
  tokens.set(token, { kind: 'copy', path: imagePath });
  const unreadable = map.unreadable();
  const result = {
    token, label: path.basename(imagePath), bytes: map.total(FINISHED), total: size, unreadable, bad: Math.ceil(unreadable / d.reader.sector),
    resumed, stopped, complete: unreadable === 0, precise: !!direct,
  };
  if (failure) result.error = (permissionHint(failure).message || 'The drive stopped answering.');
  return result;
});

// -- making a drive work again (the only part of the app that writes to a drive) ----------------------------------
// The window can only name a drive it has already opened (by id). Before anything is erased the drive is listed again
// and checked against what the person was shown, the typed word is checked here too, and repair.cjs refuses anything
// that is not a removable flash disk or memory card.

const allowLoop = () => process.env.YORECOVER_ALLOW_LOOP === '1';
const repairBusy = () => (imaging ? 'A disk copy is being made. Wait for it to finish first.' : repairing ? 'A repair is already running.' : '');

function knownDrive(id) {
  const d = disks.get(id);
  if (!d || !d.drive) throw Object.assign(new Error('Only a drive can be repaired, not a disk copy.'), { code: 'REFUSED' });
  return d.drive;
}

handle('repair:info', async (_e, id) => {
  let drive;
  try { drive = knownDrive(id); } catch (e) { return { eligible: false, reason: e.message }; }
  try {
    const t = repair.checkTarget(drive, drive, { platform: process.platform, allowLoop: allowLoop() });
    const letters = (drive.mountpoints || []).filter((m) => /^[A-Za-z]:$/.test(m));
    return { eligible: true, name: t.name, size: t.size, letters, fat32: t.size <= 32e9 + 1e9, platform: process.platform };
  } catch (e) {
    if (e.code === 'REFUSED') return { eligible: false, reason: e.message };
    throw e;
  }
});

handle('repair:health', async (event, id) => {
  const drive = knownDrive(id);
  repair.checkTarget(drive, drive, { platform: process.platform, allowLoop: allowLoop() });
  let fh;
  try { fh = await fsp.open(drive.path, 'r'); } catch (e) { throw permissionHint(e); }
  try {
    const reader = new AlignedReader(fh, drive.size, drive.sector);
    const h = await repair.healthCheck(reader, { onProgress: (p) => event.sender.send('repair:progress', { stage: 'health', label: 'Checking the drive', pct: Math.round((p.done / p.total) * 100) }) });
    return { ...h, lines: repair.describeHealth(h), hardware: triage.combine(triage.classifyHealth(h), triage.classifyDrive(drive)) };
  } catch (e) { throw permissionHint(e); } finally { await fh.close().catch(() => {}); }
});

// -- assess this drive (read-only) -----------------------------------------------------------------------------
// Reads the drive in several ways and returns ONE verdict that decides which options the person is offered. It never
// writes. The OS-level checks (switches, letters, the shortcut virus) are added as evidence when they can be run.

let assessing = null;

async function softwareEvidence(id, target) {
  const out = { softwareIssues: [], virus: 0 };
  try { out.softwareIssues = (await osfix.diagnose(target)).issues.map((i) => i.title); } catch { /* not available here */ }
  if (process.platform === 'win32') {
    try {
      const layer = shortcutfix.winLayer();
      for (const root of await shortcutRoots(id)) { const r = await shortcutfix.scan(layer, root); out.virus += r.quarantine.length + r.unhide.length; }
    } catch { /* no drive letter, or not readable */ }
  }
  return out;
}

handle('assess:run', async (event, id) => {
  const drive = knownDrive(id);
  const target = repair.checkTarget(drive, drive, { platform: process.platform, allowLoop: allowLoop() });
  if (assessing) throw Object.assign(new Error('The drive is already being assessed.'), { code: 'REFUSED' });
  const ctrl = new AbortController();
  assessing = ctrl;
  let fh;
  try {
    try { fh = await fsp.open(drive.path, 'r'); } catch (e) { throw permissionHint(e); }
    const E = await fixdrive.loadEngine(WWW);
    const reader = new AlignedReader(fh, drive.size, drive.sector);
    const send = (pct, label) => event.sender.send('repair:progress', { stage: 'assess', label: label || 'Assessing the drive', pct });
    const ev = await assess.gather(reader, { E, fixdrive, target, signal: ctrl.signal, onProgress: (p) => send(p.pct, p.stage), extra: () => softwareEvidence(id, target) });
    return { verdict: assess.decide(ev), evidence: { reads: ev.reads, files: ev.structure.files || null, issues: ev.structure.issueIds || [], hits: ev.carve.hits, windows: ev.carve.windows } };
  } catch (e) { throw (e && e.name === 'AbortError') ? e : permissionHint(e); }
  finally { assessing = null; if (fh) await fh.close().catch(() => {}); }
});

handle('assess:cancel', async () => { if (assessing) assessing.abort(); return true; });

handle('repair:run', async (event, id, opts) => {
  const o = opts || {};
  if (o.confirm !== 'ERASE') throw Object.assign(new Error('Type ERASE to confirm.'), { code: 'REFUSED' });
  const known = knownDrive(id);
  const busy = repairBusy();
  const fresh = (await listDrivesLogged()).find((x) => x.path === known.path);
  const target = repair.checkTarget(known, fresh, { platform: process.platform, allowLoop: allowLoop(), busy });
  let mode = o.mode === 'thorough' ? 'thorough' : 'quick';
  // "Set up using only the real size": the window sends a flag, never a number. The size is the one measured by the last test.
  let limitBytes = 0;
  if (o.useRealSize) {
    if (!lastFake || lastFake.path !== known.path) throw Object.assign(new Error('The real size of this drive has not been measured. Run the thorough test first.'), { code: 'REFUSED' });
    limitBytes = repair.realSizeLimit(lastFake.realBytes);
    if (!limitBytes) throw Object.assign(new Error('Too little of this drive is real to be worth setting up.'), { code: 'REFUSED' });
    mode = 'thorough';
  }
  const fsName = repair.chooseFs(limitBytes || target.size, o.fs);
  const ctrl = new AbortController();
  repairing = { ctrl };
  // Let go of every handle we hold on this drive: the operating system will not erase a drive that is open.
  for (const [did, d] of [...disks]) {
    if (d.drive && d.drive.path === known.path) { disks.delete(did); await d.fh.close().catch(() => {}); }
  }
  try {
    const res = await repair.repairDrive(target, { mode, fs: fsName, limitBytes, signal: ctrl.signal, onProgress: (p) => event.sender.send('repair:progress', p) });
    lastFake = res.fake ? { path: known.path, realBytes: res.fake.realBytes } : null;
    return { ...res, name: target.name, hardware: triage.classifyTest(res.test) };
  } catch (e) {
    if (e.code === 'REPAIR_FAILED') throw Object.assign(new Error(e.message + ' ' + e.state), { code: e.code });   // say what condition the drive is in
    throw e;
  } finally {
    repairing = null;
    lastDrives = [];
  }
});

// -- fix without erasing -------------------------------------------------------------------------------------
// A damaged boot sector or lost partition table is repaired in place so the files stay. The window only names a
// problem it was shown; the bytes are worked out again here (fixdrive.cjs), saved to an undo file first, written,
// read back and rolled back on any failure. The same drive checks as the erase repair apply (never the system disk).

const undoDir = () => path.join(app.getPath('userData'), 'undo');

let lastFix = null;   // { id, drive } of the drive just repaired: its read handles are closed, but the person may press Undo

function fixDrive(id) {
  if (lastFix && lastFix.id === id && !disks.has(id)) return lastFix.drive;
  return knownDrive(id);
}

async function fixTarget(id) {
  const known = fixDrive(id);
  const fresh = (await listDrivesLogged()).find((x) => x.path === known.path);
  return repair.checkTarget(known, fresh, { platform: process.platform, allowLoop: allowLoop(), busy: repairBusy() });
}

handle('fix:diagnose', async (event, id) => {
  const target = await fixTarget(id);
  try {
    return await fixdrive.diagnoseDrive(target, { www: WWW, onProgress: (p) => event.sender.send('repair:progress', { stage: 'diagnose', label: 'Looking for a lost drive structure', pct: p && p.total ? Math.round((p.done / p.total) * 100) : 0 }) });
  } catch (e) { throw permissionHint(e); }
});

async function withExclusiveDrive(known, fn) {
  const ctrl = new AbortController();
  repairing = { ctrl };
  for (const [did, d] of [...disks]) {
    if (d.drive && d.drive.path === known.path) { disks.delete(did); await d.fh.close().catch(() => {}); }
  }
  try { return await fn(ctrl); } finally { repairing = null; lastDrives = []; }
}

handle('fix:apply', async (event, id, issueId) => {
  if (typeof issueId !== 'string') throw Object.assign(new Error('Choose a problem to fix.'), { code: 'REFUSED' });
  const target = await fixTarget(id);
  const known = knownDrive(id);
  const res = await withExclusiveDrive(known, (ctrl) => fixdrive.applyFix(target, issueId, { www: WWW, undoDir: undoDir(), signal: ctrl.signal }));
  lastFix = { id, drive: known };
  return res;
});

handle('fix:undo', async (_e, id, undoId, force) => {
  const target = await fixTarget(id);
  return withExclusiveDrive(fixDrive(id), () => fixdrive.undoFix(target, undoId, { undoDir: undoDir(), force: force === true }));
});

// -- "my files became shortcuts" (Windows) ----------------------------------------------------------------------
// Works on the drive letter's top folder only, through attrib and PowerShell. The plan is worked out here each time;
// fake shortcuts and hidden programs are moved into YoRecover-removed-viruses (renamed, never run), hidden folders are shown.

async function shortcutRoots(id) {
  if (process.platform !== 'win32') throw Object.assign(new Error('The shortcut virus fix is for Windows.'), { code: 'REFUSED' });
  await fixTarget(id);                                     // the same drive checks as the other repairs
  const letters = (fixDrive(id).mountpoints || []).filter((m) => /^[A-Za-z]:$/.test(m));
  if (!letters.length) throw Object.assign(new Error('This drive has no drive letter yet, so its folders cannot be checked. Unplug it and plug it in again.'), { code: 'REFUSED' });
  return letters.map(shortcutfix.rootFor);
}

handle('shortcut:scan', async (_e, id) => {
  const layer = shortcutfix.winLayer();
  const out = [];
  for (const root of await shortcutRoots(id)) out.push({ root, ...(await shortcutfix.scan(layer, root)) });
  return { drives: out.map((d) => ({ root: d.root, lines: d.lines, quarantine: d.quarantine.length, unhide: d.unhide.length })) };
});

handle('shortcut:fix', async (_e, id) => {
  const layer = shortcutfix.winLayer();
  const res = [];
  for (const root of await shortcutRoots(id)) { const r = await shortcutfix.fix(layer, root); res.push({ root, moved: r.moved, shown: r.shown, failed: r.failed }); }
  return { drives: res };
});

// -- drive switches and file-system repair, with the operating system's own tools (nothing is erased) -------------------
// Offline, read-only, no drive letter, and chkdsk / fsck. The Windows scripts repeat the drive checks themselves.

handle('os:diagnose', async (_e, id) => osfix.diagnose(await fixTarget(id)));

handle('os:fix', async (_e, id, issueId) => {
  if (typeof issueId !== 'string') throw Object.assign(new Error('Choose a problem to fix.'), { code: 'REFUSED' });
  const target = await fixTarget(id);
  const r = await withExclusiveDrive(knownDrive(id), () => osfix.applyQuick(target, issueId));
  return { fixed: r.fixed, remaining: r.after.issues.map((i) => i.title) };
});

handle('os:fscheck', async (_e, id, fix) => {
  const target = await fixTarget(id);
  if (fix !== true) return osfix.fsCheck(target, { fix: false });
  return withExclusiveDrive(knownDrive(id), () => osfix.fsCheck(target, { fix: true }));
});

handle('repair:cancel', async () => { if (repairing) repairing.ctrl.abort(); return true; });

handle('image:cancel', async () => { if (imaging) imaging.abort(); return true; });

// -- window and the bundled app -------------------------------------------------------------------------------

// The opened drive is served as ranged reads (HTTP Range) under the app's own address, so the page and its
// background worker can both read it with fetch(). Read-only: there is no way to write through this.
async function serveDisk(req, url) {
  const d = disks.get(url.pathname.slice('/_disk/'.length));
  const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') || '');
  if (!d || !m) return new Response('Bad request', { status: 400 });
  const a = Number(m[1]), want = Math.min(Number(m[2]) - a + 1, MAX_READ);
  if (!Number.isSafeInteger(a) || want <= 0 || a >= d.reader.size) return new Response('Out of range', { status: 416, headers: { 'content-range': `bytes */${d.reader.size}` } });
  try {
    const data = await d.reader.read(a, want);
    return new Response(data, { status: 206, headers: {
      'content-type': 'application/octet-stream', 'cache-control': 'no-store',
      'content-range': `bytes ${a}-${a + data.length - 1}/${d.reader.size}`,
    } });
  } catch (e) {
    return new Response(permissionHint(e).message, { status: e.code === 'PERMISSION' || e.code === 'EACCES' ? 403 : 500 });
  }
}

function serveApp() {
  protocol.handle('app', async (req) => {
    const url = new URL(req.url);
    if (url.host !== 'yorecover') return new Response('Not found', { status: 404 });
    if (url.pathname.startsWith('/_disk/')) return serveDisk(req, url);
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const full = path.normalize(path.join(WWW, rel));
    if (full !== WWW && !full.startsWith(WWW + path.sep)) return new Response('Not found', { status: 404 });
    try {
      const data = await fsp.readFile(full);
      return new Response(data, { headers: {
        'content-type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
        'content-security-policy': CSP,
        'x-content-type-options': 'nosniff',
      } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 820, minWidth: 420, minHeight: 600,
    title: 'YoRecover', backgroundColor: '#0e3b2e', show: false,
    icon: path.join(WWW, 'icons', 'icon-512.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(ORIGIN + '/')) e.preventDefault(); });
  win.on('closed', () => { win = null; });
  win.loadURL(ORIGIN + '/index.html');
}

// Reading a raw drive on Windows needs administrator rights. If we are not elevated, ask Windows (the usual
// "Do you want to allow this app" prompt) and start again with them. If it is declined we carry on, and the
// app explains what to do when a drive is opened.
function relaunchAsAdmin() {
  if (process.platform !== 'win32' || process.argv.includes('--elevated')) return false;
  const { execFileSync } = require('node:child_process');
  try { execFileSync('fltmc', [], { stdio: 'ignore', windowsHide: true }); return false; } catch { /* not elevated */ }
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  const q = (v) => "'" + String(v).replace(/'/g, "''") + "'";
  const script = `try { Start-Process -FilePath ${q(exe)} -ArgumentList '--elevated' -Verb RunAs -ErrorAction Stop; exit 0 } catch { exit 1 }`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true, timeout: 120000 });
    return true;
  } catch { return false; }
}

if (relaunchAsAdmin()) {
  app.exit(0);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    Menu.setApplicationMenu(null);
    serveApp();
    createWindow();
  });
  app.on('window-all-closed', async () => {
    for (const d of disks.values()) await d.fh.close().catch(() => {});
    app.quit();
  });
}
