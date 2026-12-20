'use strict';
// "Assess this drive": read-only. Gathers evidence about a flash disk or memory card and turns it into ONE verdict that
// decides which options the person is offered. Nothing here ever writes to the drive.
//
//   gather(reader, deps)  -> evidence   (reads, structure, a sample of the data; injectable so tests need no drive)
//   decide(evidence)      -> verdict    (pure: the rules, tested on simulated evidence)
//
// Six internal verdicts, shown as three actions (recover / rebuild / stop) or "can't tell yet":
//   recover          data is probably there             -> recover first
//   recover-partial  data is there, with some bad areas -> recover what can be read, rebuild only with a warning
//   copy-only        data is there, the drive is worn   -> copy files off; do not rebuild a drive you cannot trust
//   rebuild          probably nothing left, drive reads fine -> rebuilding is reasonable (a full scan is still offered)
//   hardware         unreadable or failing, no data seen -> stop, with the evidence and what to try first
//   controller       reports no/tiny capacity           -> software cannot reach the memory
//   unsure           not enough evidence                -> a deeper scan decides
// Confidence is never "high" for hardware: without the drive's own error codes a bad port looks the same as a bad drive.

const crypto = require('node:crypto');
const triage = require('./triage.cjs');

const MIB = 1024 * 1024;
const STRONG_TYPES = ['jpg', 'png', 'gif', 'pdf', 'zip', 'ole', 'mp4', 'sqlite', 'ogg', 'mkv', 'tiff', 'rar', '7z'];   // headers long enough that a chance match is very unlikely
const MIN_HITS = 3;               // fewer recognisable file starts than this in the sample is noise, not evidence
const WORN_FRACTION = 0.05;       // as in the health check: 5% of places not answering is "failing"

// -- the rules -------------------------------------------------------------------------------------------------

const hasStructureFix = (s) => (s.issueIds || []).some((id) => id === 'boot-sector' || id === 'partition-table');

/** Pure. evidence -> { id, action, confidence, title, summary, reasons, offer: { primary, others, warnings }, steps } */
function decide(ev) {
  const r = ev.reads || null, s = ev.structure || {}, c = ev.carve || { hits: 0, windows: 0 };
  const files = (s.files && (s.files.live + s.files.deleted)) || 0;
  const reasons = [], warnings = [];
  const size = ev.drive && ev.drive.size;

  // 1. The drive reports no size, or a tiny one: the controller is not exposing the memory. (Small old sticks exist and
  //    work, so a tiny size only condemns the drive when no data is seen; see below.)
  const ctl = triage.classifyDrive({ removable: true, usb: true, size });
  const controller = () => build('controller', 'stop', size === 0 ? 'high' : 'medium', 'The drive does not show its memory to the computer', ctl.lines[0], [`The drive reports a size of ${size ? (size / MIB).toFixed(0) + ' MB' : 'zero'}.`], { primary: none(), others: [] }, ctl.steps, warnings);
  if (ctl && !size) return controller();

  if (!r || !r.checked) return build('unsure', 'unsure', 'low', 'The drive could not be assessed', 'The checks did not get far enough to say anything. Plug the drive in again, then try again.', ['No place on the drive could be tested.'], { primary: deep(), others: [] }, [], warnings);

  const checked = r.checked, bad = r.badPersistent;
  const badFrac = bad / checked;
  reasons.push(bad === 0 ? `All ${checked} places we tried to read answered${r.badTransient ? ` (${r.badTransient} needed a second try)` : ''}.` : `${bad} of ${checked} places did not answer, even after trying again.`);
  if (r.mbps) reasons.push(`Read speed about ${r.mbps} MB per second.`);
  if (r.cutOff) reasons.push('The drive stopped answering part-way through the check, as if it had disconnected.');
  if (r.unstable > 0) reasons.push(`${r.unstable} place${r.unstable === 1 ? '' : 's'} gave different data when read twice. A healthy drive always returns the same data.`);

  // What is there to save?
  if (files > 0) reasons.push(`${s.files.live} file${s.files.live === 1 ? '' : 's'} (and ${s.files.deleted} deleted ones) can be listed from the drive's own records.`);
  if (hasStructureFix(s)) reasons.push('The start-of-drive records are damaged but a drive structure was found behind them, so the files are likely still there.');
  if (c.hits >= MIN_HITS) reasons.push(`Parts of ${c.hits} files (photos, documents, videos…) were recognised in a sample of the drive.`);
  const dataEvidence = files > 0 || hasStructureFix(s) || c.hits >= MIN_HITS;
  const strongData = files > 0 || hasStructureFix(s);
  if (ctl && !dataEvidence) return controller();
  if (ctl) warnings.push(`The drive reports only ${(size / MIB).toFixed(0)} MB. If it is labelled larger, its controller is faulty and some of its memory cannot be reached.`);

  const softwareFixes = (s.softwareIssues || []).length > 0 || (s.virus || 0) > 0;
  if (softwareFixes) reasons.push(`Software problems that can be fixed without erasing: ${(s.softwareIssues || []).join('; ') || 'the shortcut virus'}.`);

  const worn = badFrac >= WORN_FRACTION || r.unstable > 0 || r.cutOff;
  const allFail = bad === checked;
  const limit = coverage(c, checked);

  // 2. Nothing can be read.
  if (allFail) return build('hardware', 'stop', 'medium', 'Nothing on this drive could be read', 'Every place we tried failed, even after trying again. That points to a dead controller, a broken connection inside the drive, or a bad port or reader.', reasons, { primary: none(), others: [tryAnyway()] }, triage.WHAT_TO_DO, warnings);

  // 3. Data is there.
  if (dataEvidence) {
    const fixFirst = softwareFixes || hasStructureFix(s);
    const primary = fixFirst ? fixKeep() : recover();
    if (worn) {
      warnings.push('This drive is wearing out or unreliable. Copy your files off first. Do not trust it with the only copy of anything, and do not rebuild it for important use.');
      return build('copy-only', 'recover', 'medium', 'Your files are probably there, but the drive is failing', 'Copy what can be read off it now. A rebuilt drive in this condition would not be trustworthy.', reasons, { primary, others: fixFirst ? [recover()] : [] }, [], warnings);
    }
    if (bad > 0) {
      warnings.push('Some areas of the drive cannot be read, so a few files may come back damaged or missing.');
      return build('recover-partial', 'recover', strongData ? 'medium' : 'low', 'Your files are probably there, but parts of the drive are unreadable', 'Recover what can be read. Rebuild the drive afterwards only if you accept it may be unreliable.', reasons, { primary, others: fixFirst ? [recover(), rebuild()] : [rebuild()] }, [], warnings);
    }
    return build('recover', 'recover', strongData ? 'high' : 'medium', 'Your files can probably be recovered', strongData ? 'The drive reads fine and the file records or the drive structure are still there.' : 'The drive reads fine, and file contents were recognised in it even though the folders cannot be listed.', reasons, { primary, others: fixFirst ? [recover(), rebuild()] : [rebuild()] }, [], warnings);
  }

  // 4. A failing drive and no sign of data in what we looked at.
  if (worn) return build('hardware', 'stop', 'low', 'This drive is failing, and no files were seen', 'Many places do not answer or give inconsistent data. Rebuilding will not make worn memory good again. A full scan is still worth trying if the files matter.', reasons, { primary: deep(), others: [tryAnyway()] }, triage.WHAT_TO_DO, warnings);

  // 5. The drive reads fine, but no data was seen.
  const blank = r.zeroBlocks === checked;
  const unknownData = r.nonZeroBlocks / checked >= 0.3 || (c.hits > 0 && c.hits < MIN_HITS);
  if (blank) { reasons.push('Every place we looked at is completely empty, as if the drive was wiped.'); return build('rebuild', 'rebuild', 'high', 'The drive is empty and healthy', 'Nothing is stored on it. Setting it up fresh is safe and will make it usable again.', reasons, { primary: rebuild(), others: [] }, [], warnings); }
  if (unknownData) return build('unsure', 'unsure', 'low', 'The drive holds data we could not identify', 'There is data on it, but not in a form we recognise from a quick look. A full scan can look properly before you decide.', reasons, { primary: deep(), others: [rebuild()] }, [], warnings);
  if (bad > 0) warnings.push('A few areas of the drive could not be read. A rebuilt drive may be unreliable.');
  reasons.push('No file records and no recognisable files were found in the parts we looked at.');
  return build('rebuild', 'rebuild', 'medium', 'Probably nothing is left to recover. The drive itself can be rebuilt', `The drive reads fine. ${limit} If the files matter, a full scan is the only way to be sure before erasing.`, reasons, { primary: rebuild(), others: [deep()] }, [], warnings);
}

const none = () => ({ id: 'none', label: '' });
const recover = () => ({ id: 'recover', label: 'Recover my files' });
const fixKeep = () => ({ id: 'fix-keep', label: 'Fix the drive and keep my files' });
const rebuild = () => ({ id: 'rebuild', label: 'I do not need the files: make the drive work again' });
const deep = () => ({ id: 'deep-scan', label: 'Run a full scan first' });
const tryAnyway = () => ({ id: 'try-anyway', label: 'Try anyway (not recommended)' });

function coverage(c, checked) {
  const mb = Math.round(((c.windows || 0) * (c.windowBytes || 0)) / MIB);
  return `We looked at about ${mb || checked} MB spread across the drive, not all of it.`;
}

function build(id, action, confidence, title, summary, reasons, offer, steps, warnings) {
  return { id, action, confidence, title, summary, reasons, offer: { ...offer, warnings }, steps };
}

// -- gathering evidence (read-only) ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abortError = () => Object.assign(new Error('Stopped'), { name: 'AbortError' });
const sha = (b) => crypto.createHash('sha1').update(b).digest('hex');

/** Reads spots across the whole drive, retries failures, looks for drops and for reads that change. */
async function surveyReads(reader, { samples = 160, chunk = MIB, signal, onProgress, retries = 2, wait = 60, stabilityChecks = 8 } = {}) {
  const sector = reader.sector || 512, size = reader.size;
  const len = Math.max(sector, Math.min(chunk, size) - (Math.min(chunk, size) % sector));
  const offs = new Set([0, Math.max(0, size - len - ((size - len) % sector))]);
  for (let i = 1; i < samples - 1; i++) offs.add(Math.floor((size - len) * (i / (samples - 1)) / sector) * sector);
  const list = [...offs].sort((a, b) => a - b);
  const buf = reader.allocBuffer ? await reader.allocBuffer(len) : Buffer.alloc(len);
  const attempt = async (off) => { try { return await reader.rawRead(buf.subarray(0, len), off); } catch { return 0; } };
  const hashes = new Map();
  let zero = 0, nonZero = 0, bytes = 0, elapsed = 0;
  const first = [];                                          // bytes read at each offset on the first pass
  for (let i = 0; i < list.length; i++) {
    if (signal && signal.aborted) throw abortError();
    const t0 = Date.now();
    const got = await attempt(list[i]);
    elapsed += Math.max(1, Date.now() - t0);
    first.push(got); bytes += got;
    if (got === len) { if (buf.some((b) => b !== 0)) nonZero++; else zero++; hashes.set(list[i], sha(buf.subarray(0, len))); }
    if (onProgress) onProgress({ done: i + 1, total: list.length + 1 });
  }
  // A drive that answered, then stopped answering to everything after some point, dropped off the bus mid-check.
  const firstFail = first.findIndex((g) => g < len);
  const cutOff = firstFail > 0 && first.length - firstFail >= 8 && first.slice(firstFail).every((g) => g === 0);
  // Try the failures again: a place that answers the second time was a hiccup, not damage.
  let transient = 0, persistent = 0;
  const failIdx = first.map((g, i) => (g < len ? i : -1)).filter((i) => i >= 0);
  for (const i of failIdx.slice(0, 60)) {
    let fixed = false;
    for (let t = 0; t < retries && !fixed; t++) { await sleep(wait); fixed = (await attempt(list[i])) === len; }
    if (fixed) transient++; else persistent++;
  }
  persistent += Math.max(0, failIdx.length - 60);
  // A healthy drive gives the same bytes every time.
  let unstable = 0, checkedTwice = 0;
  const again = [...hashes.keys()].filter((_, i, a) => i % Math.max(1, Math.floor(a.length / stabilityChecks)) === 0).slice(0, stabilityChecks);
  for (const off of again) {
    if (signal && signal.aborted) throw abortError();
    if ((await attempt(off)) === len) { checkedTwice++; if (sha(buf.subarray(0, len)) !== hashes.get(off)) unstable++; }
  }
  if (onProgress) onProgress({ done: list.length + 1, total: list.length + 1 });
  return { checked: list.length, badPersistent: persistent, badTransient: transient, zeroBlocks: zero, nonZeroBlocks: nonZero, mbps: Math.round((bytes / MIB / (elapsed / 1000)) * 10) / 10, cutOff, unstable, checkedTwice };
}

/** Counts the files the drive's own records list, and samples the data for recognisable file starts. */
async function gather(reader, { E, fixdrive, target, signal, onProgress, windows = 64, windowBytes = 2 * MIB, walkLimit = 3000, walkMs = 20000, extra = async () => ({}) } = {}) {
  const prog = (a, b) => (p) => onProgress && onProgress({ pct: Math.round(a + (b - a) * (p.total ? p.done / p.total : 0)), stage: p.stage });
  const ev = { drive: { size: reader.size }, reads: null, structure: {}, carve: { hits: 0, windows: 0, windowBytes, types: {} } };

  ev.reads = await surveyReads(reader, { signal, onProgress: prog(0, 40) });
  if (ev.reads.checked && ev.reads.badPersistent === ev.reads.checked) { return ev; }   // nothing readable: the rest cannot say more

  // Structure and files, from the drive's own records.
  const src = fixdrive.sourceOf(E, reader);
  try {
    const d = await E.diagnoseBoot(src, { sector: reader.sector || 512, signal });
    ev.structure.layout = d.layout;
    ev.structure.issueIds = d.issues.map((i) => i.id);
    ev.structure.volumes = d.volumes.map((v) => ({ kind: v.kind, bytes: v.bytes, reachable: v.reachable }));
    const vols = await E.findVolumes(src, { forceScan: d.volumes.length === 0 || d.volumes.some((v) => !v.reachable) });
    const files = { live: 0, deleted: 0, volumes: vols.length };
    const t0 = Date.now();
    for (const v of vols) {
      try {
        if (v.loadFat) await v.loadFat();
        for await (const e of v.walk({ includeDeleted: true, signal })) {
          if (e.isDir) continue;
          if (e.deleted) files.deleted++; else files.live++;
          if (files.live + files.deleted >= walkLimit || Date.now() - t0 > walkMs) break;
        }
      } catch (e) { if (e && e.name === 'AbortError') throw e; files.error = String(e && e.message || e); }
    }
    ev.structure.files = files;
  } catch (e) { if (e && e.name === 'AbortError') throw e; ev.structure.error = String(e && e.message || e); }
  if (onProgress) onProgress({ pct: 65 });

  // A sample of the data for recognisable file starts (photos, documents, videos).
  const types = E.selectTypes(STRONG_TYPES);
  const span = reader.size - windowBytes;
  const step = windows > 1 ? Math.max(windowBytes, Math.floor(span / (windows - 1))) : span;
  for (let i = 0; i < windows && i * step <= span; i++) {
    if (signal && signal.aborted) throw abortError();
    const off = Math.floor((i * step) / 4096) * 4096;
    let data;
    try { data = await src.read(off, windowBytes); } catch { continue; }
    if (!data || data.length < 4096) continue;
    ev.carve.windows++;
    const hits = await E.scanHeaders(E.bufferSource(data), types, { align: 512 });
    for (const [, name] of hits) { ev.carve.hits++; ev.carve.types[name] = (ev.carve.types[name] || 0) + 1; }
    if (onProgress) onProgress({ pct: Math.round(65 + 30 * ((i + 1) / windows)) });
  }
  Object.assign(ev.structure, await extra());      // software problems found by the OS-level checks: { softwareIssues: [titles], virus: n }
  if (target) ev.drive.name = target.name;
  return ev;
}

module.exports = { decide, gather, surveyReads, STRONG_TYPES, MIN_HITS, WORN_FRACTION };
