'use strict';
// The desktop app's multi-pass disk copy (rescue.cjs): checked against simulated failing drives, against the
// real YoImage program (when Go is installed), and through the real reader classes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { RescueMap, rescue, openCopyTarget, writeMapFile, FINISHED, BAD, NON_TRIED } = require('../rescue.cjs');
const { AlignedReader, SliceReader } = require('../rawdisk.cjs');

const S = 512;
const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'fr-rescue-'));

function randomDisk(size, seed) {
  let s = seed >>> 0;
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; b[i] = s >>> 24; }
  return b;
}

/** A drive that fails like the one YoImage's --simulate-bad makes: a read touching a bad range returns the bytes before it, then fails. */
class FakeDrive {
  constructor(disk, bad = []) { this.disk = disk; this.bad = bad.map(([pos, size]) => ({ pos, size })); this.log = []; this.failed = 0; this.gone = false; this.onRead = null; }
  async rawRead(buf, pos) {
    if (this.gone) throw Object.assign(new Error('The drive was removed or stopped answering.'), { code: 'GONE' });
    this.log.push([pos, buf.length]);
    if (this.onRead) this.onRead(this.log.length);
    const end = pos + buf.length;
    for (const b of this.bad) {
      if (pos < b.pos + b.size && end > b.pos) {
        this.failed++;
        const good = b.pos > pos ? b.pos - pos : 0;
        this.disk.copy(buf, 0, pos, pos + good);
        return good;
      }
    }
    this.disk.copy(buf, 0, pos, end);
    return buf.length;
  }
  heal() { this.bad = []; }
}

async function run(drive, { map, retries = 1, opts = {} } = {}) {
  const dir = await tmp();
  const f = path.join(dir, 'out.img');
  const out = await fsp.open(f, 'w');
  await out.truncate(drive.disk.length);
  const m = map || new RescueMap(drive.disk.length);
  await rescue({ source: drive, out, map: m, sector: S, block: 64 * 1024, minSkip: 8 * 1024, maxSkip: 256 * 1024, retries, progressEvery: 0, ...opts });
  await out.close();
  return { map: m, image: await fsp.readFile(f), file: f };
}

function zeroBad(disk, bad) {
  const want = Buffer.from(disk);
  for (const [pos, size] of bad) want.fill(0, Math.floor(pos / S) * S, Math.min(want.length, Math.ceil((pos + size) / S) * S));
  return want;
}
const nonFinished = (m) => m.blocks.filter((b) => b.st !== FINISHED);

// -- the map ------------------------------------------------------------------------------------------------

test('map: random edits agree with a simple per-sector model, blocks stay sorted, contiguous and merged', () => {
  let s = 12345;
  const rnd = (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
  const N = 400, m = new RescueMap(N * S), model = new Array(N).fill(NON_TRIED);
  const codes = '?*/-+';
  for (let i = 0; i < 3000; i++) {
    const a = rnd(N), n = 1 + rnd(Math.min(40, N - a)), st = codes[rnd(5)];
    m.setRange(a * S, n * S, st);
    for (let k = a; k < a + n; k++) model[k] = st;
  }
  let pos = 0;
  for (const b of m.blocks) {
    assert.equal(b.pos, pos);
    pos += b.size;
    for (let k = b.pos / S; k < (b.pos + b.size) / S; k++) assert.equal(model[k], b.st);
  }
  assert.equal(pos, N * S);
  for (let i = 1; i < m.blocks.length; i++) assert.notEqual(m.blocks[i].st, m.blocks[i - 1].st, 'neighbours with the same status must be merged');
  assert.throws(() => m.setRange(N * S - S, 2 * S, '+'), RangeError);
});

test('map: text round trip, ddrescue-style files, a short map is extended and a longer one is refused', () => {
  const m = new RescueMap(100 * S);
  m.setRange(10 * S, 5 * S, FINISHED); m.setRange(15 * S, 2 * S, BAD); m.setRange(17 * S, 3 * S, '*'); m.curPos = 17 * S; m.curPass = 3;
  const back = RescueMap.parse(m.format('x\ny'), 100 * S);
  assert.deepEqual(back.blocks, m.blocks);
  assert.equal(back.curPass, 3);
  assert.equal(back.curPos, 17 * S);
  const gdd = '# Mapfile. Created by GNU ddrescue version 1.27\n# current_pos  current_status  current_pass\n0x00000400     ?               1\n#      pos        size  status\n0x00000000  0x00000400  +\n0x00000400  0x00000200  -\n';
  const g = RescueMap.parse(gdd, 4096);
  assert.deepEqual(g.blocks, [{ pos: 0, size: 1024, st: '+' }, { pos: 1024, size: 512, st: '-' }, { pos: 1536, size: 2560, st: '?' }]);
  assert.throws(() => RescueMap.parse(m.format(), 50 * S), /different drive/);
  assert.throws(() => RescueMap.parse('hello', 4096), /map line 1/);
  assert.throws(() => RescueMap.parse('0x0 ? 1\n0x0 0x10 +\n0x20 0x10 +\n', 4096), /not contiguous/);
});

test('map: what the web page reads (parseMapfile) agrees with what the desktop writes', async () => {
  const E = await import(require('node:url').pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'engine', 'mapfile.js')).href);
  const d = new FakeDrive(randomDisk(512 * 300, 1), [[40 * S, 3 * S], [200 * S, S]]);
  const { map } = await run(d);
  const web = E.parseMapfile(map.format(), map.size);
  assert.equal(web.unreadable, 4 * S);
  assert.equal(E.mapOverlap(web, [[39 * S, 2 * S]]), S);
});

// -- the copy -----------------------------------------------------------------------------------------------

test('a healthy drive is copied exactly and the map says every sector was read', async () => {
  const disk = randomDisk(3 * 1024 * 1024 + 4 * S, 1);
  const { map, image } = await run(new FakeDrive(disk));
  assert.ok(image.equals(disk));
  assert.deepEqual(map.blocks, [{ pos: 0, size: disk.length, st: FINISHED }]);
});

test('damaged sectors are isolated exactly: every readable sector is copied, only the bad ones are zero and marked', async () => {
  const disk = randomDisk(4 * 1024 * 1024, 2);
  const bad = [[700 * S + 100, 3 * S], [3000 * S, S], [7000 * S, 1]];
  const { map, image } = await run(new FakeDrive(disk, bad));
  assert.ok(image.equals(zeroBad(disk, bad)));
  assert.ok(nonFinished(map).every((b) => b.st === BAD), 'no leftover work in the map');
  assert.equal(map.unreadable(), (4 + 1 + 1) * S);     // 700*S+100 .. +3 sectors spans 4 sectors
});

test('the first passes do not touch sectors one by one: a dead megabyte costs few reads, then only one read per sector', async () => {
  const disk = randomDisk(8 * 1024 * 1024, 3);
  const bad = [[2 * 1024 * 1024, 1024 * 1024]];
  const d = new FakeDrive(disk, bad);
  const { map, image } = await run(d, { retries: 0 });
  assert.ok(image.equals(zeroBad(disk, bad)));
  assert.deepEqual(nonFinished(map), [{ pos: 2 * 1024 * 1024, size: 1024 * 1024, st: BAD }]);
  // The old copy read the 2048 sectors of a bad block one by one straight away, and skipped 128 sectors untried.
  const firstSector = d.log.findIndex(([, n]) => n === S);
  const bigReadsInDeadArea = d.log.slice(0, firstSector).filter(([p]) => p >= 2 * 1024 * 1024 && p < 3 * 1024 * 1024).length;
  // the dead megabyte is at most 16 blocks of 64K, plus a few probes with growing jumps in the first pass
  assert.ok(bigReadsInDeadArea <= 24, `large reads into the dead area before any sector read: ${bigReadsInDeadArea}`);
  const sectorReads = d.log.filter(([p, n]) => n === S && p >= 2 * 1024 * 1024 && p < 3 * 1024 * 1024).length;
  assert.ok(sectorReads <= 2048, `each sector of the dead area is read at most once without retries (${sectorReads})`);
  assert.ok(d.failed < 2600);
});

test('nothing is skipped without being tried: good data between two damaged spots is copied, not zeroed', async () => {
  // eight bad sectors in a row, then healthy sectors. The old reader zero-filled the next 128 sectors untried.
  const disk = randomDisk(2 * 1024 * 1024, 7);
  const bad = [[100 * S, 8 * S], [110 * S, 8 * S], [118 * S, S]];
  const { image, map } = await run(new FakeDrive(disk, bad));
  assert.ok(image.equals(zeroBad(disk, bad)));
  for (let s = 108; s < 110; s++) assert.ok(image.subarray(s * S, s * S + S).equals(disk.subarray(s * S, s * S + S)), `sector ${s} is healthy`);
  assert.equal(map.unreadable(), 17 * S);
});

test('retries recover sectors that come back, and nothing else is rewritten', async () => {
  const disk = randomDisk(2 * 1024 * 1024, 4);
  const bad = [[100 * S, 4 * S], [900 * S, 2 * S]];
  const d = new FakeDrive(disk, bad);
  const first = await run(d, { retries: 0 });
  assert.equal(first.map.total(BAD), 6 * S);
  d.heal();                                          // the drive cooled down
  const out = await fsp.open(first.file, 'r+');
  await rescue({ source: d, out, map: first.map, sector: S, block: 64 * 1024, retries: 1, progressEvery: 0 });
  await out.close();
  assert.equal(first.map.unreadable(), 0);
  assert.ok((await fsp.readFile(first.file)).equals(disk));
});

test('stopping, then continuing from the saved map, gives the same result as one uninterrupted run', async () => {
  const disk = randomDisk(6 * 1024 * 1024, 5);
  const bad = [[1 * 1024 * 1024 + 5 * S, 300 * S], [4 * 1024 * 1024, 7 * S], [5000 * S, S]];
  const whole = await run(new FakeDrive(disk, bad));

  const dir = await tmp();
  const imagePath = path.join(dir, 'half.img');
  const d = new FakeDrive(disk, bad);
  const ctrl = new AbortController();
  d.onRead = (n) => { if (n === 150) ctrl.abort(); };        // stopped in the middle
  let first = await openCopyTarget(fsp, imagePath, disk.length);
  assert.equal(first.resumed, false);
  await assert.rejects(rescue({
    source: d, out: first.out, map: first.map, sector: S, block: 64 * 1024, minSkip: 8 * 1024, maxSkip: 256 * 1024, progressEvery: 0,
    signal: ctrl.signal, saveMap: (m) => writeMapFile(fsp, imagePath, m, 'test'), saveEvery: 0,
  }), { name: 'AbortError' });
  await first.out.close();
  assert.ok(first.map.total(FINISHED) > 0 && first.map.total(FINISHED) < disk.length, 'it stopped part-way');
  const savedText = await fsp.readFile(imagePath + '.map', 'utf8');
  assert.ok(RescueMap.parse(savedText, disk.length).total(FINISHED) > 0, 'the map on disk shows the progress');
  await writeMapFile(fsp, imagePath, first.map, 'test');

  // later: the same file is chosen again
  const again = await openCopyTarget(fsp, imagePath, disk.length);
  assert.equal(again.resumed, true, 'continues instead of starting over');
  assert.deepEqual(again.map.blocks, first.map.blocks);
  const d2 = new FakeDrive(disk, bad);
  await rescue({ source: d2, out: again.out, map: again.map, sector: S, block: 64 * 1024, minSkip: 8 * 1024, maxSkip: 256 * 1024, progressEvery: 0 });
  await again.out.close();
  assert.ok((await fsp.readFile(imagePath)).equals(whole.image));
  assert.deepEqual(again.map.blocks.map(({ pos, size, st }) => [pos, size, st]), whole.map.blocks.map(({ pos, size, st }) => [pos, size, st]));
  // what was already copied is not read a second time
  assert.ok(d2.log.length < whole.map.blocks.length + 1200, 'the second run did only the remaining work');
  const firstPassReads = new Set(d.log.map(([p]) => p));
  assert.ok(d2.log.filter(([p, n]) => n > S && firstPassReads.has(p) && again.map.total(FINISHED) > 0).length < 20, 'large blocks already read are not read again');
});

test('a copy starts over, never "continues", when the image is missing, the wrong size, or the map belongs to another drive', async () => {
  const size = 200 * S;
  const dir = await tmp();
  const p = path.join(dir, 'a.img');
  const m = new RescueMap(size); m.setRange(0, 100 * S, FINISHED); m.setRange(100 * S, 10 * S, BAD);
  await fsp.writeFile(p + '.map', m.format());
  let t = await openCopyTarget(fsp, p, size);                   // map but no image
  assert.equal(t.resumed, false); await t.out.close();
  await fsp.writeFile(p, Buffer.alloc(size - S));               // image of the wrong size
  await fsp.writeFile(p + '.map', m.format());
  t = await openCopyTarget(fsp, p, size);
  assert.equal(t.resumed, false); await t.out.close();
  assert.equal((await fsp.stat(p)).size, size, 'a fresh image has its full size from the start');
  await fsp.writeFile(p + '.map', m.format());                  // right image, but a map for a bigger drive
  t = await openCopyTarget(fsp, p, 100 * S);
  assert.equal(t.resumed, false); await t.out.close();
  await fsp.writeFile(p, Buffer.alloc(size));
  await fsp.writeFile(p + '.map', m.format());                  // all matches
  t = await openCopyTarget(fsp, p, size);
  assert.equal(t.resumed, true); assert.equal(t.map.total(FINISHED), 100 * S); await t.out.close();
});

test('a drive that is unplugged mid-copy stops the copy with a clear error, and the progress so far is saved', async () => {
  const disk = randomDisk(4 * 1024 * 1024, 9);
  const d = new FakeDrive(disk, [[3 * 1024 * 1024, 4 * S]]);
  d.onRead = (n) => { if (n === 20) d.gone = true; };
  const dir = await tmp();
  const imagePath = path.join(dir, 'x.img');
  const { out, map } = await openCopyTarget(fsp, imagePath, disk.length);
  let saved = 0;
  await assert.rejects(rescue({ source: d, out, map, sector: S, block: 64 * 1024, progressEvery: 0, saveMap: async () => { saved++; } }), (e) => e.code === 'GONE');
  await out.close();
  assert.ok(saved >= 1, 'the map was saved on the way out');
  assert.ok(map.total(FINISHED) >= 19 * 64 * 1024, 'what was copied is recorded');
  assert.ok((await fsp.readFile(imagePath)).subarray(0, 64 * 1024).equals(disk.subarray(0, 64 * 1024)), 'and kept in the image');
});

test('progress reports the phase, what is rescued, unreadable and still pending', async () => {
  const disk = randomDisk(2 * 1024 * 1024, 11);
  const seen = [];
  await run(new FakeDrive(disk, [[500 * S, 20 * S]]), { opts: { onProgress: (p) => seen.push(p) } });
  assert.ok(seen.length > 3);
  assert.ok(seen.every((p) => p.total === disk.length && p.done <= p.total));
  assert.ok(new Set(seen.map((p) => p.phase)).size >= 3, 'several phases were announced');
  const last = seen.at(-1);
  assert.equal(last.done + last.bad + last.pending, disk.length);
  assert.equal(last.bad, 20 * S);
  assert.equal(last.pending, 0);
});

// -- the reader the copy uses ---------------------------------------------------------------------------------

test('AlignedReader.rawRead: good bytes up to the bad sector come back, nothing is zero-filled, a gone drive throws', async () => {
  const data = randomDisk(S * 64, 3);
  const f = path.join(await tmp(), 'd.bin');
  await fsp.writeFile(f, data);
  const fh = await fsp.open(f, 'r');
  const flaky = { read: async (b, o, l, pos) => {
    for (let s = pos / S; s < (pos + l) / S; s++) if (s === 10) throw Object.assign(new Error('I/O error'), { code: 'EIO' });
    return fh.read(b, o, l, pos);
  } };
  const r = new AlignedReader(flaky, data.length, S);
  const buf = Buffer.alloc(S * 4);
  assert.equal(await r.rawRead(buf, 0), S * 4);
  assert.ok(buf.equals(data.subarray(0, S * 4)));
  assert.equal(await r.rawRead(Buffer.alloc(S), 10 * S), 0);
  await assert.rejects(r.rawRead(Buffer.alloc(100), 0), RangeError);
  await assert.rejects(r.rawRead(Buffer.alloc(S), 3), RangeError);
  assert.equal(r.badSectors, 0, 'the rescue decides what is bad, not the reader');
  const gone = new AlignedReader({ read: async () => { throw Object.assign(new Error('x'), { code: 'ENODEV' }); } }, S * 8, S);
  await assert.rejects(gone.rawRead(Buffer.alloc(S), 0), (e) => e.code === 'GONE');
  const slice = new SliceReader(new AlignedReader(fh, data.length, S), 8 * S, 16 * S);
  const sb = Buffer.alloc(2 * S);
  assert.equal(await slice.rawRead(sb, S), 2 * S);
  assert.ok(sb.equals(data.subarray(9 * S, 11 * S)));
  await assert.rejects(slice.rawRead(Buffer.alloc(S), 16 * S), RangeError);
  await fh.close();
});

test('an end-to-end copy of a file through AlignedReader with real read errors matches the source except the bad sectors', async () => {
  const data = randomDisk(S * 3000 + 100, 21);
  const dir = await tmp();
  const f = path.join(dir, 'src.bin');
  await fsp.writeFile(f, data);
  const fh = await fsp.open(f, 'r');
  const bad = new Set([10, 11, 400, 401, 402, 2999]);
  const flaky = { read: async (b, o, l, pos) => {
    // like a real device: bytes before the first bad sector arrive, then the read fails
    for (let s = Math.floor(pos / S); s < (pos + l) / S; s++) if (bad.has(s)) {
      const good = Math.max(0, s * S - pos);
      if (good > 0) return fh.read(b, o, good, pos);
      throw Object.assign(new Error('I/O error'), { code: 'EIO' });
    }
    return fh.read(b, o, l, pos);
  } };
  const reader = new AlignedReader(flaky, data.length, S);
  const imagePath = path.join(dir, 'copy.img');
  const { out, map } = await openCopyTarget(fsp, imagePath, reader.size);
  await rescue({ source: reader, out, map, sector: S, block: 64 * 1024, progressEvery: 0 });
  await out.close();
  await fh.close();
  const want = Buffer.from(data.subarray(0, reader.size));
  for (const s of bad) want.fill(0, s * S, s * S + S);
  assert.ok((await fsp.readFile(imagePath)).equals(want));
  assert.equal(map.unreadable(), bad.size * S);
});

// -- the same drives through the real YoImage, to make sure the port behaves identically -------------------------

const yoDir = path.join(__dirname, '..', '..', 'native', 'yoimage');
let yoBin = null;
try {
  if (spawnSync('go', ['version']).status === 0) {
    // On Windows `go build -o name` does not add .exe, and Node cannot launch a file without it.
    yoBin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fr-yo-')), process.platform === 'win32' ? 'yoimage.exe' : 'yoimage');
    execFileSync('go', ['build', '-o', yoBin, '.'], { cwd: yoDir, stdio: 'pipe' });
  }
} catch { yoBin = null; }

for (const sc of [
  { name: 'isolated sectors', size: 4 * 1024 * 1024, bad: [['700K', 3072], ['1536K', 512], ['3M', 1]], bytes: [[700 * 1024, 3072], [1536 * 1024, 512], [3 * 1024 * 1024, 1]] },
  { name: 'a dead area plus scattered sectors', size: 6 * 1024 * 1024, bad: [['1M', '256K'], ['4M', 512], ['5M', 4096]], bytes: [[1024 * 1024, 256 * 1024], [4 * 1024 * 1024, 512], [5 * 1024 * 1024, 4096]] },
]) {
  test(`same result as the real YoImage program: ${sc.name}`, { skip: !yoBin && 'Go is not installed' }, async () => {
    const disk = randomDisk(sc.size, 77);
    const dir = await tmp();
    const src = path.join(dir, 'src.img'), outGo = path.join(dir, 'go.img');
    await fsp.writeFile(src, disk);
    const spec = sc.bad.map(([a, b]) => `${a}+${b}`).join(',');
    const r = spawnSync(yoBin, [src, outGo, '--simulate-bad', spec], { encoding: 'utf8' });
    assert.ok(r.status === 0 || r.status === 2, `YoImage exited with status ${r.status}${r.error ? ` (could not start: ${r.error.message})` : ''}: ${r.stderr}`);
    const js = await run(new FakeDrive(disk, sc.bytes), { opts: { block: 1024 * 1024, minSkip: 64 * 1024, maxSkip: 64 * 1024 * 1024 } });
    assert.ok((await fsp.readFile(outGo)).equals(js.image), 'identical image');
    const goMap = RescueMap.parse(await fsp.readFile(outGo + '.map', 'utf8'), disk.length);
    assert.deepEqual(js.map.blocks, goMap.blocks, 'identical map');
  });
}
