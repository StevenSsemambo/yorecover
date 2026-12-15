'use strict';
// The "files became shortcuts" fix, on an in-memory drive: what is moved, what is shown again, what is left alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const sf = require('../shortcutfix.cjs');
const { A } = sf;

const lnk = (target) => Buffer.concat([Buffer.alloc(76), Buffer.from(target, 'utf16le')]);

class MemLayer {
  constructor(files) { this.files = new Map(Object.entries(files)); this.dirs = new Set(['E:\\']); this.log = []; }
  async list(dir) {
    const d = dir.replace(/\\$/, '');
    return [...this.files].filter(([p]) => p.slice(0, p.lastIndexOf('\\')) === d)
      .map(([p, f]) => ({ name: p.slice(p.lastIndexOf('\\') + 1), attrs: f.attrs, size: (f.bytes || Buffer.alloc(0)).length }));
  }
  async readHead(p) { return this.files.get(p).bytes; }
  async setVisible(p) { const f = this.files.get(p); f.attrs &= ~(A.HIDDEN | A.SYSTEM | A.READONLY); this.log.push(['show', p]); }
  async move(a, b) { this.files.set(b, this.files.get(a)); this.files.delete(a); this.log.push(['move', a, b]); }
  async mkdir(p) { this.files.set(p, { attrs: A.DIR }); }
}
function drive_() {
  const l = new MemLayer({});
  const base = {
    'E:\\Photos': { attrs: A.DIR | A.HIDDEN },
    'E:\\Work 2026': { attrs: A.DIR | A.HIDDEN | A.SYSTEM },
    'E:\\Photos.lnk': { attrs: 0, bytes: lnk('%windir%\\system32\\cmd.exe /c start %cd%\\usbguard.vbs & start explorer Photos') },
    'E:\\Work 2026.lnk': { attrs: 0, bytes: lnk('C:\\Windows\\System32\\wscript.exe usbguard.vbs') },
    'E:\\usbguard.vbs': { attrs: A.HIDDEN, bytes: Buffer.from('x') },
    'E:\\autorun.inf': { attrs: A.HIDDEN, bytes: Buffer.from('[autorun]') },
    'E:\\System Volume Information': { attrs: A.DIR | A.HIDDEN | A.SYSTEM },
    'E:\\$RECYCLE.BIN': { attrs: A.DIR | A.HIDDEN | A.SYSTEM },
    'E:\\report.docx': { attrs: A.HIDDEN, bytes: Buffer.from('doc') },
    'E:\\My shortcut.lnk': { attrs: 0, bytes: lnk('E:\\Documents\\report.docx') },
    'E:\\portable.exe': { attrs: 0, bytes: Buffer.from('MZ') },
  };
  l.files = new Map(Object.entries(base));
  return l;
}

test('finds the virus pieces and leaves the person\'s own things alone', async () => {
  const p = await sf.scan(drive_(), 'E:\\');
  assert.deepEqual(p.quarantine.map((q) => q.name).sort(), ['Photos.lnk', 'Work 2026.lnk', 'autorun.inf', 'usbguard.vbs']);
  assert.deepEqual(p.unhide.map((q) => q.name).sort(), ['Photos', 'Work 2026', 'report.docx']);
  assert.ok(p.lines.length >= 2);
});

test('fix: moves the bad items (renamed, never run), shows the folders again, touches nothing else', async () => {
  const l = drive_();
  const r = await sf.fix(l, 'E:\\');
  assert.equal(r.moved, 4); assert.equal(r.shown, 3); assert.deepEqual(r.failed, []);
  assert.ok(l.files.has('E:\\YoRecover-removed-viruses\\Photos.lnk.removed'));
  assert.ok(!l.files.has('E:\\Photos.lnk') && !l.files.has('E:\\usbguard.vbs'), 'nothing is left where it could run');
  for (const n of ['Photos', 'Work 2026', 'report.docx']) assert.equal(l.files.get('E:\\' + n).attrs & (A.HIDDEN | A.SYSTEM), 0, n);
  assert.ok(l.files.get('E:\\System Volume Information').attrs & A.HIDDEN, 'system folders stay hidden');
  assert.ok(l.files.has('E:\\My shortcut.lnk') && l.files.has('E:\\portable.exe'));
  assert.ok(![...l.files.keys()].some((k) => /^E:\\[^\\]*$/.test(k) && /\.(vbs|inf)$/.test(k)), 'no script or autorun left in the top folder');
  const again = await sf.scan(l, 'E:\\');
  assert.equal(again.quarantine.length + again.unhide.length, 0, 'a second run finds nothing');
});

test('a clean drive is reported as clean and nothing changes', async () => {
  const l = new MemLayer({ 'E:\\Docs': { attrs: A.DIR }, 'E:\\a.txt': { attrs: 0, bytes: Buffer.from('a') } });
  const r = await sf.fix(l, 'E:\\');
  assert.equal(r.moved + r.shown, 0);
  assert.equal(l.log.length, 0);
  assert.match(r.plan.lines.join(' '), /Nothing here looks like/);
});

test('a visible program named like a folder is flagged; one with a different name is not', () => {
  const e = (name, attrs = 0) => ({ name, attrs, size: 10 });
  const p = sf.analyse([e('Music', A.DIR), e('Music.exe'), e('tool.exe')]);
  assert.deepEqual(p.quarantine.map((q) => q.name), ['Music.exe']);
  assert.equal(sf.analyse([e('Music', A.DIR), e('Music.lnk')], { 'Music.lnk': lnk('C:\\Program Files\\x\\music.exe') }).quarantine.length, 1, 'a shortcut with a folder\'s name that runs an .exe');
  assert.equal(sf.analyse([e('x.lnk')], { 'x.lnk': lnk('C:\\Program Files\\x\\x.exe') }).quarantine.length, 0, 'a person\'s own shortcut to a program');
});

test('name clashes in the quarantine folder do not overwrite earlier items', async () => {
  const l = drive_();
  l.files.set('E:\\YoRecover-removed-viruses', { attrs: A.DIR });
  l.files.set('E:\\YoRecover-removed-viruses\\autorun.inf.removed', { attrs: 0, bytes: Buffer.from('older') });
  await sf.fix(l, 'E:\\');
  assert.equal(l.files.get('E:\\YoRecover-removed-viruses\\autorun.inf.removed').bytes.toString(), 'older');
  assert.ok(l.files.has('E:\\YoRecover-removed-viruses\\autorun.inf.removed1'));
});

test('one item failing does not stop the rest, and is reported', async () => {
  const l = drive_();
  const move = l.move.bind(l);
  l.move = async (a, b) => { if (a.endsWith('Photos.lnk')) throw new Error('in use'); return move(a, b); };
  const r = await sf.fix(l, 'E:\\');
  assert.equal(r.moved, 3);
  assert.match(r.failed[0], /Photos\.lnk: in use/);
});

test('only a bare drive letter is accepted as the place to work', () => {
  assert.equal(sf.rootFor('e:'), 'E:\\');
  for (const bad of ['E:\\Windows', 'C:\\..', '', null, '\\\\server\\share', 'EE:']) assert.throws(() => sf.rootFor(bad), /drive letter/);
});
