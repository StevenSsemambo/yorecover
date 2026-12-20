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
  const slow = !!(r.timedOut || s.timedOut || c.timedOut);
  if (r.timedOut) reasons.push('The drive was so slow to answer that the check had to stop early. A healthy drive does not do this.');
  if (s.timedOut) reasons.push('Looking for the file records took too long and was cut short because the drive answers very slowly.');
  if (c.timedOut) reasons.push('Sampling the data took too long and was cut short because the drive answers very slowly.');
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

  const worn = badFrac >= WORN_FRACTION || r.unstable > 0 || r.cutOff || !!r.timedOut;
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

  // 4b. Slow, and the check could not look properly: do not guess "empty".
  if (slow) return build('unsure', 'unsure', 'low', 'The drive is very slow, so the check could not finish', 'It answers, but so slowly that looking properly takes far too long. A drive this slow is often failing. If the files matter, copy what you can off it with a full scan and do not rely on it afterwards.', reasons, { primary: deep(), others: [tryAnyway()] }, triage.WHAT_TO_DO, warnings);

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

/** A time limit that also honours the caller's Stop. `timedOut` tells the two apart. */
function budget(parent, ms) {
  const ctl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctl.abort();
  if (parent) { if (parent.aborted) ctl.abort(); else parent.addEventListener('abort', onAbort, { once: true }); }
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, ms);
  return { signal: ctl.signal, get timedOut() { return timedOut; }, end() { clearTimeout(timer); if (parent) parent.removeEventListener('abort', onAbort); } };
}

/**
 * Reads spots across the whole drive, retries failures, looks for drops and for reads that change.
 * A drive that answers very slowly (a dying one can take many seconds per read) is not waited on forever: after
 * `maxMs` the check stops and says so, which is itself a sign of a failing drive.
 */
async function surveyReads(reader, { samples = 160, chunk = MIB, signal, onProgress, retries = 2, wait = 60, stabilityChecks = 8, maxMs = 120000 } = {}) {
  const sector = reader.sector || 512, size = reader.size;
  const len = Math.max(sector, Math.min(chunk, size) - (Math.min(chunk, size) % sector));
  const offs = new Set([0, Math.max(0, size - len - ((size - len) % sector))]);
  for (let i = 1; i < samples - 1; i++) offs.add(Math.floor((size - len) * (i / (samples - 1)) / sector) * sector);
  const list = [...offs].sort((a, b) => a - b);
  const buf = reader.allocBuffer ? await reader.allocBuffer(len) : Buffer.alloc(len);
  const attempt = async (off) => { try { return await reader.rawRead(buf.subarray(0, len), off); } catch { return 0; } };
  const deadline = Date.now() + maxMs;
  let timedOut = false;
  const hashes = new Map();
  let zero = 0, nonZero = 0, bytes = 0, elapsed = 0;
  const first = [];                                          // bytes read at each offset on the first pass
  for (let i = 0; i < list.length; i++) {
    if (signal && signal.aborted) throw abortError();
    if (Date.now() > deadline) { timedOut = true; break; }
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
    if (Date.now() > deadline) { timedOut = true; persistent++; continue; }
    let fixed = false;
    for (let t = 0; t < retries && !fixed && Date.now() <= deadline; t++) { await sleep(wait); fixed = (await attempt(list[i])) === len; }
    if (fixed) transient++; else persistent++;
  }
  persistent += Math.max(0, failIdx.length - 60);
  // A healthy drive gives the same bytes every time.
  let unstable = 0, checkedTwice = 0;
  const again = [...hashes.keys()].filter((_, i, a) => i % Math.max(1, Math.floor(a.length / stabilityChecks)) === 0).slice(0, stabilityChecks);
  for (const off of again) {
    if (signal && signal.aborted) throw abortError();
    if (Date.now() > deadline) { timedOut = true; break; }
    if ((await attempt(off)) === len) { checkedTwice++; if (sha(buf.subarray(0, len)) !== hashes.get(off)) unstable++; }
  }
  if (onProgress) onProgress({ done: list.length + 1, total: list.length + 1 });
  return { checked: first.length, planned: list.length, timedOut, badPersistent: persistent, badTransient: transient, zeroBlocks: zero, nonZeroBlocks: nonZero, mbps: Math.round((bytes / MIB / (elapsed / 1000)) * 10) / 10, cutOff, unstable, checkedTwice };
}

/**
 * Counts the files the drive's own records list, and samples the data for recognisable file starts.
 * Every stage has a time limit and a moving progress bar: a failing drive can be very slow, and the person must see
 * what is happening and be told plainly when a stage had to be cut short.
 */
async function gather(reader, { E, fixdrive, target, signal, onProgress, windows = 64, windowBytes = 2 * MIB, walkLimit = 3000, walkMs = 20000, surveyMs = 120000, structureMs = 90000, sampleMs = 60000, structureScanMb = 128, extra = async () => ({}) } = {}) {
  const say = (pct, stage) => onProgress && onProgress({ pct: Math.round(pct), stage });
  const ev = { drive: { size: reader.size }, reads: null, structure: {}, carve: { hits: 0, windows: 0, windowBytes, types: {} } };

  say(1, 'Reading spots across the drive');
  ev.reads = await surveyReads(reader, { signal, maxMs: surveyMs, onProgress: (p) => say(1 + 39 * (p.total ? p.done / p.total : 0), 'Reading spots across the drive') });
  if (ev.reads.checked && ev.reads.badPersistent === ev.reads.checked) { return ev; }   // nothing readable: the rest cannot say more

  // Structure and files, from the drive's own records. (Only the start of the drive is searched for lost volumes here;
  // the full recovery scan looks further.)
  const src = fixdrive.sourceOf(E, reader);
  const sb = budget(signal, structureMs);
  const t0 = Date.now();
  say(40, 'Looking for the drive\'s file records');
  const tick = setInterval(() => say(40 + 25 * Math.min(1, (Date.now() - t0) / structureMs), 'Looking for the drive\'s file records'), 1000);
  try {
    const d = await E.diagnoseBoot(src, { sector: reader.sector || 512, scanMb: structureScanMb, signal: sb.signal });
    ev.structure.layout = d.layout;
    ev.structure.issueIds = d.issues.map((i) => i.id);
    ev.structure.volumes = d.volumes.map((v) => ({ kind: v.kind, bytes: v.bytes, reachable: v.reachable }));
    const vols = await E.findVolumes(src, { scanMb: structureScanMb, forceScan: d.volumes.length === 0 || d.volumes.some((v) => !v.reachable), signal: sb.signal });
    const files = { live: 0, deleted: 0, volumes: vols.length };
    const w0 = Date.now();
    for (const v of vols) {
      try {
        if (v.loadFat) await v.loadFat();
        for await (const e of v.walk({ includeDeleted: true, signal: sb.signal })) {
          if (e.isDir) continue;
          if (e.deleted) files.deleted++; else files.live++;
          if (files.live + files.deleted >= walkLimit || Date.now() - w0 > walkMs) break;
        }
      } catch (e) { if (e && e.name === 'AbortError') throw e; files.error = String(e && e.message || e); }
    }
    ev.structure.files = files;
  } catch (e) {
    if (e && e.name === 'AbortError') { if (!sb.timedOut) throw e; ev.structure.timedOut = true; }
    else ev.structure.error = String(e && e.message || e);
  } finally { clearInterval(tick); sb.end(); }
  say(65, 'Sampling the data for photos and documents');

  // A sample of the data for recognisable file starts (photos, documents, videos).
  const types = E.selectTypes(STRONG_TYPES);
  const span = reader.size - windowBytes;
  const step = windows > 1 ? Math.max(windowBytes, Math.floor(span / (windows - 1))) : span;
  const sampleDeadline = Date.now() + sampleMs;
  for (let i = 0; i < windows && i * step <= span; i++) {
    if (signal && signal.aborted) throw abortError();
    if (Date.now() > sampleDeadline) { ev.carve.timedOut = true; break; }
    const off = Math.floor((i * step) / 4096) * 4096;
    let data;
    try { data = await src.read(off, windowBytes); } catch { continue; }
    if (!data || data.length < 4096) continue;
    ev.carve.windows++;
    const hits = await E.scanHeaders(E.bufferSource(data), types, { align: 512 });
    for (const [, name] of hits) { ev.carve.hits++; ev.carve.types[name] = (ev.carve.types[name] || 0) + 1; }
    say(65 + 30 * ((i + 1) / windows), 'Sampling the data for photos and documents');
  }
  Object.assign(ev.structure, await extra());      // software problems found by the OS-level checks: { softwareIssues: [titles], virus: n }
  if (target) ev.drive.name = target.name;
  say(100, 'Done');
  return ev;
}

module.exports = { decide, gather, surveyReads, STRONG_TYPES, MIN_HITS, WORN_FRACTION };
