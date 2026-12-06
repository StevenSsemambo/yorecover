// ZIP writer tests: archives written by our code must open with Python's own zipfile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ZipWriter, crc32 } from '../public/js/zip.js';

const hasPython = spawnSync('python3', ['--version']).status === 0;

function sink() {
  const parts = [];
  return { parts, write: async (c) => { parts.push(Buffer.from(c)); }, bytes: () => Buffer.concat(parts) };
}

async function* chunked(buf, size) {
  for (let i = 0; i < buf.length; i += size) yield new Uint8Array(buf.subarray(i, i + size));
}

function rnd(n, seed) {
  let s = seed >>> 0;
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; b[i] = s & 0xFF; }
  return b;
}

test('crc32 matches the known check value and is chainable', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
  const a = new TextEncoder().encode('1234'), b = new TextEncoder().encode('56789');
  assert.equal(crc32(b, crc32(a)), 0xCBF43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

function check(zipBytes, expected) {
  const dir = mkdtempSync(join(tmpdir(), 'zt-'));
  try {
    const zp = join(dir, 'a.zip');
    writeFileSync(zp, zipBytes);
    writeFileSync(join(dir, 'exp.json'), JSON.stringify(expected));
    const py = `
import zipfile, json, hashlib, sys
exp = json.load(open(${JSON.stringify(join(dir, 'exp.json'))}))
z = zipfile.ZipFile(${JSON.stringify(zp)})
assert z.testzip() is None, "CRC mismatch"
names = [i.filename for i in z.infolist()]
assert names == [e["name"] for e in exp], (names, [e["name"] for e in exp])
for e in exp:
    data = z.read(e["name"])
    assert len(data) == e["size"], (e["name"], len(data), e["size"])
    assert hashlib.sha256(data).hexdigest() == e["sha"], e["name"]
print("OK", len(names))
`;
    const r = spawnSync('python3', ['-c', py], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sha = (b) => createHash('sha256').update(b).digest('hex');

test('zip: several files, Unicode names, empty file, opens with Python zipfile', { skip: !hasPython }, async () => {
  const s = sink();
  const z = new ZipWriter(s);
  const files = [
    ['Docs/Long Document Name here.docx', rnd(100000, 1)],
    ['Okuyiga Ennyimba/Ekitabo ky’Abayizi ŋ ñ.txt', rnd(1500, 2)],
    ['empty.txt', Buffer.alloc(0)],
    ['_deleted/photo.jpg', rnd(3 * 1024 * 1024 + 17, 3)],
  ];
  for (const [name, data] of files) await z.addFile(name, data.length, new Date(2025, 5, 7, 12, 30, 10), chunked(data, 65536));
  await z.finish();
  check(s.bytes(), files.map(([name, d]) => ({ name, size: d.length, sha: sha(d) })));
});

test('zip64: forced with a tiny threshold, still readable', { skip: !hasPython }, async () => {
  const s = sink();
  const z = new ZipWriter(s, { zip64Threshold: 1000 });
  const files = [['small.txt', rnd(500, 4)], ['big one.bin', rnd(5000, 5)], ['big two.bin', rnd(70000, 6)]];
  for (const [name, d] of files) await z.addFile(name, d.length, null, chunked(d, 999));
  await z.finish();
  check(s.bytes(), files.map(([name, d]) => ({ name, size: d.length, sha: sha(d) })));
});

test('zip: many files (over 65535 entries uses zip64 end record)', { skip: !hasPython }, async () => {
  const s = sink();
  const z = new ZipWriter(s);
  const exp = [];
  for (let i = 0; i < 65600; i++) {
    const d = Buffer.from('f' + i);
    const name = 'n/' + i + '.txt';
    await z.addFile(name, d.length, null, chunked(d, 10));
    exp.push({ name, size: d.length, sha: sha(d) });
  }
  await z.finish();
  check(s.bytes(), exp);
});

test('zip: a cancelled file does not corrupt the archive of the files before it', { skip: !hasPython }, async () => {
  const s = sink();
  const z = new ZipWriter(s);
  const a = rnd(2000, 7), b = rnd(3000, 8);
  await z.addFile('a.bin', a.length, null, chunked(a, 100));
  await assert.rejects(z.addFile('cancelled.bin', 99999, null, (async function* () {
    yield new Uint8Array(10);
    throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
  })()), /Cancelled/);
  await z.addFile('b.bin', b.length, null, chunked(b, 100));
  await z.finish();
  check(s.bytes(), [{ name: 'a.bin', size: a.length, sha: sha(a) }, { name: 'b.bin', size: b.length, sha: sha(b) }]);
});
