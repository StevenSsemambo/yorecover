'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../triage.cjs');
const R = require('../repair.cjs');
const MIB = 1024 * 1024;

test('a drive that reports no or a tiny capacity is a likely controller failure; a normal one is not', () => {
  assert.equal(T.classifyDrive({ usb: true, size: 0 }).level, 'likely');
  assert.match(T.classifyDrive({ usb: true, size: 8 * MIB }).headline, /8 MB/);
  assert.equal(T.classifyDrive({ usb: true, size: 14.6e9 }), null);
  assert.equal(T.classifyDrive({ usb: false, removable: false, size: 0 }), null, 'an internal disk is not judged here');
  assert.ok(T.classifyDrive({ usb: true, size: 0 }).steps.length >= 3);
});

test('health: all reads failing is likely hardware, many failing likely, a few doubtful, good says nothing', () => {
  assert.equal(T.classifyHealth({ verdict: 'failing', checked: 160, failed: 160, partial: 0 }).level, 'likely');
  assert.match(T.classifyHealth({ verdict: 'failing', checked: 160, failed: 160, partial: 0 }).headline, /Nothing on this drive/);
  assert.match(T.classifyHealth({ verdict: 'failing', checked: 160, failed: 30, partial: 0 }).headline, /failing/);
  const d = T.classifyHealth({ verdict: 'doubtful', checked: 160, failed: 2, partial: 0 });
  assert.equal(d.level, 'maybe'); assert.equal(d.steps.length, 0);
  assert.equal(T.classifyHealth({ verdict: 'good', checked: 160, failed: 0, partial: 0, mbps: 20 }), null);
  assert.equal(T.classifyHealth(null), null);
});

test('a drive that stops accepting writes is hardware; a drive that passed is fine', () => {
  assert.equal(T.classifyTest({ passed: false, writeError: 'EIO', written: 10, blocks: 100 }).level, 'likely');
  assert.equal(T.classifyTest({ passed: true }), null);
  assert.equal(T.classifyTest({ passed: false, writeError: '', written: 100, blocks: 100, firstBad: 3 }), null, 'bad blocks are the fake-capacity logic, not this');
});

test('combine picks the strongest signal', () => {
  const m = T.combine(null, T.classifyHealth({ verdict: 'doubtful', checked: 10, failed: 1, partial: 0 }), T.classifyDrive({ usb: true, size: 0 }));
  assert.equal(m.level, 'likely');
  assert.equal(T.combine(null, null).level, 'none');
});

// -- fake capacity: real size from the test result ---------------------------------------------------------------

function memStore(realBlocks, kind) {
  const m = new Map();
  return {
    async write(i, b) { if (kind === 'wrap') m.set(i % realBlocks, Buffer.from(b)); else if (i < realBlocks) m.set(i, Buffer.from(b)); },
    async flush() {},
    async read(i) { return kind === 'wrap' ? m.get(i % realBlocks) || null : m.get(i) || null; },
  };
}
async function run(real, total, kind, blockSize = 4096) {
  // blocks small so the test is fast; testBlock sizes follow blockSize
  return R.capacityTest(memStore(real, kind), { blocks: total, blockSize, seed: 'x' });
}

test('fake capacity: both fake styles give the real size exactly; wear and honest drives give none', async () => {
  for (const kind of ['wrap', 'drop']) {
    const t = await run(60, 100, kind);
    assert.equal(t.passed, false);
    const f = R.estimateRealSize(t);
    assert.ok(f, kind);
    assert.equal(f.realBytes, 60 * 4096, kind + ': 60 blocks were real');
  }
  assert.equal(R.estimateRealSize(await run(100, 100, 'wrap')), null, 'an honest drive');
  // wear: scattered bad blocks
  const worn = memStore(1000, 'drop'); const read = worn.read.bind(worn);
  worn.read = async (i) => ((i === 5 || i === 40 || i === 77) ? null : read(i));
  const t = await R.capacityTest(worn, { blocks: 100, blockSize: 4096, seed: 'x' });
  assert.equal(R.estimateRealSize(t), null, 'scattered bad blocks are wear, not a fake');
  assert.equal(R.estimateRealSize({ passed: false, written: 100, blocks: 100, good: 99, firstBad: 99, lastBad: 99, blockSize: 4096 }), null, 'one bad block at the end is not enough');
});

test('the thorough test explains a fake drive; the quick test does not guess', async () => {
  const t = await run(60, 100, 'wrap');
  const th = R.describeTest(t, 'thorough');
  assert.equal(th.ok, false); assert.ok(th.fake); assert.match(th.lines.join(' '), /fake-capacity/);
  assert.equal(R.describeTest(t, 'quick').fake, undefined);
});

test('setting up at the real size: 3% margin, whole MiB, and the partition command carries the limit', () => {
  assert.equal(R.realSizeLimit(1000 * MIB), 970 * MIB);
  assert.equal(R.realSizeLimit(10 * MIB), 0, 'too small to be worth it');
  const w = { path: '\\\\.\\PHYSICALDRIVE2', size: 32e9, name: 'x', platform: 'win32' };
  assert.match(R.winFormatScript(w, { fsName: 'exfat', full: false, limitBytes: 970 * MIB }), /New-Partition -DiskNumber 2 -Size 1017118720 /);
  assert.match(R.winFormatScript(w, { fsName: 'exfat', full: false }), /-UseMaximumSize/);
  const l = R.linuxPlan({ path: '/dev/sdb', partitions: [] }, { fsName: 'exfat', mountDir: '/mnt/x', limitBytes: 970 * MIB });
  assert.ok(l.cmds.find((c) => c.id === 'partition').cmd.includes('971MiB'));
});
