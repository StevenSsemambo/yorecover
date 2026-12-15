'use strict';
// Applies a repair plan (a few exact sector writes) to a drive, safely:
//   * the plan is validated first (aligned, small, inside the drive, no overlaps);
//   * the bytes about to be overwritten are saved to an undo file before anything is written;
//   * every write is flushed and read back, and if anything differs everything is put back as it was;
//   * undoWrites() puts the old bytes back later, but refuses if the drive has changed since the repair.
// It never decides what to write. The plan comes from the engine's diagnoseBoot().

const fsp = require('node:fs/promises');

const MAX_WRITES = 32;
const MAX_BYTES = 64 * 1024;

class FixWriteError extends Error {
  constructor(message, code = 'FIX_WRITE') { super(message); this.name = 'FixWriteError'; this.code = code; }
}

async function readExact(fh, offset, length) {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(buf, got, length - got, offset + got);
    if (bytesRead === 0) throw new FixWriteError(`Could not read ${length} bytes at ${offset} to keep a copy of them`);
    got += bytesRead;
  }
  return buf;
}
async function writeExact(fh, offset, data) {
  let w = 0;
  while (w < data.length) {
    const { bytesWritten } = await fh.write(data, w, data.length - w, offset + w);
    w += bytesWritten;
  }
}

/** Throws FixWriteError unless every write is safe to attempt. */
function validatePlan(writes, { sector = 512, size = Infinity } = {}) {
  if (!Array.isArray(writes) || !writes.length) throw new FixWriteError('There is nothing to write.');
  if (writes.length > MAX_WRITES) throw new FixWriteError('The repair plan is longer than expected, so it was not applied.');
  const spans = [];
  let total = 0;
  for (const w of writes) {
    const len = w && w.data ? w.data.length : 0;
    if (!Number.isSafeInteger(w && w.offset) || w.offset < 0 || w.offset % sector !== 0) throw new FixWriteError('A write is not on a sector boundary, so the plan was not applied.');
    if (!len || len % sector !== 0) throw new FixWriteError('A write is not a whole number of sectors, so the plan was not applied.');
    if (w.offset + len > size) throw new FixWriteError('A write would go past the end of the drive, so the plan was not applied.');
    total += len;
    spans.push([w.offset, w.offset + len]);
  }
  if (total > MAX_BYTES) throw new FixWriteError('The repair plan would change more than expected, so it was not applied.');
  spans.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < spans.length; i++) if (spans[i][0] < spans[i - 1][1]) throw new FixWriteError('Two writes overlap, so the plan was not applied.');
}

async function saveUndo(undoPath, doc) {
  await fsp.writeFile(undoPath + '.tmp', JSON.stringify(doc, null, 1));
  await fsp.rename(undoPath + '.tmp', undoPath);
}

/**
 * Applies `writes` ([{ offset, data, why }]) to the open, writable `fh`. Returns { undoPath, written }.
 * Everything is put back and an error thrown if any write cannot be confirmed by reading it back.
 */
async function applyWrites(fh, writes, { undoPath, sector = 512, size = Infinity, device = '' } = {}) {
  if (!undoPath) throw new FixWriteError('No place to keep the undo file, so nothing was written.');
  validatePlan(writes, { sector, size });
  const items = [];
  for (const w of writes) items.push({ offset: w.offset, why: w.why || '', old: await readExact(fh, w.offset, w.data.length), data: Buffer.from(w.data) });
  await saveUndo(undoPath, {
    format: 'yorecover-undo-1', device, createdAt: new Date().toISOString(), sector, size: Number.isFinite(size) ? size : 0,
    writes: items.map((i) => ({ offset: i.offset, why: i.why, old: i.old.toString('base64'), new: i.data.toString('base64') })),
  });
  const done = [];
  try {
    for (const i of items) {
      await writeExact(fh, i.offset, i.data);
      done.push(i);
      await fh.sync();
      if (!(await readExact(fh, i.offset, i.data.length)).equals(i.data)) throw new FixWriteError('The drive did not keep what was written. It may be failing or write-protected.', 'VERIFY');
    }
  } catch (e) {
    for (const i of done.reverse()) { try { await writeExact(fh, i.offset, i.old); await fh.sync(); } catch { /* best effort */ } }
    if (e instanceof FixWriteError) throw e;
    const m = String(e && e.message || e);
    throw new FixWriteError(/EACCES|EPERM|access is denied|operation not permitted/i.test(m)
      ? 'The drive refused the write. Close YoRecover, right-click it and choose Run as administrator (on Linux, use sudo). Nothing was changed.'
      : /EROFS|read.?only|write.?protect/i.test(m) ? 'The drive is write-protected, so nothing was changed.'
      : `The drive could not be written (${m.slice(0, 200)}). Everything was put back.`, 'WRITE');
  }
  return { undoPath, written: items.length };
}

/** Puts the bytes saved in an undo file back, unless the drive has changed since the repair (then `force` is needed). */
async function undoWrites(fh, undoPath, { force = false } = {}) {
  let doc;
  try { doc = JSON.parse(await fsp.readFile(undoPath, 'utf8')); } catch { throw new FixWriteError('The undo file could not be read.', 'UNDO'); }
  if (!doc || doc.format !== 'yorecover-undo-1' || !Array.isArray(doc.writes)) throw new FixWriteError('That is not a YoRecover undo file.', 'UNDO');
  const items = doc.writes.map((w) => ({ offset: w.offset, old: Buffer.from(w.old, 'base64'), data: Buffer.from(w.new, 'base64') }));
  validatePlan(items, { sector: doc.sector || 512, size: doc.size || Infinity });
  if (!force) {
    for (const i of items) {
      if (!(await readExact(fh, i.offset, i.data.length)).equals(i.data)) {
        throw new FixWriteError('The drive has changed since the repair (it has been written to again), so the undo was not applied. Undoing now could damage newer files.', 'CHANGED');
      }
    }
  }
  for (const i of items.reverse()) {
    await writeExact(fh, i.offset, i.old);
    await fh.sync();
    if (!(await readExact(fh, i.offset, i.old.length)).equals(i.old)) throw new FixWriteError('The undo could not be confirmed on the drive.', 'VERIFY');
  }
  return { restored: items.length };
}

module.exports = { applyWrites, undoWrites, validatePlan, FixWriteError, MAX_WRITES, MAX_BYTES };
