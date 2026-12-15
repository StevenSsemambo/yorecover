'use strict';
// Runs the real desktop app (needs a display: xvfb-run -a node test/e2e.cjs) against a loop device made from
// a test disk image, which stands in for a USB stick. Linux, root, losetup and playwright are required.
// Dialogs are replaced so no human has to click them.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { _electron } = require('playwright-core');

const root = path.join(__dirname, '..', '..');
const IMAGE = process.env.FR_IMAGE || 'fat32';        // fat32 (default) or ntfs
const expected = IMAGE === 'ntfs'
  ? JSON.parse(fs.readFileSync(path.join(root, 'testdata', 'ntfs-expected.json'), 'utf8'))
  : JSON.parse(fs.readFileSync(path.join(root, 'testdata', 'expected.json'), 'utf8')).fs.fat32;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-e2e-'));
const imgPath = path.join(work, 'stick.img');
fs.writeFileSync(imgPath, zlib.gunzipSync(fs.readFileSync(path.join(root, 'testdata', IMAGE + '.img.gz'))));
const loop = execFileSync('losetup', ['-f', '--show', imgPath]).toString().trim();
let app;
let failed = false;

const ok = (m) => console.log('  ok   ' + m);

(async () => {
  try {
    app = await _electron.launch({
      // FR_EXE=path/to/packaged/app tests the built app instead of the source
      executablePath: process.env.FR_EXE || path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron'),
      args: process.env.FR_EXE ? ['--no-sandbox', '--disable-gpu'] : ['--no-sandbox', '--disable-gpu', path.join(__dirname, '..')],
      env: { ...process.env, YORECOVER_ALLOW_LOOP: '1' },
    });
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

    await page.waitForSelector('body.is-desktop');
    ok('app opens in desktop mode');
    assert.equal(await page.isVisible('#how'), false);
    assert.equal(await page.isVisible('.web-only'), false);

    // The start screen asks what to recover from; a drive is then picked from the list, disk by disk.
    await page.waitForSelector('#view-home:not([hidden])');
    assert.equal(await page.locator('#view-home .card').count(), 4);
    await page.click('[data-go=drives]');
    await page.waitForSelector('.disk');
    // Other loop devices (snap packages on CI runners) carry the same "Disk image" name, so pick ours by its path.
    const listed = await page.evaluate(() => window.yorecoverDesktop.listDrives());
    const idx = listed.findIndex((d) => d.path === loop);
    assert.ok(idx >= 0, 'the loop device is in the drive list');
    assert.equal(await page.locator('.disk').count(), listed.length, 'every disk is shown, grouped, not hidden behind a box');
    const disk = page.locator('.disk').nth(idx);
    const row = disk.locator('.vol-whole');       // a loop device has no partitions, so the whole-disk scan is its button
    assert.equal(await row.count(), 1);
    ok('start screen, then the drive list with each disk grouped');

    await row.locator('button').click();
    await page.waitForSelector('#results:not([hidden])', { timeout: 60000 });
    await page.waitForFunction(() => !document.querySelector('#busy') || document.querySelector('#busy').hidden, null, { timeout: 60000 });
    const nRows = await page.locator('#rows tr').count();
    assert.ok(nRows >= Object.keys(expected.live).length, 'rows ' + nRows);
    assert.equal(await page.isVisible('#btn-image'), true);
    ok(`scanned the drive directly: ${nRows} files listed`);

    // Save to a folder
    const outDir = fs.mkdtempSync(path.join(work, 'out-'));
    await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, outDir);
    await page.check('#select-all');
    await page.check('input[name="dest"][value="folder"]');
    await page.click('#save');
    await page.waitForSelector('#sv-done:not([hidden])', { timeout: 60000 });
    assert.equal(await page.textContent('#sv-title'), 'Files saved');
    const live = Object.entries(expected.live);
    for (const [p, m] of live) {
      const f = path.join(outDir, ...p.split('/'));
      assert.ok(fs.existsSync(f), 'missing ' + p);
      assert.equal(sha(fs.readFileSync(f)), m.sha256, p);
    }
    assert.ok(fs.existsSync(path.join(outDir, 'recovery_report.csv')));
    ok(`${live.length} files saved to a folder, every one identical to the original`);
    await page.click('#sv-done');

    // Save as ZIP
    const zipPath = path.join(work, 'out.zip');
    await app.evaluate(({ dialog }, z) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: z }); }, zipPath);
    await page.check('input[name="dest"][value="zip"]');
    await page.click('#save');
    await page.waitForSelector('#sv-done:not([hidden])', { timeout: 60000 });
    const listing = execFileSync('unzip', ['-Z1', zipPath]).toString().split('\n');
    for (const [p] of live) assert.ok(listing.includes(p), 'zip lacks ' + p);
    execFileSync('unzip', ['-tq', zipPath]);
    ok('ZIP written and passes unzip -t');
    await page.click('#sv-done');

    // Disk copy, then recover from the copy
    const copyPath = path.join(work, 'copy.img');
    await app.evaluate(({ dialog }, c) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: c }); }, copyPath);
    await page.click('#btn-image');
    await page.waitForSelector('#btn-usecopy:not([hidden])', { timeout: 60000 });
    assert.equal(sha(fs.readFileSync(copyPath)), sha(fs.readFileSync(imgPath)));
    ok('disk copy is byte-identical to the drive');
    const mapText = fs.readFileSync(copyPath + '.map', 'utf8');
    assert.match(mapText, /0x[0-9A-F]+  0x[0-9A-F]+  \+/);
    ok('bad-sector map written next to the copy');
    // A copy that was stopped half-way continues when the same file is chosen again, and finishes as an exact copy
    {
      const whole = fs.readFileSync(imgPath);
      const half = Math.floor(whole.length / 2 / 512) * 512;
      const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(8, '0');
      fs.writeFileSync(copyPath, Buffer.concat([whole.subarray(0, half), Buffer.alloc(whole.length - half)]));
      fs.writeFileSync(copyPath + '.map', `# Mapfile.\n${hex(half)}     ?               1\n${hex(0)}  ${hex(half)}  +\n${hex(half)}  ${hex(whole.length - half)}  ?\n`);
      await page.click('#btn-image');
      for (let i = 0; i < 120 && sha(fs.readFileSync(copyPath)) !== sha(whole); i++) await new Promise((r) => setTimeout(r, 250));
      assert.equal(sha(fs.readFileSync(copyPath)), sha(whole));
      await page.waitForFunction(() => /is saved/.test(document.querySelector('#status').textContent), null, { timeout: 30000 });
      assert.match(fs.readFileSync(copyPath + '.map', 'utf8'), /0x00000000  0x[0-9A-F]+  \+\n$/);
      ok('a half-finished copy continues from its map and ends identical to the drive');
    }
    await page.click('#btn-usecopy');
    await page.waitForFunction((n) => document.querySelectorAll('#rows tr').length >= n, live.length, { timeout: 60000 });
    assert.equal(await page.isVisible('#btn-image'), false);
    ok('recovering from the copy works');
    await page.waitForFunction(() => /Map loaded/.test(document.querySelector('#status').textContent), null, { timeout: 30000 });
    ok('the copy\'s map was loaded automatically');

    // The content search and the fingerprint run in a background worker; it must be able to read the drive too
    await page.click('#btn-carve');
    await page.waitForFunction(() => !document.querySelector('#busy') || document.querySelector('#busy').hidden, null, { timeout: 60000 });
    await page.evaluate(() => { document.querySelector('details.adv').open = true; });   // the fingerprint button is under "Advanced tools"
    await page.click('#btn-hash');
    await page.waitForFunction(() => /SHA-256 of/.test(document.querySelector('#hash-out').textContent), null, { timeout: 60000 });
    const hashed = (await page.textContent('#hash-out')).match(/[0-9a-f]{64}/)[0];
    assert.equal(hashed, sha(fs.readFileSync(copyPath)));
    ok('background worker reads the drive: fingerprint matches the disk copy');

    // Back to the drive list
    await page.click('#btn-back');
    await page.waitForSelector('#drive-empty:not([hidden])');
    ok('can go back and choose another drive');

    assert.deepEqual(errors.filter((e) => !/Autofill|dbus/i.test(e)), []);
    ok('no errors in the page console');

    // The page cannot reach arbitrary files or the network
    const csp = await page.evaluate(() => fetch('https://example.com').then(() => 'reached', () => 'blocked'));
    assert.equal(csp, 'blocked');
    const api = await page.evaluate(() => Object.keys(window.yorecoverDesktop).sort());
    assert.ok(!api.includes('readFile') && !api.includes('openPath'));
    const refused = await page.evaluate(() => window.yorecoverDesktop.openDrive('/etc/passwd').then(() => 'opened', (e) => e.message));
    assert.notEqual(refused, 'opened');
    ok('page is network-blocked and cannot open drives that were not listed');

  } catch (e) {
    failed = true;
    console.error('FAILED:', e && e.stack || e);
  } finally {
    if (app) await app.close().catch(() => {});
    try { execFileSync('losetup', ['-d', loop]); } catch { /* ignore */ }
    fs.rmSync(work, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
  }
})();
