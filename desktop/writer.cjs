'use strict';
// Writes recovered files into a folder the person chose. Names come from an untrusted disk, so every
// component is cleaned again here, nothing is ever overwritten, and nothing can leave the chosen folder.

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const BAD = /[<>:"/\\|?*\u0000-\u001f]/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function safeName(name) {
  let n = String(name).replace(BAD, '_').replace(/[. ]+$/, '');
  if (n === '' || n === '.' || n === '..') n = '_';
  if (RESERVED.test(n.split('.')[0])) n = '_' + n;
  if (n.length > 180) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 && n.length - dot <= 12 ? n.slice(dot) : '';
    n = n.slice(0, 180 - ext.length) + ext;
  }
  return n;
}

function splitName(n) {
  const dot = n.lastIndexOf('.');
  return dot > 0 && n.length - dot <= 12 ? [n.slice(0, dot), n.slice(dot)] : [n, ''];
}

/** Opens a new file for writing at root/parts. Returns { fh, savedAs, full }. Never replaces an existing file. */
async function openUnique(root, parts, used = new Set()) {
  if (!Array.isArray(parts) || parts.length === 0) throw new Error('empty path');
  const clean = parts.map(safeName);
  const dir = path.join(root, ...clean.slice(0, -1));
  const rel = path.relative(root, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path escapes the folder');
  await fsp.mkdir(dir, { recursive: true });
  const [base, ext] = splitName(clean[clean.length - 1]);
  for (let n = 1; n < 100000; n++) {
    const name = n === 1 ? base + ext : `${base} (${n})${ext}`;
    const full = path.join(dir, name);
    const key = full.toLowerCase();
    if (used.has(key)) continue;
    try {
      const fh = await fsp.open(full, 'wx');
      used.add(key);
      return { fh, full, savedAs: [...clean.slice(0, -1), name].join('/') };
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      throw e;
    }
  }
  throw new Error('too many files with the same name');
}

/** One open output file, written chunk by chunk from the app window. */
class OutFile {
  constructor(fh, full) { this.fh = fh; this.full = full; this.pos = 0; this.closed = false; }
  async write(chunk) {
    const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let w = 0;
    while (w < buf.length) {
      const { bytesWritten } = await this.fh.write(buf, w, buf.length - w, this.pos + w);
      w += bytesWritten;
    }
    this.pos += buf.length;
  }
  async close(mtimeMs) {
    if (this.closed) return;
    this.closed = true;
    await this.fh.close();
    if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
      try { const t = new Date(mtimeMs); await fsp.utimes(this.full, t, t); } catch { /* dates are best effort */ }
    }
  }
  async abort() {
    if (!this.closed) { this.closed = true; try { await this.fh.close(); } catch { /* ignore */ } }
    try { await fsp.unlink(this.full); } catch { /* ignore */ }
  }
}

module.exports = { safeName, openUnique, OutFile };
