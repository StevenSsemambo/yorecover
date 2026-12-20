// YoRecover app: opens a disk copy, lists what can be recovered, saves it.
// File names come from an untrusted disk, so everything is inserted as plain text
// (textContent / createElement), never as HTML.

import * as E from './engine/index.js';
import {
  caps, FolderSink, ZipSink, SingleSink, openZipTarget, openSingleTarget, TooBigForMemory, csvEscape,
} from './sinks.js';
import { D, desktopTarget, pickDesktopFolder } from './desktop.js';
import { sortItems, itemDate } from './sort.js';

if (D) document.body.classList.add('is-desktop');

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const MB = 1024 * 1024;
const PAGE = 300;

const APP_VERSION = '1.1.0';
const PHOTO = new Set(['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'avif', 'tif', 'tiff', 'cr2', 'nef', 'arw', 'dng']);
const MEDIA = new Set(['mp4', 'm4v', 'mov', '3gp', '3g2', 'm4a', 'ogg', 'opus', 'wav', 'avi', 'mp3', 'amr', 'mkv', 'webm', 'flac']);
const THUMB_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp']);
const CHECK_EXT = new Set([...THUMB_EXT, 'zip', 'docx', 'xlsx', 'pptx', 'odf', 'apk', 'jar', 'ogg', 'opus', '7z']);
const MEDIA_MIME = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', mp3: 'audio/mpeg' };
const AUDIO = new Set(['m4a', 'ogg', 'opus', 'wav', 'mp3']);
const DOCS = new Set(['pdf', 'doc', 'docx', 'msg', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'odf', 'txt', 'rtf', 'csv', 'md']);
const TEXTY = new Set(['txt', 'csv', 'md', 'log', 'json', 'xml', 'html', 'htm', 'ini', 'tsv', 'srt']);
const IMG_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp' };

const COND_LABEL = {
  good: 'Complete',
  check: 'Check that it opens',
  deleted: 'Deleted',
  deletedcheck: 'Deleted, may be damaged',
  lost: 'Cannot be recovered',
  unsupported: 'Compressed or encrypted: not supported yet',
};
const COND_CLASS = { good: 'good', check: 'check', deleted: 'deleted', deletedcheck: 'deleted', lost: 'lost', unsupported: 'lost' };
const isLost = (it) => it.cond === 'lost' || it.cond === 'unsupported';

const PHASE = {
  volumes: 'Looking for your files on the drive',
  folders: 'Looking for lost folders',
  ntfs: 'Reading the list of files on the drive',
  ext4: 'Reading the list of files on the drive',
  ext4journal: 'Looking for deleted files',
  scan: 'Searching the drive for photos and documents',
  check: 'Checking what was found',
  hash: 'Creating a fingerprint of the disk copy',
};

const state = {
  disk: null, copy: null, focus: null,   // desktop only: the drive or copy being read, and the copy just made
  file: null, src: null, volumes: [],
  items: [], keys: new Set(), startOffsets: new Set(), carveCounts: {}, dupes: 0,
  selected: new Set(), filter: 'all', sort: 'found', q: '', shown: PAGE, filtered: [], busyBase: '',
  busy: false, ctrl: null, job: null, carved: false, deep: false, saving: false, scanFrac: 0,
  gen: 0, imageHash: null, map: null,
};

// -- helpers ---------------------------------------------------------------------------

const extOf = (name) => {
  const i = name.lastIndexOf('.');
  const e = i > 0 ? name.slice(i + 1).toLowerCase() : '';
  return e.length <= 8 ? e : '';
};
const catOf = (ext) => (PHOTO.has(ext) ? 'photos' : MEDIA.has(ext) ? 'media' : DOCS.has(ext) ? 'docs' : 'other');
const fmtDate = (d) => (d ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const fmtDateTime = (d) => d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function friendly(e) {
  if (e && (e.name === 'NotReadableError' || e.name === 'NotFoundError')) {
    return 'The disk copy can no longer be read. Check that the file is still where it was, then open it again.';
  }
  return 'Something went wrong while reading the disk copy' + (e && e.message ? ': ' + e.message : '.');
}

function setStatus(text) { $('#status').textContent = text; }

/** The progress bar on the desktop app: 1 Choose, 2 Scan, 3 Pick files, 4 Save. 5 = everything done. */
function setStep(n) {
  for (const li of document.querySelectorAll('#steps li')) {
    const k = Number(li.dataset.step);
    li.classList.toggle('done', k < n);
    li.classList.toggle('current', k === n);
    if (k === n) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    li.querySelector('.num').textContent = k < n ? '\u2713' : String(k);
  }
}

// -- the disk map ----------------------------------------------------------------------------

const canvas = $('#map');
const ctx = canvas.getContext('2d');
let mapFrame = 0;

function scheduleMap() {
  if (!mapFrame) mapFrame = requestAnimationFrame(() => { mapFrame = 0; drawMap(); });
}

function drawMap() {
  const cssW = canvas.clientWidth, cssH = canvas.clientHeight;
  if (!cssW || !cssH) return;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const css = getComputedStyle(canvas);
  const color = (name) => css.getPropertyValue(name).trim();
  const cell = cssW < 420 ? 10 : 13, gap = 3;
  const cols = Math.max(1, Math.floor((cssW + gap) / (cell + gap)));
  const rows = Math.max(1, Math.floor((cssH + gap) / (cell + gap)));
  const n = cols * rows;
  const total = state.src ? state.src.size : 1;

  const flags = new Uint8Array(n);
  for (const it of state.items) {
    if (it.offset == null) continue;
    const bit = it.deleted ? 4 : it.kind === 'fs' ? 1 : 2;
    const c0 = Math.min(n - 1, Math.floor((it.offset / total) * n));
    const c1 = Math.min(n - 1, c0 + 200, Math.floor(((it.offset + Math.max(1, it.size) - 1) / total) * n));
    for (let c = c0; c <= c1; c++) flags[c] |= bit;
  }

  const empty = color('--cell-empty'), scannedC = color('--cell-scanned');
  const named = color('--cell-named'), content = color('--cell-content'), deleted = color('--cell-deleted');
  const scanned = Math.floor(state.scanFrac * n);
  for (let i = 0; i < n; i++) {
    const f = flags[i];
    ctx.fillStyle = f & 1 ? named : f & 2 ? content : f & 4 ? deleted : i < scanned ? scannedC : empty;
    const x = (i % cols) * (cell + gap), y = Math.floor(i / cols) * (cell + gap);
    ctx.fillRect(x, y, cell, cell);
    if (f & 4 && f & 3) {                       // deleted files sharing a square stay visible
      ctx.fillStyle = deleted;
      ctx.fillRect(x, y + Math.round(cell * 0.55), cell, cell - Math.round(cell * 0.55));
    }
  }
}

new ResizeObserver(scheduleMap).observe(canvas);

// -- adding results -------------------------------------------------------------------------------

function addItem(it) {
  it.id = state.items.length;
  it.gen = state.gen;
  it.cat = catOf(it.ext);
  state.items.push(it);
  if (state.map && it.cond !== 'lost' && it.cond !== 'unsupported') {
    it.badBytes = E.mapOverlap(state.map, itemRanges(it));
    if (it.badBytes > 0) it.health = { status: 'bad', reason: `${E.formatBytes(it.badBytes)} of this file sat on sectors the disk could not read, so it is damaged` };
  }
  scheduleRender();
  scheduleMap();
}

function addFsItem(vol, vIdx, ent) {
  const key = `f${vIdx}:${ent.cluster}:${ent.deleted ? 1 : 0}:${ent.path}`;
  if (state.keys.has(key)) return;
  state.keys.add(key);
  const { runs, status } = vol.fileRuns(ent);
  const offset = runs.length ? runs[0][0] : null;
  if (offset != null) state.startOffsets.add(offset);

  let cond = 'good';
  if (status === 'bad-size' || status === 'bad-range') cond = 'lost';
  else if (status === 'unsupported') cond = 'unsupported';
  else if (ent.deleted) cond = status === 'deleted' ? 'deleted' : 'deletedcheck';
  else if (status !== 'ok') cond = 'check';

  const slash = ent.path.lastIndexOf('/');
  const prefix = state.volumes.length > 1 ? `Volume ${vIdx + 1}/` : '';
  addItem({
    kind: 'fs', vIdx, ent, name: ent.name, dir: prefix + (slash >= 0 ? ent.path.slice(0, slash) : ''),
    size: ent.size, mtime: ent.mtime, deleted: ent.deleted, cond, ext: extOf(ent.name), offset,
  });
}

function addCarvedItem(c) {
  if (state.startOffsets.has(c.offset)) { state.dupes++; return; }
  const n = (state.carveCounts[c.type] = (state.carveCounts[c.type] || 0) + 1);
  const name = `${c.type}_${String(n).padStart(5, '0')}.${c.type}`;
  addItem({
    kind: 'carved', carved: c, name, dir: '', size: c.size, mtime: null, deleted: false,
    cond: 'good', ext: c.type, offset: c.offset,
  });
}

// -- the file list ------------------------------------------------------------------------------------

let renderTimer = 0;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(render, state.busy ? 250 : 0);
}

// A Recycle Bin file: one whose original name was restored from the bin's index, or any file still sitting in the
// bin's folder (its index record may be gone, so it keeps a name like $R1A2B3C.docx).
const inBin = (it) => !!(it.ent && (it.ent.recycle || /^\$recycle\.bin\//i.test(it.ent.path)));

function visible(it) {
  switch (state.filter) {
    case 'photos': case 'docs': case 'media': case 'other': if (it.cat !== state.filter) return false; break;
    case 'deleted': if (!it.deleted) return false; break;
    case 'recycle': if (!inBin(it)) return false; break;
    default: break;
  }
  if (state.q) {
    it.hay ??= ((it.dir ? it.dir + '/' : '') + it.name).toLowerCase();
    if (!it.hay.includes(state.q)) return false;
  }
  return true;
}

function rowFor(it) {
  const tr = el('tr');
  tr.dataset.id = it.id;

  const sel = el('td', 'col-sel');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = state.selected.has(it.id);
  cb.disabled = isLost(it);
  cb.setAttribute('aria-label', 'Select ' + it.name);
  sel.append(cb);

  const thumb = el('td', 'col-thumb');
  const name = el('td', 'col-name');
  const btn = el('button', 'namebtn', it.name);
  btn.type = 'button';
  btn.dataset.act = 'preview';
  name.append(btn);
  if (it.dir) name.append(el('span', 'dir', it.dir));
  if (it.kind === 'carved') name.append(el('span', 'where', 'Found by content, ' + E.formatBytes(it.offset) + ' into the disk'));
  else if (it.ent && it.ent.recycle) name.append(el('span', 'where', it.deleted ? 'Recycle Bin was emptied; original name restored' : 'In the Recycle Bin; original name restored'));
  name.append(el('span', `cond cond-inline cond-${COND_CLASS[it.cond]}`, COND_LABEL[it.cond]));

  const size = el('td', 'col-size', E.formatBytes(it.size));
  const mod = el('td', 'col-mod');
  const when = itemDate(it);
  if (when) {
    mod.append(el('span', null, fmtDateTime(when.date)));
    if (when.kind === 'deleted') mod.append(el('span', 'mod-kind', 'deleted'));
  }
  const cond = el('td', 'col-cond');
  cond.append(el('span', `cond cond-${COND_CLASS[it.cond]}`, COND_LABEL[it.cond]));
  cond.append(el('span', 'hl'));

  tr.append(sel, thumb, name, size, mod, cond);
  fillChecked(tr, it);
  if (!isLost(it) && CHECK_EXT.has(it.ext) && it.checked !== 'done') checkObserver.observe(tr);
  return tr;
}

// -- the bad-sector map (from YoImage or ddrescue) and the Recovery Advisor ------------------------

function itemRanges(it) {
  if (it.kind === 'carved') return [[it.offset, it.size]];
  const vol = state.volumes[it.vIdx];
  return vol ? vol.fileRuns(it.ent).runs : [];
}

/** Mark every file that sat on sectors the imager could not read. */
function applyMap() {
  if (!state.map) return 0;
  let n = 0;
  for (const it of state.items) {
    it.badBytes = isLost(it) ? 0 : E.mapOverlap(state.map, itemRanges(it));
    if (it.badBytes > 0) {
      n++;
      it.health = { status: 'bad', reason: `${E.formatBytes(it.badBytes)} of this file sat on sectors the disk could not read, so it is damaged` };
    } else if (it.health && /sat on sectors/.test(it.health.reason || '')) {
      it.health = null;
      it.checked = null;
    }
  }
  return n;
}

async function runAdvisor() {
  if (!state.src) return;
  const gen = state.gen;
  try {
    const r = await E.analyzeImage(state.src, { volumes: state.volumes, map: state.map });
    if (gen !== state.gen) return;
    const box = $('#advisor');
    box.dataset.outlook = r.outlook;
    $('#advisor-headline').textContent = r.headline;
    const ul = $('#advisor-list');
    ul.replaceChildren(...r.findings.map((f) => el('li', 'lv-' + f.level, f.text)));
    box.hidden = false;
  } catch { /* the advisor is a bonus: never block recovery */ }
}

async function loadMapFile(file) {
  if (!state.file) { setStatus('Open the disk copy first, then load its map.'); return; }
  try {
    state.map = E.parseMapfile(await file.text(), state.file.size);
  } catch (e) {
    state.map = null;
    setStatus(e.message);
    return;
  }
  const n = applyMap();
  for (const row of $('#rows').querySelectorAll('tr[data-id]')) {
    const it = state.items[Number(row.dataset.id)];
    if (it) fillChecked(row, it);
  }
  render();
  await runAdvisor();
  setStatus(state.map.unreadable
    ? `Map loaded: ${E.formatBytes(state.map.unreadable)} could not be read from the original drive. ${n} ${n === 1 ? 'file touches' : 'files touch'} those sectors and ${n === 1 ? 'is' : 'are'} marked as damaged.`
    : 'Map loaded: every sector of the original drive was read.');
}

// -- integrity checks and thumbnails, done lazily for the rows on screen ---------------------------

const healthText = (h) => (h && h.status === 'ok' ? 'Checked: intact' : h && h.status === 'bad' ? 'Checked: damaged' : '');

function fillChecked(tr, it) {
  const t = tr.querySelector('.col-thumb');
  if (t && it.thumb && !t.firstChild) {
    const img = el('img');
    img.alt = '';
    img.src = it.thumb;
    t.append(img);
  }
  const hl = tr.querySelector('.hl');
  if (hl) {
    const txt = healthText(it.health);
    hl.textContent = txt;
    hl.className = 'hl' + (it.health && it.health.status === 'bad' ? ' hl-bad' : txt ? ' hl-ok' : '');
    hl.title = it.health ? it.health.reason || '' : '';
  }
}

const checkQueue = [];
let checking = false;
const checkObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    checkObserver.unobserve(e.target);
    const it = state.items[Number(e.target.dataset.id)];
    if (it && !it.checked) { it.checked = 'queued'; checkQueue.push(it); }
  }
  pumpChecks();
}, { rootMargin: '300px' });

async function checkItem(it) {
  it.checked = 'done';
  if (isLost(it) || it.size > E.VERIFY_MAX_BYTES) return;
  let bytes;
  try { bytes = await readItem(it, it.size); } catch { return; }
  let res = await E.verifyBytes(it.ext, bytes);
  if (THUMB_EXT.has(it.ext)) {
    try {
      const bmp = await createImageBitmap(new Blob([bytes], { type: IMG_MIME[it.ext] }));
      const S = 96, c = document.createElement('canvas');
      c.width = c.height = S;
      const g = c.getContext('2d'), r = Math.max(S / bmp.width, S / bmp.height);
      g.drawImage(bmp, (S - bmp.width * r) / 2, (S - bmp.height * r) / 2, bmp.width * r, bmp.height * r);
      bmp.close();
      it.thumb = c.toDataURL('image/jpeg', 0.7);
      if (res.status === 'unknown') res = { status: 'ok', reason: 'the picture opens and displays' };
    } catch {
      res = { status: 'bad', reason: 'the picture cannot be opened' };
    }
  }
  it.health = it.badBytes > 0
    ? { status: 'bad', reason: `${E.formatBytes(it.badBytes)} of this file sat on sectors the disk could not read, so it is damaged` }
    : res;
}

async function pumpChecks() {
  if (checking) return;
  checking = true;
  try {
    while (checkQueue.length && !state.busy && !state.saving) {
      const it = checkQueue.shift();
      if (it.gen !== state.gen) continue;
      await checkItem(it);
      if (it.gen !== state.gen) continue;
      const tr = $('#rows').querySelector(`tr[data-id="${it.id}"]`);
      if (tr) fillChecked(tr, it);
      await E.yieldUI();
    }
  } finally {
    checking = false;
  }
}

function render() {
  renderTimer = 0;
  const counts = { all: 0, photos: 0, docs: 0, media: 0, other: 0, deleted: 0, recycle: 0 };
  for (const it of state.items) { counts.all++; counts[it.cat]++; if (it.deleted) counts.deleted++; if (inBin(it)) counts.recycle++; }
  $('#tab-recycle').hidden = !(counts.recycle || state.focus === 'bin');
  for (const b of document.querySelectorAll('#tabs .tab')) {
    b.querySelector('.n').textContent = counts[b.dataset.f];
    b.setAttribute('aria-pressed', String(b.dataset.f === state.filter));
  }

  if (state.busy && state.busyBase) paintBusy();
  const list = sortItems(state.items.filter(visible), state.sort);
  state.filtered = list;
  const n = Math.min(list.length, state.shown);
  const frag = document.createDocumentFragment();
  for (let i = 0; i < n; i++) frag.append(rowFor(list[i]));
  $('#rows').replaceChildren(frag);

  const empty = $('#empty');
  empty.hidden = list.length > 0;
  empty.textContent = state.filter === 'recycle' && !state.busy
    ? 'Nothing from the Recycle Bin was found on this drive. Choose All to see every file that was found.'
    : state.items.length ? 'No files match this filter.' : (state.busy ? 'Looking for files.' : 'No files were found.');
  $('#more-rows').hidden = list.length <= n;
  updateSelectionUI();
}

function updateSummary() {
  const total = state.items.length;
  const named = state.items.filter((i) => i.kind === 'fs').length;
  const content = total - named;
  const deleted = state.items.filter((i) => i.deleted).length;
  const clauses = [];
  if (named && !content) clauses.push(total === 1 ? 'it has its original name and folder' : 'all have their original names and folders');
  else if (!named) clauses.push(total === 1 ? 'it was found without its name' : 'all were found without their names');
  else clauses.push(`${named} have their original names and folders`, `${content} were found without their names`);
  if (deleted) clauses.push(`${deleted} ${deleted === 1 ? 'is' : 'are'} deleted`);
  let text = total ? `${total} ${total === 1 ? 'file' : 'files'} found: ${clauses.join('; ')}.` : '';
  if (state.dupes) text += ` ${state.dupes} more matched files that already have names.`;
  $('#summary').textContent = text;
}

function updateSelectionUI() {
  const n = state.selected.size;
  let bytes = 0;
  for (const id of state.selected) bytes += state.items[id].size;
  $('#sel-text').textContent = n ? `${n} ${n === 1 ? 'file' : 'files'} selected, ${E.formatBytes(bytes)}` : 'No files selected';
  $('#save').disabled = !n || state.busy || state.saving;
  $('#save').textContent = n ? `Save ${n} ${n === 1 ? 'file' : 'files'}` : 'Save files';
  const hint = $('#next-hint');
  if (state.busy || !state.items.length) hint.hidden = true;
  else {
    hint.hidden = false;
    hint.textContent = n ? 'Good. Now press the gold Save button at the bottom of the screen.' : 'Tick the boxes next to the files you want back. The tabs above the list jump to Photos or Documents.';
  }

  const selectable = state.filtered.filter((i) => !isLost(i));
  const chosen = selectable.filter((i) => state.selected.has(i.id)).length;
  const all = $('#select-all');
  all.checked = selectable.length > 0 && chosen === selectable.length;
  all.indeterminate = chosen > 0 && chosen < selectable.length;
  all.disabled = selectable.length === 0;
}

$('#rows').addEventListener('change', (e) => {
  if (!e.target.matches('input[type="checkbox"]')) return;
  const id = Number(e.target.closest('tr').dataset.id);
  if (e.target.checked) state.selected.add(id); else state.selected.delete(id);
  updateSelectionUI();
});
$('#rows').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act="preview"]');
  if (b) openPreview(state.items[Number(b.closest('tr').dataset.id)]);
});
$('#select-all').addEventListener('change', (e) => {
  for (const it of state.filtered) {
    if (isLost(it)) continue;
    if (e.target.checked) state.selected.add(it.id); else state.selected.delete(it.id);
  }
  render();
});
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('.tab');
  if (!b) return;
  state.filter = b.dataset.f;
  state.shown = PAGE;
  render();
});
$('#sort').addEventListener('change', (e) => {
  state.sort = e.target.value;
  state.shown = PAGE;
  render();
});
$('#q').addEventListener('input', (e) => {
  state.q = e.target.value.trim().toLowerCase();
  state.shown = PAGE;
  render();
});
$('#more-rows').addEventListener('click', () => { state.shown += PAGE; render(); });

// -- opening a disk copy and searching it --------------------------------------------------------------------

function setBusy(on) {
  state.busy = on;
  $('#busy').hidden = !on;
  $('#btn-carve').disabled = on || state.carved;
  $('#btn-deep').disabled = on || state.deep || !state.volumes.some((v) => v.kind.startsWith('FAT'));
  $('#btn-hash').disabled = on || !state.file;
  $('#btn-map').disabled = on || !state.file;
  $('#again').hidden = on || !state.file;
  $('#busy-help').hidden = !on || !state.disk;
  $('#btn-stop-repair').hidden = !(on && state.repair && state.repair.eligible);
  if (!on) $('#prog').value = 0;
  updateSelectionUI();
}

// The progress line is "what it is doing: 40%" plus, once anything is found, "1,234 files found so far".
function paintBusy() {
  const n = state.items.length;
  $('#busy-text').textContent = state.busyBase + (n ? ` \u00b7 ${n.toLocaleString()} ${n === 1 ? 'file' : 'files'} found so far` : '');
}

function onProgress({ phase, done, total, pass }) {
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  $('#prog').value = pct;
  if (phase === 'check' && total) {
    // The second half of the content search: every candidate is read back from the drive. On a damaged drive that
    // can be slow, so say what is happening and how far it is, instead of leaving a bar that seems stuck.
    state.busyBase = `Checking what was found: ${done.toLocaleString()} of ${total.toLocaleString()} possible files`;
    paintBusy();
    return;
  }
  // Reading an NTFS drive makes two passes over its file list; say which, or the bar looks like it restarted.
  const label = phase === 'ntfs' && pass === 2 ? 'Finding your files on the drive (step 2 of 2)'
    : phase === 'ntfs' && pass === 1 ? 'Reading the list of files on the drive (step 1 of 2)'
    : PHASE[phase] || 'Working';
  state.busyBase = `${label}: ${pct}%`;
  paintBusy();
  if (phase === 'scan') { state.scanFrac = total ? done / total : 0; scheduleMap(); }
}

function runJob(fn) {
  const ctrl = new AbortController();
  state.ctrl = ctrl;
  setBusy(true);
  const job = (async () => {
    try {
      await fn(ctrl.signal);
    } catch (e) {
      if (e && e.name === 'AbortError') setStatus('Stopped. What was found so far is listed below.');
      else { console.error(e); setStatus(friendly(e)); }
    } finally {
      state.ctrl = null;
      state.scanFrac = 0;
      setBusy(false);
      afterJob();
    }
  })();
  state.job = job;
  return job;
}

function afterJob() {
  noteBadSectors();
  if (!state.saving) setStep(3);
  $('#results').hidden = false;
  $('#savebar').hidden = state.items.length === 0;
  updateSummary();
  render();
  scheduleMap();
  pumpChecks();
  updateRepairNudge();
  if (!$('#status').textContent) {
    setStatus(state.items.length ? `Found ${state.items.length} ${state.items.length === 1 ? 'file' : 'files'}. Choose what to save below.` : 'No files were found in this disk copy.');
  }
}

async function jobFileSystem(signal) {
  setStatus('');
  state.volumes = await E.findVolumes(state.src, { signal, onProgress });
  runAdvisor();                                       // runs alongside the search; never blocks it
  if (!state.volumes.length) {
    setStatus('No file system was found, so this search uses file contents. Original names cannot be recovered this way.');
    await jobCarve(signal);
    return;
  }
  let n = 0;
  for (let vi = 0; vi < state.volumes.length; vi++) {
    const vol = state.volumes[vi];
    state.busyBase = `Reading ${vol.kind} volume ${vi + 1}`;
    paintBusy();
    await vol.loadFat();
    for await (const ent of vol.walk({ includeDeleted: true, deep: state.deep, onProgress, signal })) {
      if (ent.isDir) continue;
      addFsItem(vol, vi, ent);
      if (++n % 200 === 0) await E.yieldUI();
    }
  }
  if (!state.items.length) {
    setStatus('The folder list is empty, so this search uses file contents. Original names cannot be recovered this way.');
    await jobCarve(signal);
  }
}

async function jobDeep(signal) {
  setStatus('');
  state.deep = true;
  let n = 0;
  for (let vi = 0; vi < state.volumes.length; vi++) {
    const vol = state.volumes[vi];
    if (!vol.kind.startsWith('FAT')) continue;
    for await (const ent of vol.walk({ includeDeleted: true, deep: true, onProgress, signal })) {
      if (ent.isDir) continue;
      addFsItem(vol, vi, ent);
      if (++n % 200 === 0) await E.yieldUI();
    }
  }
}

/** Run a heavy engine task in a Web Worker so the page stays responsive; if workers are
 *  unavailable, run the very same code on the page instead. */
function runOffThread(task, { onProgress: prog, onFound } = {}, signal) {
  const payload = { file: state.file, opts: {} };
  const handle = (ev) => {
    if (ev.kind === 'progress') { if (prog) prog(ev); } else if (ev.kind === 'found' && onFound) ev.items.forEach(onFound);
  };
  const inline = () => E.runTask(task, payload, handle, signal);
  if (typeof Worker === 'undefined') return inline();
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })); return; }
    let w, started = false, settled = false;
    const onAbort = () => { try { w.postMessage({ type: 'abort' }); } catch { /* worker already gone */ } };
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      try { w.terminate(); } catch { /* already gone */ }
      fn(v);
    };
    try {
      w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    } catch {
      inline().then(resolve, reject);
      return;
    }
    w.onmessage = (e) => {
      started = true;
      const m = e.data;
      if (m.type === 'event') handle(m.ev);
      else if (m.type === 'done') done(resolve, m.result);
      else if (m.type === 'error') done(reject, Object.assign(new Error(m.message), { name: m.name }));
    };
    w.onerror = () => {
      if (started) { done(reject, new Error('The background worker stopped unexpectedly.')); return; }
      if (settled) return;
      settled = true;                                    // the worker could not start: use the page
      signal.removeEventListener('abort', onAbort);
      try { w.terminate(); } catch { /* already gone */ }
      inline().then(resolve, reject);
    };
    signal.addEventListener('abort', onAbort);
    w.postMessage({ type: 'run', task, payload });
  });
}

async function jobCarve(signal) {
  state.carved = true;
  await runOffThread('carve', { onProgress, onFound: addCarvedItem }, signal);
}

async function jobHash(signal) {
  setStatus('');
  $('#hash-out').textContent = '';
  const r = await runOffThread('hash', { onProgress }, signal);
  state.imageHash = r.sha256;
  $('#hash-out').textContent = `SHA-256 of ${state.file.name}: ${r.sha256}`;
  setStatus('Fingerprint ready. It is also written into the recovery report when you save files.');
}

function resetState() {
  Object.assign(state, {
    file: null, src: null, volumes: [], items: [], filtered: [], selected: new Set(), keys: new Set(),
    startOffsets: new Set(), carveCounts: {}, dupes: 0, filter: 'all', q: '', shown: PAGE,
    carved: false, deep: false, scanFrac: 0, imageHash: null, map: null,
  });
  $('#advisor').hidden = true;
  state.gen++;
  checkQueue.length = 0;
  $('#hash-out').textContent = '';
  $('#q').value = '';
  setStatus('');
  $('#summary').textContent = '';
  $('#rows').replaceChildren();
}

async function releaseDisk() {
  const d = state.disk;
  state.disk = null;
  if (d && D) { try { await D.close(d.id); } catch { /* already closed */ } }
}

/** `file` is a File from the browser, or (desktop app) { name, size, remote: url } for a drive being read directly. */
async function openFile(file, disk, opts = {}) {
  if (state.ctrl) { state.ctrl.abort(); try { await state.job; } catch { /* already reported */ } }
  await releaseDisk();
  resetState();
  state.file = file;
  state.disk = disk || null;
  state.focus = opts.focus || null;
  setStep(2);
  if (state.focus === 'bin') state.filter = 'recycle';          // results open on the Recycle Bin tab
  state.sort = state.focus === 'bin' ? 'newest' : 'found';        // most recently deleted first
  $('#sort').value = state.sort;
  $('#bad-note').hidden = true;
  $('#btn-image').hidden = !(disk && disk.isDrive);
  refreshRepairButton(disk);
  $('#btn-usecopy').hidden = true;
  $('#drive-empty').hidden = true;
  $('#drive-loaded').hidden = false;
  $('#drive-name').textContent = file.name;
  $('#drive-size').textContent = E.formatBytes(file.size);
  $('#how-details').open = false;
  document.body.classList.add('has-file');
  $('#results').hidden = true;
  $('#savebar').hidden = true;
  drawMap();

  if (file.size < 512) {
    setStatus(disk ? 'This drive is too small to read.' : 'This file is too small to be a disk copy. A disk copy is usually hundreds of megabytes or more.');
    setBusy(false);
    return;
  }
  state.src = file.remote ? E.remoteSource(file.remote, file.size) : E.blobSource(file);
  await runJob((signal) => jobFileSystem(signal));
}

$('#file').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (f) openFile(f);
});
$('#cancel').addEventListener('click', () => state.ctrl && state.ctrl.abort());
$('#btn-carve').addEventListener('click', () => { if (state.src && !state.busy) runJob((s) => jobCarve(s)); });
$('#btn-deep').addEventListener('click', () => { if (state.src && !state.busy) runJob((s) => jobDeep(s)); });
$('#btn-map').addEventListener('click', () => $('#map-file').click());
$('#map-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) loadMapFile(f); });
$('#btn-hash').addEventListener('click', () => { if (state.src && !state.busy) runJob((s) => jobHash(s)); });
$('#how-link').addEventListener('click', () => { $('#how-details').open = true; });

const drive = $('#drive');
let dragDepth = 0;
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());
drive.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; drive.classList.add('is-over'); });
drive.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; drive.classList.remove('is-over'); } });
drive.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  drive.classList.remove('is-over');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) openFile(f);
});

// -- desktop: choosing a drive, and copying a failing one -------------------------------------------------------------

const GB = 1024 ** 3;
const isLetter = (v) => /^[A-Z]:$/.test(v || '');

/** What a person calls this volume: "E: KINGSTON", "C: Windows", or the folder it is mounted at. */
function volName(p) {
  if (isLetter(p.letter)) return p.label ? `${p.letter} ${p.label}` : p.letter;
  const base = (p.letter || '').split('/').filter(Boolean).pop();
  return p.label || base || p.id.split('/').pop();
}

/** A hidden system partition (boot, recovery) is not something a person picks; the whole-disk scan still covers it. */
const pickable = (p) => isLetter(p.letter) || !!p.letter || p.size >= GB;

/** Windows shows a drive letter for a flash disk it cannot read, but with no file system name. That is the "format disk" case. */
const looksDamaged = (p) => isLetter(p.letter) && !p.fs && !p.fsUnknown;   // fsUnknown: Windows was too slow to say, so do not guess

function volSub(p) {
  const bits = [E.formatBytes(p.size)];
  if (p.fs) bits.push(p.fs.toUpperCase());
  if (p.free != null && p.free > 0) bits.push(`${E.formatBytes(p.free)} free`);
  return bits.join(' \u00b7 ');
}

function diskKind(d) {
  const kind = d.usb ? 'USB' : d.removable ? 'Removable' : 'Internal';
  return `${E.formatBytes(d.size)} \u00b7 ${kind}` + (d.system ? ' \u00b7 this computer\u2019s main drive' : '');
}

function volRow(p, label, onScan, note) {
  const li = el('div', 'vol-row' + (looksDamaged(p) ? ' is-bad' : ''));
  const info = el('div', 'vol-info');
  info.append(el('strong', null, volName(p)), el('span', null, volSub(p)));
  if (looksDamaged(p)) info.append(el('span', 'vol-flag', 'Windows cannot read this drive and asks to format it. This is the one to scan.'));
  if (note) info.append(el('span', 'vol-note', note));
  const b = el('button', 'btn btn-gold', label);
  b.type = 'button';
  b.addEventListener('click', onScan);
  li.append(info, b);
  return li;
}

// Shows a spinner, the message and the seconds waited, so a slow Windows lookup never looks frozen.
// Returns a function that clears it.
function showBusy(node, text) {
  const spin = el('span', 'spinner');
  spin.setAttribute('aria-hidden', 'true');
  const label = el('span', null, text);
  const secs = el('span', 'busy-secs');
  node.replaceChildren(spin, label, secs);
  const t0 = Date.now();
  const tick = setInterval(() => {
    const n = Math.floor((Date.now() - t0) / 1000);
    secs.textContent = n >= 3 ? ` (${n}s)` : '';
    if (n === 8) label.textContent = text + '. Windows can be slow the first time, please wait';
  }, 500);
  return () => { clearInterval(tick); node.replaceChildren(); };
}

async function loadDrives(msg) {
  const stop = showBusy(msg, 'Looking for drives');
  try {
    const drives = await D.listDrives();
    stop();
    return drives;
  } catch (e) {
    stop();
    msg.textContent = e.code === 'UNSUPPORTED' ? e.message : 'The drives could not be listed' + (e.message ? ': ' + e.message : '.');
    return null;
  }
}

// The notice shown when the evidence points at hardware: what is likely, and what to do. Used in the drive list and the repair dialog.
function hardwareNotice(h) {
  const box = el('div', 'rp-hw-in');
  box.append(el('strong', null, h.headline));
  for (const t of h.lines) box.append(el('p', null, t));
  if (h.steps && h.steps.length) { const ul = el('ul', null); for (const t of h.steps) ul.append(el('li', null, t)); box.append(ul); }
  return box;
}

async function refreshDrives() {
  const box = $('#disks'), msg = $('#drives-msg');
  box.replaceChildren();
  const drives = await loadDrives(msg);
  if (!drives) return;
  for (const d of drives) {
    const card = el('section', 'disk');
    const head = el('div', 'disk-head');
    const title = el('div');
    title.append(el('strong', null, d.name), el('span', null, diskKind(d)));
    head.append(title);
    card.append(head);
    if (d.hardware) { const n = el('div', 'rp-hw'); n.append(hardwareNotice(d.hardware)); card.append(n); }
    if (D && D.repairInfo && !d.system) {
      const fix = el('div', 'vol-row vol-fix');
      const fi = el('div', 'vol-info');
      fi.append(el('strong', null, 'Not working, or files missing?'), el('span', null, 'Assess the drive first. It only reads, then tells you whether to recover files, repair the drive, or whether it is a hardware fault.'));
      const fb = el('button', 'btn btn-gold', 'Fix this drive');
      fb.type = 'button';
      fb.addEventListener('click', () => fixFromList(d));
      fix.append(fi, fb);
      card.append(fix);
    }
    if (d.partitionsError) card.append(el('p', 'disk-warn', 'The drive letters on this disk could not be read, so it can only be scanned as a whole disk. (' + d.partitionsError + ')'));
    const vols = (d.partitions || []).filter(pickable);
    for (const p of vols) card.append(volRow(p, 'Scan ' + (isLetter(p.letter) ? p.letter : 'this drive'), () => openDrive(d, p, 'drives')));
    const whole = el('div', 'vol-row vol-whole');
    const info = el('div', 'vol-info');
    info.append(el('strong', null, vols.length ? 'Drive missing, or no letter?' : 'No drive letter was found'),
      el('span', null, vols.length ? 'Scan the whole disk to find a lost or deleted partition and the files in it. Takes longer.' : 'Scan the whole disk to look for lost partitions and files anywhere on it.'));
    const wb = el('button', 'btn ' + (vols.length ? 'btn-ghost-light' : 'btn-gold'), 'Scan the whole disk');
    wb.type = 'button';
    wb.addEventListener('click', () => openDrive(d, null, 'drives'));
    whole.append(info, wb);
    card.append(whole);
    box.append(card);
  }
  if (!drives.length) msg.textContent = 'No drives were found.';
}

async function refreshBin() {
  const box = $('#bin-drives'), msg = $('#bin-msg');
  box.replaceChildren();
  const drives = await loadDrives(msg);
  if (!drives) return;
  const rows = [];
  for (const d of drives) for (const p of d.partitions || []) if (isLetter(p.letter) && /^ntfs$/i.test(p.fs)) rows.push({ d, p });
  rows.sort((a, b) => Number(b.p.system) - Number(a.p.system) || a.p.letter.localeCompare(b.p.letter));
  for (const { d, p } of rows) {
    box.append(volRow(p, 'Look in the Recycle Bin', () => openDrive(d, p, 'bin'),
      p.system ? 'Most likely: files deleted from the Desktop, Documents or Downloads were on this drive.' : `On ${d.name}`));
  }
  if (!rows.length) {
    msg.textContent = D.platform === 'win32'
      ? 'No Windows (NTFS) drives were found. The Recycle Bin is a Windows feature. For a USB drive or memory card, go back and choose A drive or memory card.'
      : 'The Recycle Bin option is for Windows drives. On this computer, go back and choose A drive or memory card.';
  } else {
    msg.textContent = 'This reads the whole drive\u2019s file records, which takes a few minutes on a large drive.';
  }
}

async function refreshPhone() {
  const out = $('#phone-seen');
  if (D.platform !== 'win32') { out.textContent = 'Phones are not detected on this system, but the options below still apply.'; return; }
  const stop = showBusy(out, 'Looking for a connected phone');
  let phones = [];
  try { phones = await D.listPhones(); } catch { /* best effort */ }
  stop();
  out.textContent = phones.length
    ? `Your computer can see: ${phones.map((p) => p.name).join(', ')}. It is connected as a media device, not as a drive, so it cannot be scanned like one. See the options below.`
    : 'No phone was detected. If you expected one, unlock it, use a cable that carries data (not a charge-only cable), and choose Allow or File transfer on the phone.';
}

const VIEWS = ['home', 'drives', 'bin', 'phone'];
function showView(name) {
  setStep(1);
  for (const v of VIEWS) $('#view-' + v).hidden = v !== name;
  if (name === 'drives') refreshDrives();
  if (name === 'bin') refreshBin();
  if (name === 'phone') refreshPhone();
}

/** `part` is one drive letter (partition) of `d`, or null for the whole disk. `focus` is 'bin' when the Recycle Bin was asked for. */
async function openDrive(d, part, focus) {
  const msg = $(focus === 'bin' ? '#bin-msg' : '#drives-msg');
  msg.textContent = 'Opening the drive';
  let disk;
  try { disk = await D.openDrive(d.path, part ? part.id : undefined); } catch (e) { msg.textContent = e.message || 'The drive could not be opened.'; return; }
  await openFile({ name: disk.name, size: disk.size, remote: disk.url }, { id: disk.id, isDrive: true }, { focus });
}

// "Fix this drive" straight from the drive list, without scanning first: the drive is opened only so the assessment and repairs can use it.
async function fixFromList(d) {
  if (state.busy || state.disk) return;
  const msg = $('#drives-msg');
  msg.textContent = 'Opening the drive';
  let disk;
  try { disk = await D.openDrive(d.path); } catch (e) { msg.textContent = e.message || 'The drive could not be opened.'; return; }
  msg.textContent = '';
  state.disk = { id: disk.id, name: disk.name, size: disk.size, isDrive: true };
  await refreshRepairButton(state.disk);
  if (!state.repair || !state.repair.eligible) {
    msg.textContent = (state.repair && state.repair.reason) || 'This drive cannot be repaired from here.';
    await releaseDisk();
    return;
  }
  state.fixOnly = true; state.fixDrive = d;
  openRepair();
}

async function backToDrives() {
  if (state.ctrl) { state.ctrl.abort(); try { await state.job; } catch { /* reported */ } }
  await releaseDisk();
  resetState();
  state.src = null;
  document.body.classList.remove('has-file');
  $('#drive-loaded').hidden = true;
  $('#drive-empty').hidden = false;
  $('#results').hidden = true;
  $('#savebar').hidden = true;
  showView('home');
}

async function noteBadSectors() {
  if (!D || !state.disk) return;
  try {
    const n = await D.bad(state.disk.id);
    const note = $('#bad-note');
    note.hidden = !n;
    if (n) note.textContent = `${n} unreadable ${n === 1 ? 'sector' : 'sectors'} on this drive were skipped. Files stored there may be damaged. For a drive that is failing, save a copy of it first: the copy comes with a bad-sector map that marks the affected files.`;
  } catch { /* the drive may have been closed */ }
}

async function imageDrive() {
  if (!state.disk || state.busy) return;
  const ctrl = new AbortController();
  state.ctrl = ctrl;
  ctrl.signal.addEventListener('abort', () => D.imageCancel());
  setBusy(true);
  const stop = D.onImageProgress((p) => {
    const pct = p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0;
    $('#prog').value = pct;
    const left = p.bad + p.pending;
    $('#busy-text').textContent = `${p.phase[0].toUpperCase()}${p.phase.slice(1)}: ${pct}% copied (${E.formatBytes(p.done)} of ${E.formatBytes(p.total)})`
      + (p.bad ? `. Unreadable so far: ${E.formatBytes(p.bad)}` : '')
      + (p.rate > 0 && left ? `. ${E.formatBytes(p.rate)} per second` : '')
      + (p.resumed ? '. Continuing an earlier copy' : '');
  });
  try {
    const r = await D.imageDrive(state.disk.id);
    if (r) {
      state.copy = r;
      const lost = r.unreadable ? ` ${E.formatBytes(r.unreadable)} could not be read and ${r.stopped ? 'is not copied yet' : 'is filled with zeros'}.` : '';
      if (r.error) setStatus(`${r.error} ${E.formatBytes(r.bytes)} of ${E.formatBytes(r.total)} was copied so far.`);
      else if (r.stopped) setStatus(`Copying was stopped with ${E.formatBytes(r.bytes)} of ${E.formatBytes(r.total)} copied.${lost} It was kept. To continue, choose \u201cSave a copy of this drive\u201d again and pick the same file. You can also recover from what is copied so far.`);
      else setStatus(`The copy \u201c${r.label}\u201d is saved, with its bad-sector map.` + (r.unreadable ? lost : ' Every sector was read.') + ' You can unplug the drive and recover from the copy.');
      $('#btn-usecopy').hidden = false;
    }
  } catch (e) {
    setStatus((e && e.message) || 'The copy could not be made.');
  } finally {
    stop();
    state.ctrl = null;
    setBusy(false);
  }
}

// ---- make this drive work again (desktop only; the only part that writes to a drive) ----

async function refreshRepairButton(disk) {
  $('#btn-repair').hidden = true;
  $('#repair-nudge').hidden = true;
  state.repair = null;
  if (!D || !D.repairInfo || !disk || !disk.isDrive) return;
  try {
    const info = await D.repairInfo(disk.id);
    if (state.disk !== disk) return;                       // the person moved on while we asked
    state.repair = info;
    $('#btn-repair').hidden = !info.eligible;
    $('#btn-stop-repair').hidden = !(state.busy && info.eligible);
    updateRepairNudge();
  } catch { /* the button stays hidden */ }
}

// Shown only once a search has finished and found nothing: the moment someone starts to wonder if the drive is dead.
function updateRepairNudge() {
  $('#repair-nudge').hidden = !(state.repair && state.repair.eligible && !state.busy && !$('#results').hidden && !state.items.length);
}

function repairReady() {
  const running = state.repairRunning;
  const giveUp = $('#rp-giveup-row').hidden || $('#rp-giveup').checked;       // files probably still there: say so out loud first
  $('#rp-go').disabled = running || !($('#rp-ack').checked && $('#rp-word').value === 'ERASE' && giveUp);
}

function openRepair() {
  const info = state.repair;
  if (!info || !info.eligible || state.busy) return;
  const dlg = $('#repair-dlg');
  $('#rp-a').hidden = false; $('#rp-b').hidden = true; $('#rp-c').hidden = true;
  $('#rp-drive').textContent = `${info.name} · ${E.formatBytes(info.size)}` + (info.letters.length ? ` · ${info.letters.join(', ')}` : '');
  $('#rp-hlines').replaceChildren(); $('#rp-hprog').hidden = true;
  $('#rp-flines').replaceChildren(); $('#rp-fissues').replaceChildren(); $('#rp-fprog').hidden = true; $('#rp-fixcheck').disabled = false;
  $('#rp-undo').hidden = true; $('#rp-real').hidden = true; state.fix = null; state.realSize = false;
  state.verdict = null; state.assessing = false;
  $('#rp-verdict').hidden = true; $('#rp-verdict').replaceChildren(); $('#rp-aline').textContent = ''; $('#rp-aprog').hidden = true; $('#rp-astop').hidden = true; $('#rp-assess-go').disabled = false;
  $('#rp-tools').open = false; $('#rp-giveup-row').hidden = true; $('#rp-giveup').checked = false;
  $('#rp-hw').hidden = true; $('#rp-hw').replaceChildren(); $('#rp-summary').replaceChildren(); $('#rp-all').disabled = false;
  for (const g of ['#rp-groupA', '#rp-groupB', '#rp-modestep']) $(g).hidden = false;
  $('#rp-erase-intro').innerHTML = 'Only if the fixes above did not help. Setting the drive up fresh erases everything on it, does <strong>not</strong> bring files back, and then tests that it stores data correctly. Try recovering your files first.'; $('#rp-oslines').replaceChildren(); $('#rp-osacts').replaceChildren(); $('#rp-oscheck').disabled = false;
  $('#rp-scstep').hidden = info.platform !== 'win32' || !info.letters.length; $('#rp-sclines').replaceChildren(); $('#rp-scfix').replaceChildren();
  $('#rp-ack').checked = false; $('#rp-word').value = '';
  $('#rp-fs').querySelector('option[value=fat32]').disabled = !info.fat32;
  $('#rp-fs').value = 'exfat';
  document.querySelector('input[name=rp-mode][value=quick]').checked = true;
  $('#rp-go').hidden = true; $('#rp-cancel').hidden = false; $('#rp-close').hidden = false;          // the erase button only appears once the erase step is opened
  $('#rp-stop').hidden = true; $('#rp-done').hidden = true; $('#rp-health').disabled = false;
  state.repairRunning = false;
  repairReady();
  dlg.showModal();
}

function showHardware(h) {
  const box = $('#rp-hw');
  if (!h || h.level === 'none') { box.hidden = true; box.replaceChildren(); return; }
  box.replaceChildren(hardwareNotice(h)); box.hidden = false;
}

async function repairHealth() {
  if (!state.disk || state.repairRunning) return null;
  let result = null;
  const list = $('#rp-hlines');
  $('#rp-health').disabled = true;
  $('#rp-hprog').hidden = false; $('#rp-hprog').value = 0;
  list.replaceChildren(el('li', null, 'Checking…'));
  const off = D.onRepairProgress((p) => { if (p.stage === 'health') $('#rp-hprog').value = p.pct; });
  try {
    const h = await D.repairHealth(state.disk.id);
    list.replaceChildren(...h.lines.map((t, i) => el('li', i === 0 && h.verdict !== 'good' ? 'bad' : i === 0 ? 'good' : null, t)));
    showHardware(h.hardware);
    result = h;
  } catch (e) {
    list.replaceChildren(el('li', 'bad', e.message || 'The drive could not be checked.'));
  } finally {
    off();
    $('#rp-hprog').hidden = true;
    $('#rp-health').disabled = false;
  }
  return result;
}

// Fix without erasing: look for a damaged boot sector or lost partition table, repair it in place, offer an undo.
async function fixCheck() {
  if (!state.disk || state.repairRunning) return null;
  let result = null;
  const list = $('#rp-flines');
  $('#rp-fixcheck').disabled = true; $('#rp-fissues').replaceChildren();
  $('#rp-fprog').hidden = false; $('#rp-fprog').value = 0;
  list.replaceChildren(el('li', null, 'Looking…'));
  const off = D.onRepairProgress((p) => { if (p.stage === 'diagnose') $('#rp-fprog').value = p.pct; });
  try {
    const d = await D.fixDiagnose(state.disk.id);
    list.replaceChildren(...d.lines.map((t) => el('li', d.issues.length ? 'good' : null, t)));
    $('#rp-fissues').replaceChildren(...d.issues.map((i) => {
      const b = el('button', 'btn btn-gold', `Fix this: ${i.title}`);
      b.type = 'button';
      b.addEventListener('click', () => fixApply(i));
      return b;
    }));
    result = d;
  } catch (e) {
    list.replaceChildren(el('li', 'bad', e.message || 'The drive could not be checked.'));
  } finally {
    off(); $('#rp-fprog').hidden = true; $('#rp-fixcheck').disabled = false;
  }
  return result;
}

function showResult(title, lines, bad) {
  $('#rp-a').hidden = true; $('#rp-b').hidden = true; $('#rp-c').hidden = false;
  $('#rp-go').hidden = true; $('#rp-cancel').hidden = true; $('#rp-close').hidden = true;
  $('#rp-result-title').textContent = title;
  $('#rp-result-lines').replaceChildren(...lines.map((t) => el('li', bad ? 'bad' : null, t)));
  $('#rp-undo').hidden = true;
  $('#rp-done').hidden = false;
}

const osBtn = (label, cls, fn) => { const b = el('button', `btn ${cls}`, label); b.type = 'button'; b.addEventListener('click', fn); return b; };

async function osCheck() {
  if (!state.disk || state.repairRunning) return null;
  let result = null;
  const list = $('#rp-oslines'), acts = $('#rp-osacts');
  $('#rp-oscheck').disabled = true; acts.replaceChildren();
  list.replaceChildren(el('li', null, 'Looking…'));
  try {
    const d = await D.osDiagnose(state.disk.id);
    list.replaceChildren(...(d.issues.length ? d.issues.map((i) => el('li', 'good', `${i.title}. ${i.detail}`)) : [el('li', null, 'No switch or letter problem was found.')]));
    acts.append(...d.issues.map((i) => osBtn(`Fix this: ${i.title}`, 'btn-gold', () => osApply(i))));
    acts.append(osBtn('Check the file system', 'btn-line', () => osFs(false)));
    for (const t of d.tools || []) acts.append(osBtn(t.title, 'btn-line', () => osApply(t)));
    result = d;
  } catch (e) {
    list.replaceChildren(el('li', 'bad', e.message || 'The drive could not be checked.'));
  } finally { $('#rp-oscheck').disabled = false; }
  return result;
}

async function osApply(issue) {
  if (!state.disk || state.repairRunning) return;
  state.repairRunning = true;
  $('#rp-oslines').replaceChildren(el('li', null, 'Fixing…')); $('#rp-osacts').replaceChildren();
  try {
    const r = await D.osFix(state.disk.id, issue.id);
    state.repairRunning = false;
    if (r.fixed) showResult('Fixed. Nothing was erased', ['Unplug the drive and plug it back in, then open it. To look for your files, choose the drive here and scan it again.'], false);
    else showResult('The change did not take effect', r.remaining.length ? r.remaining : ['Windows kept the setting. If the drive has a lock switch, slide it to unlock and try again.'], true);
  } catch (e) {
    state.repairRunning = false;
    $('#rp-oslines').replaceChildren(el('li', 'bad', (e && e.message) || 'The fix did not work.'));
    $('#rp-osacts').replaceChildren(osBtn('Look again', 'btn-line', osCheck));
  }
}

async function osFs(fix) {
  if (!state.disk || state.repairRunning) return;
  state.repairRunning = true;
  const list = $('#rp-oslines');
  $('#rp-osacts').replaceChildren();
  list.replaceChildren(el('li', null, fix ? 'Repairing the file system. This can take several minutes. Keep the drive plugged in.' : 'Checking the file system. This can take several minutes.'));
  try {
    const r = await D.osFsCheck(state.disk.id, fix);
    state.repairRunning = false;
    const bad = r.some((x) => x.status === 'failed');
    if (fix) { showResult(bad ? 'The repair could not finish' : 'File-system repair finished', [...r.map((x) => x.line), ...(bad ? [] : ['Unplug the drive and plug it back in, then scan it again to see your files.'])], bad); return; }
    list.replaceChildren(...r.map((x) => el('li', x.status === 'failed' ? 'bad' : x.status === 'errors' ? 'good' : null, x.line)));
    if (r.some((x) => x.status === 'errors')) $('#rp-osacts').append(osBtn('Repair the file system (keeps your files)', 'btn-gold', () => osFs(true)));
  } catch (e) {
    state.repairRunning = false;
    list.replaceChildren(el('li', 'bad', (e && e.message) || 'The check did not work.'));
  }
}

// ---- assess this drive: ONE verdict decides which options the person is offered ----

const CONFIDENCE = { high: 'Confident', medium: 'Fairly sure', low: 'Not certain' };
const DATA_VERDICTS = ['recover', 'recover-partial', 'copy-only'];

function renderVerdict(v) {
  const box = $('#rp-verdict');
  box.className = `rp-verdict rp-v-${v.action}`;
  const head = el('div', 'rp-vhead');
  head.append(el('h3', null, v.title), el('span', 'rp-conf', CONFIDENCE[v.confidence] || ''));
  box.replaceChildren(head, el('p', null, v.summary));
  for (const w of v.offer.warnings) box.append(el('p', 'rp-vwarn', w));
  const acts = el('div', 'rp-vacts');
  if (v.offer.primary.id !== 'none') acts.append(osBtn(v.offer.primary.label, 'btn-gold rp-main', () => takeOption(v, v.offer.primary.id)));
  for (const o of v.offer.others) acts.append(osBtn(o.label, 'btn-line', () => takeOption(v, o.id)));
  if (acts.childNodes.length) box.append(acts);
  if (v.steps && v.steps.length) { const ul = el('ul', null); for (const t of v.steps) ul.append(el('li', null, t)); box.append(ul); }
  const why = el('details', 'rp-why');
  why.append(el('summary', null, 'Why we think this'));
  const ul = el('ul', null); for (const t of v.reasons) ul.append(el('li', null, t)); why.append(ul);
  why.append(el('p', 'rp-hint', 'This only reads the drive. It looks at a sample spread across the whole drive, so it is a strong sign, not a guarantee.'));
  box.append(why);
  box.hidden = false;
}

async function assessRun() {
  if (!state.disk || state.repairRunning || state.assessing) return;
  state.assessing = true;
  $('#rp-assess-go').disabled = true; $('#rp-astop').hidden = false; $('#rp-verdict').hidden = true;
  $('#rp-aprog').hidden = false; $('#rp-aprog').value = 0; $('#rp-aline').textContent = 'Looking at the drive. This only reads it and can take a few minutes…';
  const off = D.onRepairProgress((p) => { if (p.stage === 'assess') { $('#rp-aprog').value = p.pct; if (p.label) $('#rp-aline').textContent = `${p.label}… ${p.pct}%. This only reads the drive. A slow or damaged drive can take a few minutes.`; } });
  try {
    const r = await D.assessRun(state.disk.id);
    state.verdict = r.verdict;
    $('#rp-aline').textContent = '';
    renderVerdict(r.verdict);
  } catch (e) {
    $('#rp-aline').textContent = e && e.name === 'AbortError' ? 'Stopped.' : ((e && e.message) || 'The drive could not be assessed.');
  } finally {
    off(); state.assessing = false;
    $('#rp-aprog').hidden = true; $('#rp-astop').hidden = true; $('#rp-assess-go').disabled = false;
    $('#rp-assess-go').textContent = 'Assess again';
  }
}

// What each button in the verdict does. Recovery goes to the normal scan; repairs open the matching tools; erasing asks first.
async function takeOption(v, id) {
  const tools = $('#rp-tools');
  if (id === 'recover' || id === 'deep-scan') {
    const fromList = state.fixOnly ? state.fixDrive : null;
    await closeRepair();
    if (fromList) { await openDrive(fromList, null, 'drives'); return; }       // opened from the list: now scan it
    if (!state.src || state.busy) return;
    if (state.items.length && id === 'recover') { setStatus('Your files are listed below. Tick what you want and save them to a different drive.'); return; }
    if (!state.carved) runJob((s) => jobCarve(s)); else if (!state.deep) runJob((s) => jobDeep(s));
    return;
  }
  tools.open = true;
  if (id === 'fix-keep') {
    $('#rp-groupB').scrollIntoView({ block: 'start' });
    await fixCheck(); await osCheck(); if (!$('#rp-scstep').hidden) await shortcutCheck();
  } else if (id === 'rebuild') {
    $('#rp-giveup-row').hidden = !DATA_VERDICTS.includes(v.id);
    $('#rp-giveup').checked = false; repairReady();
    $('#rp-groupC').scrollIntoView({ block: 'start' });
  } else if (id === 'try-anyway') {
    $('#rp-groupA').scrollIntoView({ block: 'start' });
  }
}

// One button that runs every read-only check, then says in plain words which step to use, safest first.
async function checkAll() {
  if (!state.disk || state.repairRunning) return;
  const out = $('#rp-summary');
  $('#rp-all').disabled = true;
  out.replaceChildren(el('li', null, 'Checking everything. This only reads the drive…'));
  const h = await repairHealth();
  const sc = $('#rp-scstep').hidden ? null : await shortcutCheck();
  const fx = await fixCheck();
  const os = await osCheck();
  const lines = [];
  const hw = h && h.hardware && h.hardware.level === 'likely';
  if (hw) lines.push(['bad', `${h.hardware.headline}. Software cannot repair this, so the fixes below will probably not help. Read the notice above.`]);
  if (sc && sc.drives.some((d) => d.quarantine || d.unhide)) lines.push(['good', 'Found the shortcut virus. Use "Folders turned into shortcuts?" below. Your files are very likely still there.']);
  if (fx && fx.issues.length) lines.push(['good', `Found: ${fx.issues.map((i) => i.title.toLowerCase()).join('; ')}. Use "Fix this" below. Your files stay.`]);
  if (os && os.issues.length) lines.push(['good', `Found: ${os.issues.map((i) => i.title.toLowerCase()).join('; ')}. Use "Fix this" below. Nothing is erased.`]);
  if (!lines.length) lines.push([null, 'No quick fix was found. Try "Check the file system" below. If that finds nothing, setting the drive up fresh (step C) is the last resort.']);
  lines.push([null, 'Erasing (step C) is only for when none of the above helped.']);
  out.replaceChildren(...lines.map(([c, t]) => el('li', c, t)));
  $('#rp-all').disabled = false;
}

async function shortcutCheck() {
  if (!state.disk || state.repairRunning) return null;
  let result = null;
  const list = $('#rp-sclines');
  $('#rp-sccheck').disabled = true; $('#rp-scfix').replaceChildren();
  list.replaceChildren(el('li', null, 'Looking…'));
  try {
    const r = await D.shortcutScan(state.disk.id);
    const found = r.drives.some((d) => d.quarantine || d.unhide);
    list.replaceChildren(...r.drives.flatMap((d) => d.lines.map((t) => el('li', found ? 'good' : null, r.drives.length > 1 ? `${d.root} ${t}` : t))));
    if (found) {
      const b = el('button', 'btn btn-gold', 'Show my folders and move the virus aside');
      b.type = 'button';
      b.addEventListener('click', shortcutFix);
      $('#rp-scfix').replaceChildren(b);
    }
    result = r;
  } catch (e) {
    list.replaceChildren(el('li', 'bad', e.message || 'The drive could not be checked.'));
  } finally { $('#rp-sccheck').disabled = false; }
  return result;
}

async function shortcutFix() {
  if (!state.disk || state.repairRunning) return;
  const list = $('#rp-sclines');
  $('#rp-scfix').replaceChildren(); $('#rp-sccheck').disabled = true;
  list.replaceChildren(el('li', null, 'Working…'));
  try {
    const r = await D.shortcutFix(state.disk.id);
    const moved = r.drives.reduce((n, d) => n + d.moved, 0), shown = r.drives.reduce((n, d) => n + d.shown, 0);
    const failed = r.drives.flatMap((d) => d.failed);
    const lines = [el('li', 'good', `${shown} folder${shown === 1 ? '' : 's'} and file${shown === 1 ? '' : 's'} shown again, ${moved} virus file${moved === 1 ? '' : 's'} moved into YoRecover-removed-viruses. Open the drive in File Explorer to see your files.`)];
    for (const f of failed) lines.push(el('li', 'bad', `Could not change ${f}`));
    lines.push(el('li', null, 'Copy your files to your computer, then use "Fix this drive" (step C) to clean the drive for good. The virus can come back on any computer that has it.'));
    list.replaceChildren(...lines);
  } catch (e) {
    list.replaceChildren(el('li', 'bad', e.message || 'The fix did not work.'));
  } finally { $('#rp-sccheck').disabled = false; }
}

async function fixApply(issue) {
  if (!state.disk || state.repairRunning) return;
  state.repairRunning = true;
  $('#rp-a').hidden = true; $('#rp-b').hidden = false; $('#rp-c').hidden = true;
  $('#rp-go').hidden = true; $('#rp-cancel').hidden = true; $('#rp-close').hidden = true;
  $('#rp-prog').value = 0; $('#rp-line').textContent = 'Repairing in place. Your files are not touched.';
  const id = state.disk.id;
  let title, lines, bad = false;
  try {
    const r = await D.fixApply(id, issue.id);
    state.fix = { id, undoId: r.undoId };
    if (r.fixed) {
      title = 'Repaired. Your files were not erased';
      lines = ['Unplug the drive and plug it back in, then open it. To see your files, choose the drive here and scan it again.', 'If anything looks worse, you can undo this repair.'];
    } else {
      title = 'The repair was written, but the problem is still there';
      bad = true; lines = r.after.lines;
    }
    $('#rp-undo').hidden = false;
  } catch (e) {
    bad = true; title = 'The repair did not change anything';
    lines = [(e && e.message) || 'Something went wrong.'];
  } finally { state.repairRunning = false; }
  $('#rp-b').hidden = true; $('#rp-c').hidden = false;
  $('#rp-result-title').textContent = title;
  $('#rp-result-lines').replaceChildren(...lines.map((t) => el('li', bad ? 'bad' : null, t)));
  $('#rp-done').hidden = false;
}

async function fixUndo() {
  if (!state.fix) return;
  $('#rp-undo').disabled = true;
  try {
    await D.fixUndo(state.fix.id, state.fix.undoId, false);
    $('#rp-result-title').textContent = 'The repair was undone';
    $('#rp-result-lines').replaceChildren(el('li', null, 'The drive is as it was before. Unplug it and plug it back in.'));
    $('#rp-undo').hidden = true;
  } catch (e) {
    $('#rp-result-lines').replaceChildren(el('li', 'bad', (e && e.message) || 'The undo did not work.'));
    $('#rp-undo').disabled = false;
  }
}

async function runRepair() {
  if (!state.disk || state.repairRunning || $('#rp-word').value !== 'ERASE' || !$('#rp-ack').checked) return;
  const mode = document.querySelector('input[name=rp-mode]:checked').value;
  const opts = state.realSize ? { confirm: 'ERASE', useRealSize: true, fs: $('#rp-fs').value } : { confirm: 'ERASE', mode, fs: $('#rp-fs').value };
  state.repairRunning = true;
  $('#rp-a').hidden = true; $('#rp-b').hidden = false; $('#rp-c').hidden = true;
  $('#rp-go').hidden = true; $('#rp-cancel').hidden = true; $('#rp-close').hidden = true;
  $('#rp-prog').value = 0; $('#rp-line').textContent = 'Starting…';
  const off = D.onRepairProgress((p) => {
    if (p.stage === 'health') return;
    $('#rp-prog').value = p.pct;
    $('#rp-line').textContent = p.label;
    $('#rp-stop').hidden = p.stage !== 'test';
  });
  let title, lines, bad = false, fake = null;
  try {
    const r = await D.repairRun(state.disk.id, opts);
    if (r.ok && r.limited) {
      title = 'Your drive is ready, at its real size';
      lines = [...r.health.lines, `It was set up with ${E.formatBytes(r.limited)}, the size that really stores data. It is smaller than the label says, but now it is honest.`, 'Unplug it and plug it back in before using it.'];
    } else if (r.fake) {
      title = 'This is a fake-capacity drive';
      bad = true; lines = r.health.lines; fake = r.fake;
    } else if (r.ok) {
      title = 'Your drive is ready';
      lines = [...r.health.lines, r.mount ? `It is now drive ${r.mount.replace(/\\$/, '')}. Unplug it and plug it back in once before using it.` : 'Unplug it and plug it back in before using it.'];
    } else {
      title = 'The drive was set up, but it failed the test';
      bad = true; lines = r.health.lines;
      if (r.hardware && r.hardware.level === 'likely') lines = [...lines, r.hardware.headline + '. ' + r.hardware.lines.join(' '), ...(r.hardware.steps || [])];
    }
  } catch (e) {
    bad = true;
    if (e && e.name === 'AbortError') { title = 'You stopped the test'; lines = ['The drive was erased and set up, but it was not fully tested. Do not trust it with important files yet.']; }
    else { title = 'The repair did not finish'; lines = [(e && e.message) || 'Something went wrong.']; }
  } finally {
    off();
    state.repairRunning = false;
  }
  $('#rp-b').hidden = true; $('#rp-c').hidden = false;
  $('#rp-stop').hidden = true;
  $('#rp-result-title').textContent = title;
  $('#rp-result-lines').replaceChildren(...lines.map((t) => el('li', bad ? 'bad' : null, t)));
  $('#rp-real').hidden = !fake;
  if (fake) state.fakeBytes = fake.realBytes;
  $('#rp-done').hidden = false;
}

// After a fake-capacity drive was found: erase once more and set up only the space that really works.
function startRealSize() {
  state.realSize = true;
  $('#rp-c').hidden = true; $('#rp-a').hidden = false; $('#rp-real').hidden = true;
  for (const g of ['#rp-groupA', '#rp-groupB', '#rp-modestep']) $(g).hidden = true;
  $('#rp-hw').hidden = true; $('#rp-assess').hidden = true; $('#rp-giveup-row').hidden = true; $('#rp-tools').open = true;
  $('#rp-erase-intro').textContent = `Set the drive up again using only the space that really works (about ${E.formatBytes(state.fakeBytes || 0)}). This erases the drive again.`;
  $('#rp-ack').checked = false; $('#rp-word').value = '';
  $('#rp-go').hidden = false; $('#rp-cancel').hidden = false; $('#rp-close').hidden = false; $('#rp-done').hidden = true;
  state.repairRunning = false;
  repairReady();
}

async function closeRepair() {
  const dlg = $('#repair-dlg');
  const done = !$('#rp-c').hidden;
  dlg.close();
  state.fix = null;
  if (done) { state.fixOnly = false; await backToDrives(); return; }     // the drive's handles were released by the repair; start fresh
  if (state.fixOnly) { state.fixOnly = false; await releaseDisk(); await refreshDrives(); }   // opened only for the fix tools, nothing was scanned
}

async function useCopy() {
  if (!state.copy) return;
  const r = state.copy;
  let disk, mapText = null;
  try { disk = await D.openCopy(r.token); mapText = await D.copyMap(r.token); } catch (e) { setStatus(e.message || 'The copy could not be opened.'); return; }
  await openFile({ name: r.label, size: disk.size, remote: disk.url }, { id: disk.id, isDrive: false });
  if (mapText) await loadMapFile(new Blob([mapText]));
}

if (D) {
  $('#drives-refresh').addEventListener('click', refreshDrives);
  for (const b of document.querySelectorAll('[data-go]')) b.addEventListener('click', () => showView(b.dataset.go === 'home' ? 'home' : b.dataset.go));
  $('#btn-back').addEventListener('click', backToDrives);
  $('#btn-image').addEventListener('click', imageDrive);
  $('#btn-repair').addEventListener('click', openRepair);
  $('#btn-stop-repair').addEventListener('click', async () => {
    if (state.ctrl) { state.ctrl.abort(); try { await state.job; } catch { /* already reported */ } }
    openRepair();
  });
  $('#rp-health').addEventListener('click', repairHealth);
  $('#rp-all').addEventListener('click', checkAll);
  $('#rp-assess-go').addEventListener('click', assessRun);
  $('#rp-astop').addEventListener('click', () => D.assessCancel());
  $('#rp-giveup').addEventListener('change', repairReady);
  $('#rp-tools').addEventListener('toggle', () => { if (!state.repairRunning && $('#rp-c').hidden && !state.realSize) $('#rp-go').hidden = !$('#rp-tools').open; });
  $('#rp-real').addEventListener('click', startRealSize);
  $('#rp-fixcheck').addEventListener('click', fixCheck);
  $('#rp-oscheck').addEventListener('click', osCheck);
  $('#rp-sccheck').addEventListener('click', shortcutCheck);
  $('#rp-undo').addEventListener('click', fixUndo);
  $('#rp-go').addEventListener('click', runRepair);
  $('#rp-stop').addEventListener('click', () => D.repairCancel());
  $('#rp-cancel').addEventListener('click', closeRepair);
  $('#rp-close').addEventListener('click', closeRepair);
  $('#rp-done').addEventListener('click', closeRepair);
  $('#rp-ack').addEventListener('change', repairReady);
  $('#rp-word').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase(); repairReady(); });
  $('#repair-dlg').addEventListener('cancel', (e) => { if (state.repairRunning) e.preventDefault(); });
  $('#btn-usecopy').addEventListener('click', useCopy);
  showView('home');
}

// -- reading one item (preview and saving) ----------------------------------------------------------------------

function chunksFor(it) {
  if (it.kind === 'carved') return E.carvedChunks(state.src, it.carved);
  return E.fileChunks(state.volumes[it.vIdx], it.ent, {});
}

async function readItem(it, max) {
  const parts = [];
  let got = 0;
  for await (const c of chunksFor(it)) {
    parts.push(c);
    got += c.length;
    if (got >= max) break;
  }
  return E.concat(parts).subarray(0, max);
}

function partsFor(it) {
  if (it.kind === 'carved') return ['Found by content', it.ext, it.name];
  const parts = E.outputParts(it.ent);
  return state.volumes.length > 1 ? [`Volume ${it.vIdx + 1}`, ...parts] : parts;
}

// -- preview ------------------------------------------------------------------------------------------------------------

const pv = $('#preview');
let pvToken = 0, pvUrl = null, pvItem = null;

function clearPreviewUrl() { if (pvUrl) { URL.revokeObjectURL(pvUrl); pvUrl = null; } }

async function openPreview(it) {
  const token = ++pvToken;
  pvItem = it;
  clearPreviewUrl();
  $('#pv-title').textContent = it.name;
  $('#pv-body').replaceChildren(el('p', 'pv-msg', 'Loading preview'));
  $('#pv-save').disabled = isLost(it);

  const facts = $('#pv-facts');
  facts.replaceChildren();
  const fact = (k, v) => { if (v) facts.append(el('dt', null, k), el('dd', null, v)); };
  fact('Size', E.formatBytes(it.size));
  fact('Condition', COND_LABEL[it.cond]);
  fact('Original folder', it.kind === 'fs' ? (it.dir || 'Top level of the disk') : '');
  fact('Found', it.kind === 'fs' ? 'In the disk’s folder list' : 'By content, ' + E.formatBytes(it.offset) + ' into the disk');
  fact('Modified', fmtDate(it.mtime));
  if (it.ent && it.ent.recycle) {
    fact('Deleted from', it.ent.recycle.orig);
    fact('Deleted on', it.ent.recycle.deletedAt ? fmtDate(it.ent.recycle.deletedAt) : '');
  }
  fact('Integrity check', healthText(it.health) ? `${healthText(it.health).replace('Checked: ', '')}${it.health.reason ? ' (' + it.health.reason + ')' : ''}` : '');
  if (!pv.open) pv.showModal();

  const body = $('#pv-body');
  const show = (node) => { if (token === pvToken) body.replaceChildren(node); };
  try {
    if (isLost(it)) {
      show(el('p', 'pv-msg', it.cond === 'unsupported'
        ? 'This file is compressed or encrypted by Windows. Recovering it is not supported yet, so it cannot be saved correctly.'
        : 'This file cannot be recovered. Its data is no longer on the disk copy.'));
    } else if (IMG_MIME[it.ext] && it.size <= 30 * MB) {
      const data = await readItem(it, it.size);
      if (token !== pvToken) return;
      pvUrl = URL.createObjectURL(new Blob([data], { type: IMG_MIME[it.ext] }));
      const img = el('img');
      img.alt = 'Preview of ' + it.name;
      img.onerror = () => show(el('p', 'pv-msg', 'This picture cannot be shown. It may be damaged.'));
      img.src = pvUrl;
      show(img);
    } else if (MEDIA_MIME[it.ext] && it.size <= 100 * MB) {
      const data = await readItem(it, it.size);
      if (token !== pvToken) return;
      pvUrl = URL.createObjectURL(new Blob([data], { type: MEDIA_MIME[it.ext] }));
      const m = el(AUDIO.has(it.ext) ? 'audio' : 'video');
      m.controls = true;
      m.preload = 'metadata';
      m.onerror = () => show(el('p', 'pv-msg', 'This cannot be played here. It may be damaged, or use a format this browser does not play. Save it to try another player.'));
      m.src = pvUrl;
      show(m);
    } else if (TEXTY.has(it.ext)) {
      const data = await readItem(it, 20000);
      const pre = el('pre', 'pv-text', new TextDecoder('utf-8').decode(data));
      show(pre);
    } else {
      show(el('p', 'pv-msg', 'No preview for this kind of file. Save it to open it.'));
    }
  } catch (e) {
    console.error(e);
    show(el('p', 'pv-msg', 'The preview could not be read from the disk copy.'));
  }
}

pv.addEventListener('close', () => { pvToken++; clearPreviewUrl(); });
$('#pv-close').addEventListener('click', () => pv.close());
$('#pv-save').addEventListener('click', () => { if (pvItem) runSave([pvItem], 'file'); });

// -- saving ---------------------------------------------------------------------------------------------------------------

const sv = $('#save-dialog');
sv.addEventListener('cancel', (e) => e.preventDefault());   // Esc must not close it mid-save

function chosenMethod() {
  const r = document.querySelector('input[name="dest"]:checked');
  return r ? r.value : 'zip';
}

async function makeSink(method, items, total) {
  if (D) {
    const driveId = state.disk && state.disk.id;
    if (method === 'folder') return pickDesktopFolder(driveId);
    if (method === 'zip') return new ZipSink(await desktopTarget('YoRecover-files.zip', 'zip', driveId));
    return new SingleSink(await desktopTarget(items[0].name, 'file', driveId));
  }
  if (method === 'folder') {
    const root = await window.showDirectoryPicker({ mode: 'readwrite' });
    return new FolderSink(root);
  }
  if (method === 'zip') return new ZipSink(await openZipTarget('YoRecover-files.zip', total));
  return new SingleSink(await openSingleTarget(items[0].name, items[0].size));
}

function integrityWord(it) {
  const h = it.health;
  return h && h.status === 'ok' ? 'intact' : h && h.status === 'bad' ? 'damaged' : 'not checked';
}

function makeCsv(rows) {
  const lines = [['saved_as', 'original_path', 'size_bytes', 'sha256', 'condition', 'integrity_check', 'integrity_note', 'found_by', 'modified', 'note'].join(',')];
  for (const r of rows) {
    const it = r.it;
    lines.push([
      r.savedAs || '', it.kind === 'fs' ? it.ent.path : '', it.size, r.sha256 || '', COND_LABEL[it.cond],
      integrityWord(it), it.health ? it.health.reason || '' : '',
      it.kind === 'fs' ? 'file system' : 'content', it.mtime ? it.mtime.toISOString() : '', r.error ? 'NOT SAVED: ' + r.error : '',
    ].map(csvEscape).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

function makeSummary(rows, total) {
  const ok = rows.filter((r) => r.savedAs);
  const failed = rows.filter((r) => r.error);
  const damaged = ok.filter((r) => r.it.health && r.it.health.status === 'bad');
  const checked = ok.filter((r) => r.it.health && r.it.health.status === 'ok');
  const L = [
    `YoRecover ${APP_VERSION} recovery report`,
    `Created: ${new Date().toISOString()}`,
    '',
    `Disk copy: ${state.file ? state.file.name : ''}`,
    `Disk copy size: ${state.file ? state.file.size + ' bytes' : ''}`,
    `Disk copy SHA-256: ${state.imageHash || 'not computed (use "Fingerprint disk copy" before saving to include it)'}`,
    '',
    `Files chosen: ${total}`,
    `Files saved: ${ok.length}`,
    `Not saved: ${failed.length}`,
    `Integrity: ${checked.length} checked and intact, ${damaged.length} checked and damaged, ${ok.length - checked.length - damaged.length} could not be checked automatically`,
    '',
    'recovery_report.csv lists every file with its SHA-256 fingerprint, where it came from,',
    'and the result of its integrity check. A fingerprint lets you prove later that a file',
    'is exactly what was recovered. The disk copy was only read and never changed.',
    '',
  ];
  return L.join('\r\n');
}

async function* hashed(iter, hasher) {
  for await (const c of iter) { hasher.update(c); yield c; }
}

async function* guarded(iter, signal, onBytes) {
  for await (const c of iter) {
    if (signal.aborted) throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
    onBytes(c.length);
    yield c;
  }
}

function saveProblem(e) {
  if (e && e.code === 'SAME_DRIVE') return e.message;
  if (e instanceof TooBigForMemory) {
    return 'This browser can only build ZIP files in memory, and the selection is too large for that. Select fewer files, or use Chrome or Edge on a computer.';
  }
  if (e && e.name === 'SecurityError') {
    return 'The browser does not allow saving into that folder. Make a new folder, for example inside Documents, and choose that one.';
  }
  return 'Saving could not start' + (e && e.message ? ': ' + e.message : '.');
}

function showSaveDialog(title) {
  $('#sv-title').textContent = title;
  $('#sv-prog').value = 0;
  $('#sv-line').textContent = '';
  $('#sv-result').replaceChildren();
  $('#sv-cancel').hidden = false;
  $('#sv-done').hidden = true;
  if (!sv.open) sv.showModal();
}

async function runSave(items, method) {
  if (state.saving || !items.length) return;
  setStep(4);
  const total = items.reduce((a, i) => a + i.size, 0);
  let sink;
  try {
    sink = await makeSink(method, items, total);
  } catch (e) {
    if (e && e.name === 'AbortError') return;       // the person closed the picker
    showSaveDialog('Cannot save');
    $('#sv-prog').hidden = true;
    $('#sv-result').append(el('p', null, saveProblem(e)));
    $('#sv-cancel').hidden = true;
    $('#sv-done').hidden = false;
    return;
  }

  pv.close();
  state.saving = true;
  updateSelectionUI();
  const ctrl = new AbortController();
  state.saveCtrl = ctrl;
  showSaveDialog(items.length === 1 ? 'Saving 1 file' : `Saving ${items.length} files`);
  $('#sv-prog').hidden = false;

  const rows = [];
  let saved = 0, bytes = 0, streak = 0, stopped = false, fatal = null;
  try {
    for (let i = 0; i < items.length; i++) {
      if (ctrl.signal.aborted) { stopped = true; break; }
      const it = items[i];
      $('#sv-line').textContent = `File ${i + 1} of ${items.length}: ${it.name}`;
      try {
        const hasher = new E.Sha256();
        const savedAs = await sink.save(partsFor(it), it.size, it.mtime, hashed(guarded(chunksFor(it), ctrl.signal, (n) => {
          bytes += n;
          $('#sv-prog').value = total ? Math.min(100, (bytes / total) * 100) : 100;
        }), hasher));
        rows.push({ it, savedAs, sha256: hasher.hex() });
        saved++;
        streak = 0;
      } catch (e) {
        if (e && e.name === 'AbortError') { stopped = true; break; }
        console.error(e);
        rows.push({ it, error: (e && e.message) || 'could not be read or written' });
        if (++streak >= 5) { fatal = 'Saving stopped after repeated errors. The destination may be full or no longer available.'; break; }
      }
    }
    $('#sv-line').textContent = 'Finishing';
    await sink.finish(makeCsv(rows), makeSummary(rows, items.length));
  } catch (e) {
    console.error(e);
    fatal = fatal || ('Saving could not be completed: ' + ((e && e.message) || 'unknown error'));
    try { await sink.abort?.(); } catch { /* nothing to clean up */ }
  }

  state.saving = false;
  state.saveCtrl = null;
  $('#sv-title').textContent = fatal ? 'Saving stopped' : stopped ? 'Saving stopped' : 'Files saved';
  setStep(fatal || stopped ? 3 : 5);
  $('#sv-line').textContent = '';
  $('#sv-prog').value = 100;
  const out = $('#sv-result');
  const target = sink.label ? ` to “${sink.label}”` : '';
  out.append(el('p', null, `${saved} of ${items.length} ${items.length === 1 ? 'file' : 'files'} saved${target}.`));
  if (fatal) out.append(el('p', null, fatal));
  const check = rows.filter((r) => r.savedAs && (r.it.cond === 'check' || r.it.cond === 'deletedcheck'));
  if (check.length) {
    out.append(el('p', null, `${check.length} ${check.length === 1 ? 'file needs' : 'files need'} checking, because the disk’s layout had to be guessed or the space may have been reused:`));
    const ul = el('ul');
    for (const r of check.slice(0, 50)) ul.append(el('li', null, r.it.name));
    out.append(ul);
  }
  const failed = rows.filter((r) => r.error);
  if (failed.length) {
    out.append(el('p', null, `${failed.length} could not be saved:`));
    const ul = el('ul');
    for (const r of failed.slice(0, 50)) ul.append(el('li', null, `${r.it.name}: ${r.error}`));
    out.append(ul);
  }
  const bad = rows.filter((r) => r.savedAs && r.it.health && r.it.health.status === 'bad');
  if (bad.length) {
    out.append(el('p', null, `${bad.length} saved ${bad.length === 1 ? 'file failed its' : 'files failed their'} integrity check and may not open fully:`));
    const ul = el('ul');
    for (const r of bad.slice(0, 50)) ul.append(el('li', null, `${r.it.name}: ${r.it.health.reason}`));
    out.append(ul);
  }
  out.append(el('p', null, 'A report was saved with your files. recovery_report.csv lists every file, and recovery_summary.txt describes this recovery.'));
  $('#sv-cancel').hidden = true;
  $('#sv-done').hidden = false;
  $('#sv-done').focus();
  updateSelectionUI();
}

$('#save').addEventListener('click', () => {
  const items = [...state.selected].map((id) => state.items[id]).filter((i) => !isLost(i));
  runSave(items, chosenMethod());
});
$('#sv-cancel').addEventListener('click', () => { if (state.saveCtrl) state.saveCtrl.abort(); });
$('#sv-done').addEventListener('click', () => { $('#sv-prog').hidden = false; sv.close(); });

// save destination choices depend on the browser
(function initDest() {
  const radios = [...document.querySelectorAll('input[name="dest"]')];
  if (!caps.folder && !D) {
    $('#dest-folder-l').hidden = true;
    radios.find((r) => r.value === 'zip').checked = true;
  } else {
    radios.find((r) => r.value === 'folder').checked = true;
  }
})();

// -- install, offline, updates ---------------------------------------------------------------------------------------------

let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  $('#install-btn').hidden = false;
});
$('#install-btn').addEventListener('click', async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice;
  installEvent = null;
  $('#install-btn').hidden = true;
});
window.addEventListener('appinstalled', () => { $('#install-btn').hidden = true; });

if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  let reloading = false;
  const offer = (worker) => {
    $('#update').hidden = false;
    $('#update-btn').onclick = () => { reloading = true; worker.postMessage('skip-waiting'); };
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (reloading) location.reload(); });
  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('sw.js');
      navigator.serviceWorker.ready.then(() => { $('#offline-chip').hidden = false; });
      if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (nw) nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) offer(nw);
        });
      });
    } catch (e) {
      console.warn('Offline support is not available:', e);
    }
  });
}

// Double-clicking a .img file can open it here once the app is installed (Chrome and Edge on desktop).
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (!params.files || !params.files.length) return;
    try { openFile(await params.files[0].getFile()); } catch (e) { console.warn(e); }
  });
}

render();
