// Where recovered files are saved. Three destinations, one small interface:
//   sink.save(pathParts, size, mtime, asyncIterableOfChunks) -> saved path
//   sink.finish(reportCsv, summaryText)
// Names never overwrite anything: duplicates (and files already in the chosen folder)
// get " (2)", " (3)" ... added.

import { ZipWriter } from './zip.js';

const GiB = 1024 ** 3;
export const MEMORY_ZIP_LIMIT = 1.5 * GiB;

const w = typeof window !== 'undefined' ? window : {};
export const caps = {
  folder: 'showDirectoryPicker' in w,
  saveFile: 'showSaveFilePicker' in w,
};

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export const csvEscape = (v) => {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

function splitName(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

/** Make parts' last component unique within `used` (case-insensitive). */
function uniqueParts(used, parts) {
  const dir = parts.slice(0, -1);
  const [base, ext] = splitName(parts[parts.length - 1]);
  const key = (n) => (dir.join('/') + '/' + n).toLowerCase();
  let name = base + ext, n = 1;
  while (used.has(key(name))) name = `${base} (${++n})${ext}`;
  used.add(key(name));
  return [...dir, name];
}

// -- a folder on the person's computer (File System Access API) -----------------------

export class FolderSink {
  constructor(root) {
    this.root = root;
    this.label = root.name;
    this.used = new Set();
    this.dirs = new Map();
  }

  async dir(parts) {
    let d = this.root, key = '';
    for (const p of parts) {
      key += '/' + p.toLowerCase();
      let h = this.dirs.get(key);
      if (!h) { h = await d.getDirectoryHandle(p, { create: true }); this.dirs.set(key, h); }
      d = h;
    }
    return d;
  }

  async exists(dir, name) {
    try { await dir.getFileHandle(name); return true; }
    catch (e) {
      if (e.name === 'NotFoundError') return false;
      if (e.name === 'TypeMismatchError') return true;
      throw e;
    }
  }

  async save(parts, size, mtime, chunks) {
    const dirParts = parts.slice(0, -1);
    const d = await this.dir(dirParts);
    const [base, ext] = splitName(parts[parts.length - 1]);
    const key = (n) => (dirParts.join('/') + '/' + n).toLowerCase();
    let name = base + ext, n = 1;
    while (this.used.has(key(name)) || await this.exists(d, name)) name = `${base} (${++n})${ext}`;
    this.used.add(key(name));
    const fh = await d.getFileHandle(name, { create: true });
    const out = await fh.createWritable();
    try {
      for await (const c of chunks) await out.write(c);
      await out.close();
    } catch (e) {
      try { await out.abort(); } catch { /* already closed */ }
      throw e;
    }
    return [...dirParts, name].join('/');
  }

  async finish(csv, summary) {
    const put = (name, text) => this.save([name], text.length, null, (async function* () {
      yield new TextEncoder().encode(text);
    })());
    await put('recovery_report.csv', csv);
    if (summary) await put('recovery_summary.txt', summary);
  }
}

// -- one ZIP file ------------------------------------------------------------------------

export class ZipSink {
  constructor(target, opts) {
    this.target = target;
    this.zip = new ZipWriter(target, opts);
    this.used = new Set();
    this.label = target.label || 'ZIP file';
  }

  async save(parts, size, mtime, chunks) {
    const u = uniqueParts(this.used, parts);
    await this.zip.addFile(u.join('/'), size, mtime, chunks);
    return u.join('/');
  }

  async finish(csv, summary) {
    for (const [name, text] of [['recovery_report.csv', csv], ['recovery_summary.txt', summary]]) {
      if (text == null) continue;
      const bytes = new TextEncoder().encode(text);
      await this.save([name], bytes.length, new Date(), (async function* () { yield bytes; })());
    }
    await this.zip.finish();
    await this.target.close();
  }

  async abort() { await this.target.abort?.(); }
}

// -- one single file ------------------------------------------------------------------------

export class SingleSink {
  constructor(target) { this.target = target; this.label = target.label || 'file'; }

  async save(parts, size, mtime, chunks) {
    for await (const c of chunks) await this.target.write(c);
    return parts[parts.length - 1];
  }

  async finish() { await this.target.close(); }
  async abort() { await this.target.abort?.(); }
}

// -- targets: a file the browser lets us stream into, or (fallback) memory + download ------

async function pickFile(suggestedName, types) {
  const handle = await window.showSaveFilePicker({ suggestedName, ...(types ? { types } : {}) });
  const out = await handle.createWritable();
  return {
    label: handle.name,
    write: (c) => out.write(c),
    close: () => out.close(),
    abort: () => out.abort(),
  };
}

function memoryTarget(name, mime) {
  const parts = [];
  return {
    label: name,
    write: async (c) => { parts.push(c); },
    close: async () => { downloadBlob(new Blob(parts, { type: mime }), name); parts.length = 0; },
    abort: async () => { parts.length = 0; },
  };
}

export class TooBigForMemory extends Error {}

export async function openZipTarget(name, totalBytes) {
  if (caps.saveFile) {
    return pickFile(name, [{ description: 'ZIP file', accept: { 'application/zip': ['.zip'] } }]);
  }
  if (totalBytes > MEMORY_ZIP_LIMIT) throw new TooBigForMemory();
  return memoryTarget(name, 'application/zip');
}

export async function openSingleTarget(name, size) {
  if (caps.saveFile) return pickFile(name);
  if (size > MEMORY_ZIP_LIMIT) throw new TooBigForMemory();
  return memoryTarget(name, 'application/octet-stream');
}
