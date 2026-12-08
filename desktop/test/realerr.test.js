'use strict';
// Real kernel read errors (EIO), made with FUSE, run through the real reader and the real rescue copy.
// Linux only, and needs /dev/fuse, fusermount and `pip install mfusepy`; it skips itself otherwise.
//   npm run test:fuse
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { AlignedReader } = require('../rawdisk.cjs');
const { RescueMap, rescue, FINISHED, BAD } = require('../rescue.cjs');

const S = 512;
const can = process.platform === 'linux' && fs.existsSync('/dev/fuse') && spawnSync('python3', ['-c', 'import mfusepy']).status === 0 && spawnSync('which', ['fusermount']).status === 0;
const BADR = [[1024 * 1024, 256 * 1024], [5 * 1024 * 1024 + 512, 1536]];     // 256 KB dead, and 3 bad sectors inside one 4 KB page

test('real EIO from the kernel: the copy isolates exactly the bad sectors with direct reads, and still finishes without them', { skip: !can && 'needs Linux, /dev/fuse, fusermount and mfusepy' }, async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fr-fuse-'));
  const backing = path.join(dir, 'backing.bin'), mnt = path.join(dir, 'mnt');
  const data = require('node:crypto').randomBytes(8 * 1024 * 1024);
  await fsp.writeFile(backing, data);
  await fsp.mkdir(mnt);
  const py = spawn('python3', [path.join(__dirname, 'fuse_faulty.py'), backing, mnt, ...BADR.map(([a, n]) => `${a}+${n}`)], { stdio: 'ignore' });
  const img = path.join(mnt, 'disk.img');
  try {
    for (let i = 0; i < 50 && !fs.existsSync(img); i++) await new Promise((r) => setTimeout(r, 100));
    if (!fs.existsSync(img)) return t.skip('the faulty file system could not be mounted in this environment');

    // 1. the kernel really does return EIO, and Node reports it as an ordinary read error
    const probe = await fsp.open(img, 'r');
    await assert.rejects(probe.read(Buffer.alloc(S), 0, S, 5 * 1024 * 1024 + 512), (e) => e.code === 'EIO');
    await probe.close();

    const run = async (direct) => {
      const out = path.join(dir, direct ? 'direct.img' : 'buffered.img');
      const reader = direct ? await AlignedReader.openDirect(fsp, img, data.length, S) : new AlignedReader(await fsp.open(img, 'r'), data.length, S);
      assert.ok(reader, 'reader opened');
      assert.equal(!!reader.direct, direct);
      const fh = await fsp.open(out, 'w'); await fh.truncate(data.length);
      const map = new RescueMap(data.length);
      await rescue({ source: reader, out: fh, map, sector: S, retries: 1, progressEvery: 0 });
      await fh.close(); await reader.fh.close();
      return { map, image: await fsp.readFile(out) };
    };
    const d = await run(true), b = await run(false);

    // 2. with direct reads, exactly the bytes that fail are lost: 256 KB plus the three bad sectors
    const want = 256 * 1024 + 3 * S;
    assert.equal(d.map.unreadable(), want, 'direct: only the truly bad sectors are lost');
    assert.ok(d.map.blocks.every((x) => x.st === FINISHED || x.st === BAD));
    const expectImg = Buffer.from(data);
    expectImg.fill(0, 1024 * 1024, 1024 * 1024 + 256 * 1024);
    expectImg.fill(0, 5 * 1024 * 1024 + 512, 5 * 1024 * 1024 + 2048);
    assert.ok(d.image.equals(expectImg), 'direct: every readable byte is copied, every unreadable one is zero');

    // 3. ordinary cached reads lose the whole 4 KB page around the bad sectors: this is why direct reads are used
    assert.equal(b.map.unreadable(), 256 * 1024 + 4096, 'buffered: the healthy sectors next to a bad one are lost with it');
    assert.ok(b.map.unreadable() > d.map.unreadable());
  } finally {
    py.kill();
    spawnSync('fusermount', ['-u', '-z', mnt]);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
