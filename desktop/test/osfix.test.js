'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const o = require('../osfix.cjs');

const win = { path: '\\\\.\\PHYSICALDRIVE2', size: 16000000000, name: 'Kingston', sector: 512, platform: 'win32', partitions: [] };
const lin = { path: '/dev/sdb', size: 16000000000, name: 'Kingston', sector: 512, platform: 'linux', partitions: [{ devicePath: '/dev/sdb1', fs: 'vfat', size: 15e9 }] };

function fakeWin(state) {
  const log = [];
  const st = { offline: false, readOnly: false, parts: [{ number: 1, letter: 'E', type: 'IFS', size: 15e9 }], ...state };
  const out = () => [`OFFLINE=${st.offline ? 'True' : 'False'}`, `READONLY=${st.readOnly ? 'True' : 'False'}`, ...st.parts.map((p) => `PART=${p.number}|${p.letter}|${p.type}|${p.size}`)].join('\r\n');
  return { log, st, ex: {
    ps: async (script) => {
      log.push(['ps', script]);
      if (/Set-Disk -Number \d+ -IsOffline \$false/.test(script) && !/IsReadOnly/.test(script)) st.offline = false;
      if (/IsReadOnly \$false/.test(script)) { st.readOnly = false; st.offline = false; }
      const m = /Add-PartitionAccessPath -DiskNumber \d+ -PartitionNumber (\d+)/.exec(script);
      if (m) st.parts.find((p) => p.number === Number(m[1])).letter = 'F';
      return script.includes('OFFLINE=') ? out() : 'DONE';
    },
    cmd: async (f, a) => { log.push(['cmd', f, ...a]); if (st.chkdsk) { const e = new Error('x'); e.code = st.chkdsk; throw e; } return ''; },
  } };
}

test('windows scripts repeat the system-disk, size and bus checks', () => {
  for (const s of [o.winStateScript(win), o.winFixScript(win, { id: 'offline' }), o.winFixScript(win, { id: 'readonly' }), o.winFixScript(win, { id: 'noletter-1' })]) {
    assert.match(s, /IsSystem -or \$d\.IsBoot/); assert.match(s, /Abs\(\[int64\]\$d\.Size - 16000000000\) -gt 70000000/); assert.match(s, /'USB', 'SD', 'MMC'/);
    assert.match(s, /Get-Disk -Number 2\b/);
  }
  assert.throws(() => o.winFixScript(win, { id: 'weird' }), /Unknown/);
});

test('state parsing and diagnosis', () => {
  const st = o.parseWinState('OFFLINE=True\r\nREADONLY=True\r\nPART=1||IFS|15000000000\r\nPART=2||Reserved|16777216\r\nPART=3|G|IFS|500000');
  assert.equal(st.offline, true); assert.equal(st.parts.length, 3);
  const ids = o.diagnoseState({ platform: 'win32', ...st }).map((i) => i.id);
  assert.deepEqual(ids, ['offline', 'readonly', 'noletter-1'], 'reserved, lettered and tiny partitions are not offered');
  assert.deepEqual(o.diagnoseState({ platform: 'win32', offline: false, readOnly: false, parts: [{ number: 1, letter: 'E', type: 'IFS', size: 1e9 }] }), []);
  assert.deepEqual(o.diagnoseState({ platform: 'linux', offline: false, readOnly: true, parts: [] }).map((i) => i.id), ['readonly']);
});

test('windows: each quick fix runs once, then the drive is looked at again and the problem is gone', async () => {
  for (const [state, id] of [[{ offline: true }, 'offline'], [{ readOnly: true }, 'readonly'], [{ parts: [{ number: 1, letter: '', type: 'IFS', size: 15e9 }] }, 'noletter-1']]) {
    const f = fakeWin(state);
    const r = await o.applyQuick(win, id, f.ex);
    assert.equal(r.fixed, true, id);
    assert.equal(r.after.issues.length, 0, id);
    assert.equal(f.log.filter(([k, s]) => k === 'ps' && /DONE|Add-Partition|Set-Disk/.test(s) && !/OFFLINE=/.test(s)).length, 1, 'one change');
  }
  const f = fakeWin({});
  await assert.rejects(o.applyQuick(win, 'offline', f.ex), /no longer found/);
  assert.equal(f.log.some(([, s]) => /Set-Disk|Add-Partition/.test(s || '')), false, 'nothing is run for a problem that is not there');
});

test('a fix that did not work is reported as not fixed', async () => {
  const f = fakeWin({ readOnly: true });
  const ps = f.ex.ps;
  f.ex.ps = async (s) => (/IsReadOnly \$false/.test(s) ? 'DONE' : ps(s));       // the flag does not clear
  const r = await o.applyQuick(win, 'readonly', f.ex);
  assert.equal(r.fixed, false);
});

test('windows chkdsk: scan never fixes; fix uses /x; every exit code is understood', async () => {
  const run = async (code, fix) => { const f = fakeWin({ chkdsk: code }); const r = await o.fsCheck(win, { fix }, f.ex); return { r, log: f.log.filter(([k]) => k === 'cmd') }; };
  let x = await run(0, false); assert.equal(x.r[0].status, 'clean'); assert.deepEqual(x.log[0], ['cmd', 'chkdsk.exe', 'E:']);
  x = await run(3, false); assert.equal(x.r[0].status, 'errors');
  x = await run(2, false); assert.equal(x.r[0].status, 'failed');
  x = await run(1, true); assert.equal(x.r[0].status, 'fixed'); assert.deepEqual(x.log[0], ['cmd', 'chkdsk.exe', 'E:', '/x']);
  x = await run(3, true); assert.equal(x.r[0].status, 'failed'); assert.match(x.r[0].line, /copy your files/);
  const off = fakeWin({ offline: true }); assert.match((await o.fsCheck(win, {}, off.ex))[0].line, /offline/);
  const none = fakeWin({ parts: [{ number: 1, letter: '', type: 'IFS', size: 15e9 }] }); assert.equal((await o.fsCheck(win, {}, none.ex))[0].status, 'unsupported');
});

test('linux: right tool per file system, unmount first, scan is read-only', async () => {
  const log = [];
  const ex = { ps: async () => '', cmd: async (f, a) => { log.push([f, ...a]); return f === 'blockdev' ? '0\n' : ''; } };
  const r = await o.fsCheck(lin, { fix: false }, ex);
  assert.equal(r[0].status, 'clean');
  assert.deepEqual(log.filter((l) => l[0] !== 'blockdev'), [['umount', '/dev/sdb1'], ['fsck.vfat', '-n', '/dev/sdb1']]);
  log.length = 0;
  await o.fsCheck({ ...lin, partitions: [{ devicePath: '/dev/sdb1', fs: 'exfat' }] }, { fix: true }, ex);
  assert.deepEqual(log.pop(), ['fsck.exfat', '-p', '/dev/sdb1']);
  log.length = 0;
  await o.fsCheck({ ...lin, partitions: [{ devicePath: '/dev/sdb1', fs: 'ntfs' }] }, { fix: false }, ex);
  assert.deepEqual(log.pop(), ['ntfsfix', '-n', '/dev/sdb1']);
  log.length = 0;
  await o.fsCheck({ ...lin, partitions: [{ devicePath: '/dev/sdb1', fs: 'ext4' }] }, { fix: true }, ex);
  assert.deepEqual(log.pop(), ['e2fsck', '-p', '-f', '/dev/sdb1']);
});

test('linux: exit codes, missing tools, unknown file systems, odd device names', async () => {
  const mk = (code, extra = {}) => ({ ps: async () => '', cmd: async (f) => { if (f === 'blockdev' || f === 'umount') return '0'; const e = new Error('x'); Object.assign(e, { code }, extra); if (code === 0) return ''; throw e; } });
  assert.equal((await o.fsCheck(lin, { fix: false }, mk(1)))[0].status, 'errors');
  assert.equal((await o.fsCheck(lin, { fix: false }, mk(8)))[0].status, 'failed');
  assert.equal((await o.fsCheck(lin, { fix: true }, mk(1)))[0].status, 'fixed');
  assert.equal((await o.fsCheck(lin, { fix: true }, mk(4)))[0].status, 'failed');
  assert.match((await o.fsCheck(lin, {}, mk('ENOENT')))[0].line, /not installed/);
  assert.equal((await o.fsCheck({ ...lin, partitions: [{ devicePath: '/dev/sdb1', fs: 'btrfs' }] }, {}, mk(0)))[0].status, 'unsupported');
  assert.equal(o.linuxVolumes({ partitions: [{ devicePath: '/dev/sdb1; rm -rf /' }, { devicePath: '/dev/mmcblk0p1' }, { devicePath: '/etc/passwd' }] }).length, 1);
  assert.equal((await o.fsCheck({ ...lin, partitions: [] }, {}, mk(0)))[0].status, 'unsupported');
});

test('linux read-only flag: cleared with blockdev --setrw and checked again', async () => {
  let ro = '1'; const log = [];
  const ex = { ps: async () => '', cmd: async (f, a) => { log.push([f, ...a]); if (a[0] === '--setrw') ro = '0'; return f === 'blockdev' && a[0] === '--getro' ? ro + '\n' : ''; } };
  const r = await o.applyQuick(lin, 'readonly', ex);
  assert.equal(r.fixed, true);
  assert.ok(log.some((l) => l.join(' ') === 'blockdev --setrw /dev/sdb'));
});
