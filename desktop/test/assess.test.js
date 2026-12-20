'use strict';
// The assessment: the rules (pure) and the evidence gathering (real fixture images, and drives that misbehave).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const A = require('../assess.cjs');
const fixdrive = require('../fixdrive.cjs');

const MIB = 1024 * 1024;
const WWW = path.join(__dirname, '..', '..', 'public');
const fixture = (n) => zlib.gunzipSync(fs.readFileSync(path.join(__dirname, '..', '..', 'testdata', `${n}.img.gz`)));
let E;
test.before(async () => { E = await fixdrive.loadEngine(WWW); });

// -- the rules -------------------------------------------------------------------------------------------------

const reads = (o = {}) => ({ checked: 160, badPersistent: 0, badTransient: 0, zeroBlocks: 0, nonZeroBlocks: 160, mbps: 20, cutOff: false, unstable: 0, ...o });
const ev = (o = {}) => ({ drive: { size: 14e9 }, reads: reads(), structure: {}, carve: { hits: 0, windows: 64, windowBytes: 2 * MIB }, ...o });
const files = (live, deleted = 0) => ({ live, deleted, volumes: 1 });
const v = (o) => A.decide(ev(o));

test('files listed from the drive and a healthy read: recover, high confidence', () => {
  const d = v({ structure: { files: files(120, 30) } });
  assert.equal(d.id, 'recover'); assert.equal(d.action, 'recover'); assert.equal(d.confidence, 'high');
  assert.equal(d.offer.primary.id, 'recover');
  assert.equal(d.offer.others.some((o) => o.id === 'rebuild'), true, 'rebuild stays available but is not the main button');
});

test('damaged boot sector or partition table with a structure behind it: fix first, files stay', () => {
  for (const id of ['boot-sector', 'partition-table']) {
    const d = v({ structure: { issueIds: [id], files: files(40) } });
    assert.equal(d.id, 'recover'); assert.equal(d.offer.primary.id, 'fix-keep'); assert.equal(d.offer.others[0].id, 'recover');
  }
  const d = v({ structure: { issueIds: ['boot-sector'] } });
  assert.equal(d.confidence, 'high', 'a restorable structure counts as strong evidence');
});

test('no folders but recognisable files in the sample: recover, medium confidence; one or two hits are noise', () => {
  const d = v({ carve: { hits: 9, windows: 64, windowBytes: 2 * MIB } });
  assert.equal(d.id, 'recover'); assert.equal(d.confidence, 'medium');
  const weak = v({ carve: { hits: 2, windows: 64, windowBytes: 2 * MIB }, reads: reads({ nonZeroBlocks: 5, zeroBlocks: 155 }) });
  assert.notEqual(weak.id, 'recover');
  assert.equal(weak.id, 'unsure', 'a hit or two is a reason to look properly, not to promise anything');
});

test('data but a few unreadable places: recover what can be read, rebuild only with a warning', () => {
  const d = v({ reads: reads({ badPersistent: 3 }), structure: { files: files(50) } });
  assert.equal(d.id, 'recover-partial'); assert.equal(d.action, 'recover');
  assert.ok(d.offer.warnings.length >= 1);
  assert.equal(d.offer.others.some((o) => o.id === 'rebuild'), true);
});

test('data on a worn, unstable or dropping drive: copy only, rebuild is not offered', () => {
  for (const r of [reads({ badPersistent: 20 }), reads({ unstable: 2 }), reads({ cutOff: true, badPersistent: 40 })]) {
    const d = v({ reads: r, structure: { files: files(50) } });
    assert.equal(d.id, 'copy-only', JSON.stringify(r));
    assert.equal(d.offer.primary.id, 'recover');
    assert.equal(d.offer.others.some((o) => o.id === 'rebuild'), false);
    assert.match(d.offer.warnings.join(' '), /do not rebuild/i);
  }
});

test('healthy, empty: rebuild with high confidence. Healthy, nothing found in a sample: rebuild but a full scan is offered, never "high"', () => {
  const empty = v({ reads: reads({ zeroBlocks: 160, nonZeroBlocks: 0 }) });
  assert.equal(empty.id, 'rebuild'); assert.equal(empty.confidence, 'high'); assert.equal(empty.offer.primary.id, 'rebuild');
  const quiet = v({ reads: reads({ zeroBlocks: 150, nonZeroBlocks: 10 }) });
  assert.equal(quiet.id, 'rebuild'); assert.equal(quiet.confidence, 'medium');
  assert.equal(quiet.offer.others[0].id, 'deep-scan');
  assert.match(quiet.summary, /not all of it/);
});

test('lots of data we cannot identify: unsure, and the full scan is the main button', () => {
  const d = v({ reads: reads({ nonZeroBlocks: 160 }) });
  assert.equal(d.id, 'unsure'); assert.equal(d.offer.primary.id, 'deep-scan');
});

test('nothing can be read: hardware, never "high" confidence, with the other-port advice', () => {
  const d = v({ reads: reads({ badPersistent: 160 }) });
  assert.equal(d.id, 'hardware'); assert.equal(d.action, 'stop'); assert.notEqual(d.confidence, 'high');
  assert.ok(d.steps.some((s) => /another USB port/.test(s)));
  assert.equal(d.offer.primary.id, 'none');
});

test('failing and nothing seen: low-confidence stop, a full scan is still offered', () => {
  const d = v({ reads: reads({ badPersistent: 30 }) });
  assert.equal(d.id, 'hardware'); assert.equal(d.confidence, 'low'); assert.equal(d.offer.primary.id, 'deep-scan');
});

test('zero or tiny reported size: controller', () => {
  assert.equal(A.decide(ev({ drive: { size: 0 } })).id, 'controller');
  assert.equal(A.decide(ev({ drive: { size: 8 * MIB } })).id, 'controller');
  assert.equal(A.decide(ev({ drive: { size: 0 } })).confidence, 'high');
});

test('no evidence at all: unsure, never a guess', () => {
  const d = A.decide({ drive: { size: 14e9 }, reads: null, structure: {}, carve: {} });
  assert.equal(d.id, 'unsure'); assert.equal(d.confidence, 'low');
});

test('software problems are listed in the reasons and make "fix and keep" the main button', () => {
  const d = v({ structure: { files: files(5), softwareIssues: ['the drive is marked read-only'] } });
  assert.equal(d.offer.primary.id, 'fix-keep');
  assert.match(d.reasons.join(' '), /read-only/);
  assert.equal(v({ structure: { virus: 4, files: files(5) } }).offer.primary.id, 'fix-keep');
});

test('every verdict has what the screen needs', () => {
  const cases = [v({ structure: { files: files(1) } }), v({ reads: reads({ badPersistent: 160 }) }), v({ reads: reads({ zeroBlocks: 160, nonZeroBlocks: 0 }) }), A.decide(ev({ drive: { size: 0 } })), A.decide({ drive: {}, reads: null })];
  for (const d of cases) {
    for (const k of ['id', 'action', 'confidence', 'title', 'summary']) assert.ok(d[k], k);
    assert.ok(['recover', 'rebuild', 'stop', 'unsure'].includes(d.action));
    assert.ok(['high', 'medium', 'low'].includes(d.confidence));
    assert.ok(Array.isArray(d.reasons) && d.offer && d.offer.primary && Array.isArray(d.offer.others) && Array.isArray(d.offer.warnings));
  }
});

// -- gathering evidence ----------------------------------------------------------------------------------------

function memReader(buf, hooks = {}) {
  const calls = { n: 0 };
  return {
    size: buf.length, sector: 512, calls,
    allocBuffer: (n) => Buffer.alloc(n),
    async rawRead(out, pos) {
      calls.n++;
      if (hooks.rawRead) { const r = hooks.rawRead(out, pos, calls.n, buf); if (r !== undefined) return r; }
      const got = Math.max(0, Math.min(out.length, buf.length - pos));
      buf.copy(out, 0, pos, pos + got);
      return got;
    },
    async read(off, len) { if (hooks.read) hooks.read(off); return new Uint8Array(buf.subarray(off, Math.min(buf.length, off + len))); },
  };
}
const pad = (buf, to = 80 * MIB) => Buffer.concat([buf, Buffer.alloc(Math.max(0, to - buf.length))]);   // real sticks are bigger than the tiny fixtures
const gather = (reader) => A.gather(reader, { E, fixdrive, windows: 16, windowBytes: 1 * MIB });
const assess = async (buf, hooks) => { const e = await gather(memReader(buf, hooks)); return { e, d: A.decide(e) }; };

for (const name of ['fat32', 'exfat', 'ntfs']) {
  test(`${name}: an intact drive is assessed as recoverable from its own records`, async () => {
    const { e, d } = await assess(fixture(name));
    assert.ok(e.structure.files.live > 3, 'files were counted');
    assert.equal(d.id, 'recover'); assert.equal(d.confidence, 'high');
  });
  test(`${name}: with the first sector destroyed it is still recoverable, and the fix comes first`, async () => {
    const bad = Buffer.from(fixture(name)); bad.fill(0, 0, 512);
    const { e, d } = await assess(bad);
    assert.deepEqual(e.structure.issueIds, ['boot-sector']);
    assert.equal(d.id, 'recover'); assert.equal(d.offer.primary.id, 'fix-keep');
    assert.ok(e.structure.files.live > 3, 'the backup boot sector lets the files be listed');
  });
}

test('a lost partition table: recoverable, fix first', async () => {
  const vol = fixture('fat32'); const disk = Buffer.alloc(MIB + vol.length); vol.copy(disk, MIB);
  const { e, d } = await assess(disk);
  assert.deepEqual(e.structure.issueIds, ['partition-table']);
  assert.equal(d.id, 'recover'); assert.equal(d.offer.primary.id, 'fix-keep');
});

test('a wiped drive: rebuild, high confidence', async () => {
  const { d } = await assess(Buffer.alloc(80 * MIB));
  assert.equal(d.id, 'rebuild'); assert.equal(d.confidence, 'high');
});

test('folders gone, photos still in the memory: recoverable from the sample alone', async () => {
  const disk = Buffer.alloc(16 * MIB);
  for (let i = 0; i < 12; i++) Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, 0x4A, 0x46, 0x49, 0x46, 0]).copy(disk, i * MIB + 4096 * (i + 1));
  const { e, d } = await assess(disk);
  assert.ok(e.carve.hits >= 3, 'hits ' + e.carve.hits);
  assert.equal(d.id, 'recover'); assert.equal(d.confidence, 'medium');
});

test('random data with nothing recognisable: unsure, deep scan offered', async () => {
  const { d } = await assess(crypto.randomBytes(72 * MIB));
  assert.equal(d.id, 'unsure'); assert.equal(d.offer.primary.id, 'deep-scan');
});

test('a drive that reads nothing is hardware; the other checks are skipped', async () => {
  const { e, d } = await assess(pad(fixture('fat32')), { rawRead: () => 0 });
  assert.equal(e.reads.badPersistent, e.reads.checked);
  assert.equal(d.id, 'hardware');
  assert.equal(e.structure.files, undefined, 'nothing readable, nothing more to look at');
});

test('a hiccup that answers on the second try is not counted as damage', async () => {
  const seen = new Set();
  const { e, d } = await assess(pad(fixture('fat32')), { rawRead: (out, pos) => { if (pos % (3 * MIB) === 0 && !seen.has(pos)) { seen.add(pos); return 0; } } });
  assert.ok(e.reads.badTransient > 0); assert.equal(e.reads.badPersistent, 0);
  assert.equal(d.id, 'recover');
});

test('a drive that drops off part-way through is noticed', async () => {
  const { e, d } = await assess(pad(fixture('fat32')), { rawRead: (out, pos, n) => (n > 60 ? 0 : undefined) });
  assert.equal(e.reads.cutOff, true);
  assert.ok(['copy-only', 'hardware'].includes(d.id), d.id);
});

test('a drive whose reads change is noticed', async () => {
  const hashesSeen = new Map();
  const { e } = await assess(fixture('fat32'), { rawRead: (out, pos, n, buf) => {
    const got = Math.min(out.length, buf.length - pos); buf.copy(out, 0, pos, pos + got);
    if (hashesSeen.has(pos)) out[100] ^= 0xFF; hashesSeen.set(pos, true);
    return got;
  } });
  assert.ok(e.reads.unstable > 0);
});

test('assessing never writes: the drive is exactly as it was', async () => {
  const buf = Buffer.from(fixture('ntfs')); const copy = Buffer.from(buf);
  await assess(buf);
  assert.equal(buf.equals(copy), true);
});

test('stop is honoured', async () => {
  const ctl = new AbortController(); ctl.abort();
  await assert.rejects(A.gather(memReader(fixture('fat32')), { E, fixdrive, signal: ctl.signal }), (e) => e.name === 'AbortError');
});

test('a tiny drive with data is still assessed normally (with a warning); a tiny empty one is a controller fault', async () => {
  const withData = A.decide(ev({ drive: { size: 16 * MIB }, structure: { files: files(10) } }));
  assert.equal(withData.id, 'recover');
  assert.match(withData.offer.warnings.join(' '), /reports only 16 MB/);
  assert.equal(A.decide(ev({ drive: { size: 16 * MIB } })).id, 'controller');
});

// -- a slow drive must not hang the assessment --------------------------------------------------------------------

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

test('a very slow drive: the survey stops at its time limit and the verdict says the drive is slow', async () => {
  const buf = pad(fixture('fat32'));
  const r = memReader(buf, { rawRead: async () => { await sleepMs(40); } });
  const e = await A.gather(r, { E, fixdrive, windows: 4, windowBytes: 1 * MIB, surveyMs: 300, structureMs: 300, sampleMs: 300 });
  assert.equal(e.reads.timedOut, true);
  assert.ok(e.reads.checked < e.reads.planned, 'it stopped early instead of reading every spot');
  const d = A.decide(e);
  assert.notEqual(d.confidence, 'high');
  assert.ok(d.reasons.some((x) => /slow/i.test(x)));
});

test('a slow structure stage is cut off, reports progress, and the assessment still finishes', async () => {
  const buf = pad(fixture('fat32'));
  const r = memReader(buf, { read: async () => { await sleepMs(60); } });
  const seen = [];
  const t0 = Date.now();
  const e = await A.gather(r, { E, fixdrive, windows: 4, windowBytes: 1 * MIB, structureMs: 400, sampleMs: 300, onProgress: (p) => seen.push(p) });
  assert.ok(Date.now() - t0 < 20000, 'finished in bounded time');
  assert.ok(seen.some((p) => p.pct >= 40 && p.pct <= 65 && p.stage), 'progress is reported during the structure stage');
  assert.equal(seen[seen.length - 1].pct, 100);
  assert.ok(e.structure.timedOut || e.structure.files || e.structure.error, 'the structure stage ended one way or another');
});

test('Stop during the structure stage still aborts the assessment', async () => {
  const buf = pad(fixture('fat32'));
  const ctl = new AbortController();
  const r = memReader(buf, { read: async () => { ctl.abort(); } });
  await assert.rejects(A.gather(r, { E, fixdrive, signal: ctl.signal, windows: 4, windowBytes: 1 * MIB }), (e) => e.name === 'AbortError');
});
