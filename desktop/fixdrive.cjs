'use strict';
// "Fix without erasing": diagnoses a damaged boot sector or lost partition table and repairs it in place, so the
// files stay. The engine (public/js/engine/bootfix.js) only reads and works out what to write. This file opens the
// drive, re-checks the plan itself (the window never supplies bytes to write, only the id of a problem it was shown),
// writes through fixwrite.cjs (undo file first, read back, roll back on any failure) and checks the result.
// Everything that touches the drive goes through `open`, so tests run the whole flow on an ordinary file.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { AlignedReader } = require('./rawdisk.cjs');
const { applyWrites, undoWrites, FixWriteError } = require('./fixwrite.cjs');

class FixRefused extends Error {
  constructor(message) { super(message); this.name = 'FixRefused'; this.code = 'REFUSED'; }
}

let engine = null;
async function loadEngine(www) {
  if (!engine) engine = await import(pathToFileURL(path.join(www, 'js', 'engine', 'index.js')).href);
  return engine;
}

/** A source that always returns the full length asked for (the reader caps one read at a few MB). */
function sourceOf(E, reader) {
  return new E.CachedSource({
    size: reader.size,
    async read(off, len) {
      const parts = [];
      let got = 0;
      while (got < len && off + got < reader.size) {
        const part = await reader.read(off + got, len - got);
        if (!part.length) break;
        parts.push(part); got += part.length;
      }
      if (parts.length === 1) return parts[0];
      const out = new Uint8Array(got);
      let p = 0;
      for (const x of parts) { out.set(x, p); p += x.length; }
      return out;
    },
  });
}

async function diagnoseOpen(E, target, open, opts) {
  const fh = await open(target.path, 'r');
  try {
    const reader = new AlignedReader(fh, target.size, target.sector);
    return await E.diagnoseBoot(sourceOf(E, reader), { sector: target.sector, onProgress: opts.onProgress, signal: opts.signal });
  } finally { await fh.close().catch(() => {}); }
}

/** What the window may see: titles and sizes, never the bytes. */
function publicView(E, d) {
  return {
    layout: d.layout,
    healthy: d.healthy,
    volumes: d.volumes.map((v) => ({ kind: v.kind, bytes: v.bytes, reachable: v.reachable, start: v.start })),
    issues: d.issues.map((i) => ({ id: i.id, title: i.title, detail: i.detail, sectors: i.writes.reduce((n, w) => n + w.data.length / (d.sector || 512), 0) })),
    lines: E.describeBootDiagnosis(d),
  };
}

async function diagnoseDrive(target, { www, open = fsp.open, onProgress, signal } = {}) {
  const E = await loadEngine(www);
  return publicView(E, await diagnoseOpen(E, target, open, { onProgress, signal }));
}

const undoIdOk = (id) => typeof id === 'string' && /^yorecover-undo-[0-9a-z-]+\.json$/.test(id);

/** Repairs one problem the person was shown. Returns { written, undoId, fixed, lines }. */
async function applyFix(target, issueId, { www, undoDir, open = fsp.open, onProgress, signal, now = () => new Date() } = {}) {
  const E = await loadEngine(www);
  const d = await diagnoseOpen(E, target, open, { onProgress, signal });
  const issue = d.issues.find((i) => i.id === issueId);
  if (!issue) throw new FixRefused('That problem is no longer found on the drive, so nothing was changed. Check the drive again.');
  await fsp.mkdir(undoDir, { recursive: true });
  const stamp = now().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const undoId = `yorecover-undo-${stamp}-${issue.id}.json`;
  let fh;
  try { fh = await open(target.path, 'r+'); } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') throw new FixWriteError(process.platform === 'win32'
      ? 'Windows refused to let YoRecover write to the drive. Close YoRecover, right-click it and choose Run as administrator, and close any File Explorer window showing this drive.'
      : 'Permission to write to the drive was refused. Start YoRecover with sudo.', 'PERMISSION');
    throw e;
  }
  let res;
  try {
    res = await applyWrites(fh, issue.writes, { undoPath: path.join(undoDir, undoId), sector: target.sector, size: target.size, device: target.path });
  } finally { await fh.close().catch(() => {}); }
  // Look again, the way the person's computer will: did the problem go away?
  const after = await diagnoseOpen(E, target, open, {});
  const fixed = !after.issues.some((i) => i.id === issue.id);
  return { written: res.written, undoId, fixed, after: publicView(E, after) };
}

async function undoFix(target, undoId, { undoDir, open = fsp.open, force = false } = {}) {
  if (!undoIdOk(undoId)) throw new FixRefused('That is not an undo file made by YoRecover.');
  const file = path.join(undoDir, undoId);
  let doc;
  try { doc = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { throw new FixRefused('The undo file could not be found. It is kept in YoRecover\'s data folder.'); }
  if (doc.device && doc.device !== target.path) throw new FixRefused('That undo belongs to a different drive.');
  const fh = await open(target.path, 'r+');
  try { return await undoWrites(fh, file, { force }); } finally { await fh.close().catch(() => {}); }
}

module.exports = { diagnoseDrive, applyFix, undoFix, undoIdOk, FixRefused, loadEngine, sourceOf };
