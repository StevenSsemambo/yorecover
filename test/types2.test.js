// The extra carving types, checked against real sample files (testdata/types, made by
// python/make_type_fixtures.py). Each sample is placed on a fake disk between runs of random bytes,
// and the scanner must find it at exactly that place with exactly that size and kind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as E from '../public/js/engine/index.js';
// Samples: testdata/types (ffmpeg, ImageMagick; AMR and RAR built from the specification, see python/make_type_fixtures.py)

const dir = new URL('../testdata/types/', import.meta.url);
const files = Object.fromEntries(readdirSync(dir).map((f) => [f, new Uint8Array(readFileSync(new URL(f, dir)))]));
const sha = (b) => createHash('sha256').update(b).digest('hex');

// name -> the kind it should be reported as
const KIND = {
  'music_id3.mp3': 'mp3', 'music_raw.mp3': 'mp3', 'video.webm': 'webm', 'video.mkv': 'mkv', 'photo.tiff': 'tif',
  'voice.amr': 'amr', 'archive4.rar': 'rar', 'archive5.rar': 'rar',
};
const BUILT_FROM_SPEC = new Set(['voice.amr', 'archive4.rar', 'archive5.rar']);

function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }
function noise(n, r) {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (r() * 256) | 0;
  // stray bytes must never look like the start of a file at a sector boundary
  for (let i = 0; i < n; i += 512) b[i] = 0x55;
  return b;
}

function buildDisk(names, { gap = true, seed = 11 } = {}) {
  const r = rng(seed);
  const parts = [], placed = [];
  let pos = 0;
  const push = (b) => { parts.push(b); pos += b.length; };
  push(noise(2048, r));
  for (const n of names) {
    const f = files[n];
    placed.push({ name: n, offset: pos, size: f.length });
    push(f);
    const pad = (512 - (pos % 512)) % 512;
    if (pad) push(noise(pad, r));
    if (gap) push(noise(1024 + 512 * ((r() * 6) | 0), r));
  }
  push(noise(2048, r));
  const disk = new Uint8Array(pos);
  let o = 0;
  for (const p of parts) { disk.set(p, o); o += p.length; }
  return { disk, placed };
}

const find = (disk) => E.findFiles(E.bufferSource(disk), {});


test('every sample file is found at its exact place, size and kind, with identical bytes', async () => {
  const names = Object.keys(KIND);
  const { disk, placed } = buildDisk(names);
  const found = await find(disk);
  for (const p of placed) {
    const hit = found.find((f) => f.offset === p.offset);
    assert.ok(hit, `${p.name}: not found`);
    assert.equal(hit.type, KIND[p.name], `${p.name}: kind`);
    assert.equal(hit.size, p.size, `${p.name}: size ${hit.size} != ${p.size}`);
    assert.equal(sha(disk.subarray(hit.offset, hit.offset + hit.size)), sha(files[p.name]), `${p.name}: bytes`);
  }
  assert.equal(found.length, placed.length, 'no extra files: ' + JSON.stringify(found.filter((f) => !placed.some((p) => p.offset === f.offset))));
});

test('files stored back to back (no gap) are split correctly', async () => {
  const names = ['music_id3.mp3', 'archive5.rar', 'video.webm', 'archive4.rar', 'voice.amr'];
  const { disk, placed } = buildDisk(names, { gap: false });
  const found = await find(disk);
  for (const p of placed) {
    const hit = found.find((f) => f.offset === p.offset);
    assert.ok(hit, p.name);
    assert.equal(hit.size, p.size, p.name);
  }
});

test('a file cut short is never reported as complete', async () => {
  // these formats carry their own size or end marker, so a cut file must be refused outright
  for (const n of ['video.webm', 'video.mkv', 'photo.tiff', 'archive4.rar', 'archive5.rar']) {
    const f = files[n];
    const cut = f.subarray(0, Math.floor(f.length * 0.6));
    const disk = new Uint8Array(4096 + cut.length + 2048);
    disk.set(noise(4096, rng(3)));
    disk.set(cut, 4096);
    disk.set(noise(2048, rng(4)), 4096 + cut.length);
    assert.deepEqual(await find(disk), [], `${n} cut short should not be found`);
  }
});

test('random data and zeros produce nothing', async () => {
  const r = rng(99);
  const a = noise(4 * 1024 * 1024, r);
  assert.deepEqual(await find(a), []);
  assert.deepEqual(await find(new Uint8Array(2 * 1024 * 1024)), []);
});

test('type names can be chosen on the command line', () => {
  assert.deepEqual(E.selectTypes(['mp3', 'rar']).map((t) => t.name), ['mp3', 'rar']);
  assert.throws(() => E.selectTypes(['nope']));
});

test('the built-from-spec samples are labelled as such', () => {
  for (const n of BUILT_FROM_SPEC) assert.ok(files[n], n);
});
