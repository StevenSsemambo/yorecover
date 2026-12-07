// ext2 / ext3 / ext4 reader: live files with names, folders and dates, and DELETED files.
//
// Why deleted files need the journal: the Linux kernel wipes a deleted inode (size 0, extent list
// emptied), so the inode alone says nothing about the file any more. What survives is
//   1. the old directory entry, still sitting in the slack space of its folder block,
//   2. the journal (jbd2), which keeps copies of metadata blocks it wrote earlier: the inode table
//      block as it was BEFORE the delete (size and extents intact), and old folder blocks,
//   3. the file's data blocks, until something else reuses them (the block bitmap tells).
// So: names from 1 and 2's folder copies, size and extents from 2's inode copies, and a check of 3.
// A disk with no journal (ext2) or a journal that has since wrapped gives back fewer deleted files;
// the content search covers the rest. Read-only. Pure functions plus one class; runs in browsers,
// workers and Node.

import { u16, u32, u32be, MB, yieldUI, checkAbort } from './util.js';

export class Ext4Error extends Error {
  constructor(message) { super(message); this.name = 'Ext4Error'; }
}

const EXT_MAGIC = 0xEF53;
const INC_COMPRESSION = 0x1, INC_META_BG = 0x10, INC_EXTENTS = 0x40, INC_64BIT = 0x80, INC_INLINE = 0x8000;
const S_IFMT = 0xF000, S_REG = 0x8000, S_DIR = 0x4000;
const FL_COMPR = 0x4, FL_ENCRYPT = 0x800, FL_EXTENTS = 0x80000, FL_INLINE = 0x10000000;
const GD_BLOCK_UNINIT = 0x2;
const EXTENT_MAGIC = 0xF30A;
const JMAGIC = 0xC03B3998;
const ROOT = 2;
const MAX_DIR_BLOCKS = 65536;

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

function decodeName(bytes, strict) {
  let s;
  try { s = utf8Strict.decode(bytes); } catch (e) {
    if (strict) return null;
    s = Array.from(bytes, (c) => String.fromCharCode(c)).join('');   // old latin-1 names
  }
  if (!s || /[\u0000-\u001f\u007f/]/.test(s) || s === '.' || s === '..') return null;
  return s;
}

/** Describe the volume if `b` (1024 bytes at partition offset 1024, or a backup copy) is an ext superblock, else null. */
export function parseExt4Super(b) {
  if (!b || b.length < 264 || u16(b, 56) !== EXT_MAGIC) return null;
  const logBs = u32(b, 24);
  if (logBs > 6) return null;
  const bs = 1024 << logBs;
  const rev = u32(b, 76);
  const incompat = rev ? u32(b, 96) : 0, compat = rev ? u32(b, 92) : 0;
  const inodeSize = rev ? u16(b, 88) : 128;
  const bpg = u32(b, 32), ipg = u32(b, 40), firstData = u32(b, 20);
  const is64 = !!(incompat & INC_64BIT);
  const blocks = u32(b, 4) + (is64 ? u32(b, 336) * 4294967296 : 0);
  const inodes = u32(b, 0);
  if (!blocks || !bpg || bpg > 8 * bs || !ipg || ipg > 8 * bs || inodes < ipg) return null;
  if (inodeSize < 128 || inodeSize > bs || (inodeSize & (inodeSize - 1))) return null;
  if (firstData !== (bs === 1024 ? 1 : 0)) return null;
  if (blocks <= firstData) return null;
  const groups = Math.ceil((blocks - firstData) / bpg);
  if (inodes > ipg * groups || inodes < ipg * (groups - 1)) return null;
  let descSize = 32;
  if (is64) {
    descSize = u16(b, 254);
    if (descSize < 64 || descSize > 1024 || (descSize & (descSize - 1))) return null;
  }
  const label = Array.from(b.subarray(120, 136)).filter((c) => c >= 32 && c < 127).map((c) => String.fromCharCode(c)).join('').trim();
  const hasJournal = !!(compat & 0x4);
  const kind = (incompat & INC_EXTENTS) || is64 ? 'ext4' : hasJournal ? 'ext3' : 'ext2';
  return {
    bs, blocks, inodes, bpg, ipg, firstData, inodeSize, incompat, compat, groups, descSize, label, kind, hasJournal,
    firstIno: rev ? u32(b, 84) : 11,
    groupNr: u16(b, 90),
    journalInum: u32(b, 224),
    journalDev: u32(b, 228),
    jnlBackup: b.length >= 340 ? b.slice(268, 268 + 68) : null,
    unsupported: incompat & INC_COMPRESSION ? 'compressed file system' : incompat & INC_META_BG ? 'meta_bg layout' : '',
  };
}

function parseInode(b, mapSizeToo = true) {
  if (!b || b.length < 128) return null;
  const mode = u16(b, 0);
  const type = mode & S_IFMT;
  const lo = u32(b, 4);
  const size = (type === S_REG && mapSizeToo ? u32(b, 108) * 4294967296 : 0) + lo;
  const extra = b.length > 128 ? u16(b, 128) : 0;
  let mtime = u32(b, 16) * 1000;
  if (extra >= 12 && b.length >= 140) mtime += (u32(b, 136) & 3) * 4294967296000;
  return {
    mode, type, size, links: u16(b, 26), dtime: u32(b, 20), flags: u32(b, 32), gen: u32(b, 100),
    mtime: mtime > 0 && mtime < 4e12 ? new Date(mtime) : null,
    ib: b.subarray(40, 100), extra, raw: b,
  };
}

function* dirents(buf) {
  let pos = 0;
  while (pos + 12 <= buf.length) {
    const ino = u32(buf, pos), nl = buf[pos + 6], ft = buf[pos + 7];
    let rec = u16(buf, pos + 4);
    if (rec === 0 && buf.length === 65536) rec = 65536;
    if (rec < 8 || (rec & 3) || pos + rec > buf.length || 8 + nl > rec) return;
    yield { pos, ino, rec, nl, ft, name: buf.subarray(pos + 8, pos + 8 + nl) };
    pos += rec;
  }
}

/** Old entries left in the slack space after a live entry: what a delete leaves behind. */
function* staleAfter(buf, e, maxIno) {
  let p = e.pos + 8 + ((e.nl + 3) & ~3);
  const end = e.pos + e.rec;
  while (p + 12 <= end) {
    const ino = u32(buf, p), rec = u16(buf, p + 4), nl = buf[p + 6], ft = buf[p + 7];
    const real = 8 + ((nl + 3) & ~3);
    if (!ino || ino > maxIno || nl === 0 || rec < real || (rec & 3) || p + rec > end || ft > 7) return;
    yield { ino, ft, name: buf.subarray(p + 8, p + 8 + nl) };
    p += real;
  }
}

const SNIFF = [
  [[0xFF, 0xD8, 0xFF], 'jpg'], [[0x89, 0x50, 0x4E, 0x47], 'png'], [[0x47, 0x49, 0x46, 0x38], 'gif'],
  [[0x25, 0x50, 0x44, 0x46], 'pdf'], [[0x50, 0x4B, 0x03, 0x04], 'zip'], [[0x4F, 0x67, 0x67, 0x53], 'ogg'],
  [[0x37, 0x7A, 0xBC, 0xAF], '7z'], [[0x1A, 0x45, 0xDF, 0xA3], 'mkv'], [[0xD0, 0xCF, 0x11, 0xE0], 'doc'],
  [[0x53, 0x51, 0x4C, 0x69], 'sqlite'], [[0x49, 0x44, 0x33], 'mp3'],
];
function sniffExt(b) {
  for (const [sig, ext] of SNIFF) if (sig.every((v, i) => b[i] === v)) return ext;
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'mp4';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return b[8] === 0x57 && b[9] === 0x41 ? 'wav' : 'riff';
  return 'bin';
}

export class Ext4Volume {
  constructor(src, start, sb, note = '', useBackupGdt = false) {
    this.src = src;
    this.start = start;
    this.sb = sb;
    this.note = note;
    this.useBackupGdt = useBackupGdt;
    this.kind = sb.kind;
    this.bs = sb.bs;
    this.blocksCount = sb.blocks;
    this.clusterSize = sb.bs;
    this.groups = null;
    this.journal = null;
    this.cache = new Map();
    this.bitmaps = new Map();
  }

  summary() {
    const mb = (this.blocksCount * this.bs) / MB;
    return `${this.kind} volume at byte offset ${this.start.toLocaleString('en-US')} (${mb.toFixed(0)} MB)` +
      (this.sb.label ? ` "${this.sb.label}"` : '') + (this.note ? ' - ' + this.note : '');
  }

  blockOffset(n) { return this.start + n * this.bs; }

  async readBlock(n) {
    if (n < 0 || n >= this.blocksCount) return new Uint8Array(0);
    let b = this.cache.get(n);
    if (b) return b;
    b = await this.src.read(this.blockOffset(n), this.bs);
    if (this.cache.size > 512) this.cache.clear();
    this.cache.set(n, b);
    return b;
  }

  /** Same call the FAT volumes have; reads the group descriptors. */
  async loadFat() { await this.init(); }

  async init() {
    if (this.groups) return;
    const sb = this.sb;
    if (sb.unsupported) throw new Ext4Error(`This ${sb.unsupported} is not supported yet`);
    const gdtBlock = (this.useBackupGdt ? sb.firstData + sb.bpg : sb.firstData) + 1;
    const bytes = sb.groups * sb.descSize;
    if (bytes > 128 * MB) throw new Ext4Error('too many block groups');
    const raw = await this.src.read(this.blockOffset(gdtBlock), bytes);
    if (raw.length < bytes) throw new Ext4Error('the group descriptor table is cut off');
    const is64 = sb.descSize >= 64;
    const groups = [];
    for (let g = 0; g < sb.groups; g++) {
      const o = g * sb.descSize;
      const hi = (off) => (is64 ? u32(raw, o + off) * 4294967296 : 0);
      groups.push({
        blockBitmap: u32(raw, o) + hi(0x20),
        inodeBitmap: u32(raw, o + 4) + hi(0x24),
        inodeTable: u32(raw, o + 8) + hi(0x28),
        flags: u16(raw, o + 0x12),
      });
    }
    const g0 = groups[0];
    if (!g0 || !g0.inodeTable || g0.inodeTable >= this.blocksCount) throw new Ext4Error('the group descriptors are damaged');
    this.groups = groups;
  }

  // -- inodes -------------------------------------------------------------------------------

  inodeSlot(ino) {
    const sb = this.sb;
    const g = Math.floor((ino - 1) / sb.ipg), idx = (ino - 1) % sb.ipg;
    const gd = this.groups[g];
    if (!gd) return null;
    const byte = idx * sb.inodeSize;
    return { block: gd.inodeTable + Math.floor(byte / this.bs), off: byte % this.bs };
  }

  async readInode(ino) {
    if (!(ino >= 1 && ino <= this.sb.inodes)) return null;
    const slot = this.inodeSlot(ino);
    if (!slot) return null;
    const blk = await this.readBlock(slot.block);
    if (blk.length < slot.off + this.sb.inodeSize) return null;
    return parseInode(blk.subarray(slot.off, slot.off + this.sb.inodeSize));
  }

  // -- mapping a file's blocks ---------------------------------------------------------------

  async extentRuns(ib) {
    const runs = [];
    let incomplete = false, bad = false;
    const visit = async (buf, level) => {
      if (u16(buf, 0) !== EXTENT_MAGIC || buf.length < 12) { incomplete = true; return; }
      const n = u16(buf, 2), depth = u16(buf, 6);
      if (n > Math.floor((buf.length - 12) / 12) || depth > 5 || level > 5) { incomplete = true; return; }
      for (let i = 0; i < n; i++) {
        const o = 12 + 12 * i;
        if (depth === 0) {
          const len = u16(buf, o + 4);
          const un = len > 32768, cnt = un ? len - 32768 : len;
          if (!cnt) continue;
          const p = u16(buf, o + 6) * 4294967296 + u32(buf, o + 8);
          if (p + cnt > this.blocksCount) bad = true;
          runs.push({ l: u32(buf, o), p, n: cnt, un });
        } else {
          const leaf = u32(buf, o + 4) + u16(buf, o + 8) * 4294967296;
          if (leaf >= this.blocksCount) { bad = true; continue; }
          const node = await this.readBlock(leaf);
          if (node.length < this.bs) { incomplete = true; continue; }
          await visit(node, level + 1);
        }
        if (runs.length > 2_000_000) { bad = true; return; }
      }
    };
    await visit(ib, 0);
    return { runs, incomplete, bad };
  }

  async blockMapRuns(ib, size) {
    const bs = this.bs, per = bs / 4, need = Math.ceil(size / bs);
    const runs = [];
    let lbn = 0, incomplete = false, bad = false;
    const add = (l, p) => {
      if (p >= this.blocksCount) { bad = true; return; }
      const last = runs[runs.length - 1];
      if (last && last.l + last.n === l && last.p + last.n === p) last.n++; else runs.push({ l, p, n: 1, un: false });
    };
    const ind = async (ptr, level) => {
      const span = per ** level;
      if (!ptr) { lbn += span; return; }
      if (ptr >= this.blocksCount) { bad = true; lbn += span; return; }
      const blk = await this.readBlock(ptr);
      if (blk.length < bs) { incomplete = true; lbn += span; return; }
      for (let i = 0; i < per && lbn < need; i++) {
        const q = u32(blk, i * 4);
        if (level === 1) { if (q) add(lbn, q); lbn++; } else await ind(q, level - 1);
      }
    };
    for (let i = 0; i < 12 && lbn < need; i++) { const q = u32(ib, i * 4); if (q) add(lbn, q); lbn++; }
    for (let level = 1; level <= 3 && lbn < need; level++) await ind(u32(ib, 48 + 4 * (level - 1)), level);
    return { runs, incomplete, bad };
  }

  /** [[absoluteOffset|null, length]], null = zeros (a hole); trimmed to `size`. */
  toRanges(runs, size) {
    const bs = this.bs;
    const rs = runs.slice().sort((a, b) => a.l - b.l);
    const ranges = [];
    const push = (abs, len) => {
      const last = ranges[ranges.length - 1];
      if (last && abs !== null && last[0] !== null && last[0] + last[1] === abs) last[1] += len;
      else if (last && abs === null && last[0] === null) last[1] += len;
      else ranges.push([abs, len]);
    };
    let pos = 0, left = size, overlap = false;
    for (const r of rs) {
      if (left <= 0) break;
      const from = r.l * bs;
      if (from < pos) { overlap = true; continue; }
      if (from > pos) { const gap = Math.min(from - pos, left); push(null, gap); pos += gap; left -= gap; if (left <= 0) break; }
      const len = Math.min(r.n * bs, left);
      push(r.un ? null : this.blockOffset(r.p), len);
      pos += len;
      left -= len;
    }
    if (left > 0) push(null, left);                           // a hole at the end reads as zeros
    return { ranges, overlap };
  }

  async readRanges(ranges, want) {
    const out = new Uint8Array(want);
    let filled = 0;
    for (const [abs, len] of ranges) {
      const take = Math.min(len, want - filled);
      if (take <= 0) break;
      if (abs !== null) out.set(await this.src.read(abs, take), filled);
      filled += take;
    }
    return out;
  }

  /** The "system.data" extended attribute inside an inode: the part of inline data past the first 60 bytes. */
  inlineXattr(inode) {
    const raw = inode.raw, start = 128 + inode.extra;
    if (raw.length < start + 4 || u32(raw, start) !== 0xEA020000) return null;
    let p = start + 4;
    const base = p;
    while (p + 16 <= raw.length && u32(raw, p) !== 0) {
      const nameLen = raw[p], idx = raw[p + 1], voff = u16(raw, p + 2), vsize = u32(raw, p + 8);
      const name = Array.from(raw.subarray(p + 16, p + 16 + nameLen), (c) => String.fromCharCode(c)).join('');
      if (idx === 7 && name === 'data') {
        if (base + voff + vsize > raw.length) return null;
        return raw.subarray(base + voff, base + voff + vsize);
      }
      p += (16 + nameLen + 3) & ~3;
    }
    return null;
  }

  async inlineData(inode) {
    const size = inode.size;
    if (size <= 60) return inode.ib.slice(0, size);
    const x = this.inlineXattr(inode);
    if (!x) return null;
    const out = new Uint8Array(size);
    out.set(inode.ib);
    out.set(x.subarray(0, Math.min(x.length, size - 60)), 60);
    return out;
  }

  // -- the block bitmap: is a block in use right now? ------------------------------------------

  async blockUsed(b) {
    const sb = this.sb;
    const g = Math.floor((b - sb.firstData) / sb.bpg);
    const gd = this.groups[g];
    if (!gd || gd.flags & GD_BLOCK_UNINIT) return false;
    let bm = this.bitmaps.get(g);
    if (bm === undefined) {
      const raw = await this.readBlock(gd.blockBitmap);
      bm = raw.length === this.bs ? raw : null;
      this.bitmaps.set(g, bm);
    }
    if (!bm) return false;                                    // unreadable bitmap: do not cry wolf
    const i = (b - sb.firstData) % sb.bpg;
    return ((bm[i >> 3] >> (i & 7)) & 1) === 1;
  }

  async anyUsed(runs) {
    for (const r of runs) {
      if (r.un) continue;
      for (let k = 0; k < r.n; k++) if (await this.blockUsed(r.p + k)) return true;
    }
    return false;
  }

  // -- the journal -----------------------------------------------------------------------------

  /** Reads every descriptor of the journal and remembers where each journaled copy of a block is. */
  async loadJournal(onProgress, signal) {
    if (this.journal) return this.journal;
    const none = { copies: new Map(), blocks: 0, ok: false };
    this.journal = none;
    const sb = this.sb;
    if (!sb.hasJournal || !sb.journalInum || sb.journalDev) return none;
    let inode = await this.readInode(sb.journalInum);
    let map = null;
    const tryMap = async (ino) => {
      if (!ino || (ino.type !== S_REG) || !ino.size) return null;
      const m = (ino.flags & FL_EXTENTS) ? await this.extentRuns(ino.ib) : await this.blockMapRuns(ino.ib, ino.size);
      return m.runs.length && !m.bad ? { m, size: ino.size } : null;
    };
    map = await tryMap(inode);
    if (!map && sb.jnlBackup) {                              // the superblock keeps a copy of the journal's block list
      const ib = sb.jnlBackup.subarray(0, 60);
      const size = u32(sb.jnlBackup, 64) + u32(sb.jnlBackup, 60) * 4294967296;
      const ino = { type: S_REG, size, ib, flags: u16(ib, 0) === EXTENT_MAGIC ? FL_EXTENTS : 0 };
      map = await tryMap(ino);
    }
    if (!map) return none;

    const { ranges } = this.toRanges(map.m.runs, map.size);
    const bs = this.bs;
    const segs = [];
    let l = 0;
    for (const [abs, len] of ranges) {
      if (abs === null) return none;
      segs.push({ from: l, to: l + Math.floor(len / bs), abs });
      l += Math.floor(len / bs);
    }
    const total = l;
    const jabs = (lb) => {
      for (const s of segs) if (lb >= s.from && lb < s.to) return s.abs + (lb - s.from) * bs;
      return -1;
    };
    const head = await this.src.read(jabs(0), 1024);
    if (head.length < 1024 || u32be(head, 0) !== JMAGIC) return none;
    const btype = u32be(head, 4);
    if (btype !== 3 && btype !== 4) return none;
    const jbs = u32be(head, 12);
    if (jbs !== bs) return none;
    const maxlen = Math.min(u32be(head, 16), total), first = Math.max(1, u32be(head, 20));
    const incompat = btype === 4 ? u32be(head, 40) : 0;
    const tagSize = (incompat & 0x10) ? 16 : (incompat & 2 ? 12 : 8) + (incompat & 8 ? 2 : 0);
    const tail = (incompat & 0x18) ? 4 : 0;

    const copies = new Map();
    let chunkLo = 0, chunkHi = 0, chunk = null;
    const jread = async (lb) => {
      if (!(lb >= chunkLo && lb < chunkHi)) {
        const s = segs.find((x) => lb >= x.from && lb < x.to);
        if (!s) return null;
        const n = Math.min(1024, s.to - lb);
        chunk = await this.src.read(s.abs + (lb - s.from) * bs, n * bs);
        chunkLo = lb;
        chunkHi = lb + Math.floor(chunk.length / bs);
        if (chunkHi <= chunkLo) return null;
      }
      return chunk.subarray((lb - chunkLo) * bs, (lb - chunkLo + 1) * bs);
    };

    let lb = first, tick = 0;
    while (lb < maxlen) {
      const b = await jread(lb);
      if (!b) break;
      if (u32be(b, 0) === JMAGIC && u32be(b, 4) === 1) {
        const seq = u32be(b, 8);
        let off = 12, k = 0;
        while (off + tagSize <= bs - tail) {
          let bn, fl;
          if (incompat & 0x10) { fl = u32be(b, off + 4); bn = u32be(b, off) + u32be(b, off + 8) * 4294967296; }
          else { fl = (b[off + 6] << 8) | b[off + 7]; bn = u32be(b, off) + (tagSize >= 12 ? u32be(b, off + 8) * 4294967296 : 0); }
          off += tagSize;
          if (!(fl & 2)) off += 16;
          k++;
          if (bn < this.blocksCount && lb + k < maxlen) {
            let list = copies.get(bn);
            if (!list) copies.set(bn, (list = []));
            list.push({ seq, jl: lb + k, esc: !!(fl & 1) });
          }
          if (fl & 8) break;
        }
        lb += 1 + k;
      } else lb++;
      if (++tick % 2048 === 0) {
        checkAbort(signal);
        if (onProgress) onProgress({ phase: 'ext4journal', done: lb, total: maxlen });
        await yieldUI();
      }
    }
    for (const list of copies.values()) list.sort((a, c) => c.seq - a.seq);
    this.journal = { copies, blocks: maxlen, ok: true, jabs, bs };
    return this.journal;
  }

  async readJournalCopy(copy) {
    const j = this.journal;
    const a = j.jabs(copy.jl);
    if (a < 0) return null;
    const b = await this.src.read(a, this.bs);
    if (b.length < this.bs) return null;
    if (copy.esc) {
      const c = b.slice();
      c[0] = 0xC0; c[1] = 0x3B; c[2] = 0x39; c[3] = 0x98;
      return c;
    }
    return b;
  }

  /** Is this inode image a believable file or folder as it was while alive? */
  plausibleOld(inode, wantDir) {
    if (!inode || inode.links === 0 || inode.dtime !== 0) return false;
    if (inode.type !== (wantDir ? S_DIR : S_REG) || inode.size <= 0) return false;
    if (inode.size > this.blocksCount * this.bs) return false;
    if (inode.flags & FL_INLINE) return true;
    if (inode.flags & FL_EXTENTS) return u16(inode.ib, 0) === EXTENT_MAGIC && u16(inode.ib, 2) > 0 && u16(inode.ib, 2) <= 4;
    for (let i = 0; i < 60; i++) if (inode.ib[i]) return true;
    return false;
  }

  /** The newest believable pre-delete image of inode `ino` from the journal, or null. */
  async oldInode(ino, { wantDir = false, avoidGen = null, maxSeq = Infinity } = {}) {
    const j = this.journal;
    if (!j || !j.ok) return null;
    const slot = this.inodeSlot(ino);
    const list = slot && j.copies.get(slot.block);
    if (!list) return null;
    for (const c of list) {
      if (c.seq > maxSeq) continue;                          // written after this file was deleted: someone else's inode now
      const blk = await this.readJournalCopy(c);
      if (!blk || blk.length < slot.off + this.sb.inodeSize) continue;
      const inode = parseInode(blk.subarray(slot.off, slot.off + this.sb.inodeSize));
      if (avoidGen !== null && inode.gen === avoidGen) continue;
      if (this.plausibleOld(inode, wantDir)) return inode;
    }
    return null;
  }

  // -- folders ---------------------------------------------------------------------------------

  /** Reads a folder: live entries, and (optionally) the names of entries that used to be there. */
  async readDir(inode, withStale, ino = 0) {
    const entries = [], stale = [];
    let m;
    const j = this.journal && this.journal.ok ? this.journal : null;
    const maxIno = this.sb.inodes;
    const seenStale = new Set();
    // maxSeq: the newest journal transaction that can still hold this file's inode. A name last seen in a
    // folder copy was deleted in the next transaction of that folder block; Infinity when that is unknown.
    const addStale = (name, sino, ft, strict, maxSeq = Infinity) => {
      const nm = decodeName(name, strict);
      if (!nm) return;
      const key = sino + '|' + nm;
      if (seenStale.has(key)) return;
      seenStale.add(key);
      stale.push({ name: nm, ino: sino, ft, maxSeq });
    };
    const inlineParts = (i) => {
      const parts = [i.ib.subarray(4, 60)];
      const x = this.inlineXattr(i);
      if (x && x.length >= 12) parts.push(x);
      return parts;
    };
    if (inode.flags & FL_INLINE) {                           // a small folder kept inside its inode
      for (const buf of inlineParts(inode)) {
        for (const e of dirents(buf)) {
          const nm = e.ino && e.ino <= maxIno ? decodeName(e.name, false) : null;
          if (nm) entries.push({ name: nm, ino: e.ino, ft: e.ft });
          if (withStale && e.ino) for (const st of staleAfter(buf, e, maxIno)) addStale(st.name, st.ino, st.ft, true);
        }
      }
      if (withStale && j && ino) {                           // older images of this folder's inode, from the journal
        const slot = this.inodeSlot(ino);
        for (const c of (slot && j.copies.get(slot.block)) || []) {
          const blk = await this.readJournalCopy(c);
          if (!blk || blk.length < slot.off + this.sb.inodeSize) continue;
          const old = parseInode(blk.subarray(slot.off, slot.off + this.sb.inodeSize));
          if (old.type !== S_DIR || !(old.flags & FL_INLINE) || old.links === 0) continue;
          for (const buf of inlineParts(old)) for (const e of dirents(buf)) if (e.ino && e.ino <= maxIno) addStale(e.name, e.ino, e.ft, true);
        }
      }
      return { entries, stale };
    }
    try { m = (inode.flags & FL_EXTENTS) ? await this.extentRuns(inode.ib) : await this.blockMapRuns(inode.ib, inode.size); } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      return { entries, stale };
    }
    let nblocks = 0;
    for (const r of m.runs.slice().sort((a, b) => a.l - b.l)) {
      if (r.un) continue;
      for (let k = 0; k < r.n; k++) {
        if (++nblocks > MAX_DIR_BLOCKS) return { entries, stale };
        const pb = r.p + k;
        const buf = await this.readBlock(pb);
        if (buf.length < this.bs) continue;
        for (const e of dirents(buf)) {
          if (!e.ino || e.ino > maxIno) continue;
          const nm = decodeName(e.name, false);
          if (!nm) continue;
          entries.push({ name: nm, ino: e.ino, ft: e.ft });
          if (withStale) for (const s of staleAfter(buf, e, maxIno)) addStale(s.name, s.ino, s.ft, true);
        }
        if (withStale && j) {
          const copies = j.copies.get(pb) || [];                 // newest first
          for (let ci = 0; ci < copies.length; ci++) {
            const old = await this.readJournalCopy(copies[ci]);
            if (!old) continue;
            const bound = ci > 0 ? copies[ci - 1].seq : Infinity;
            for (const e of dirents(old)) if (e.ino && e.ino <= maxIno) addStale(e.name, e.ino, e.ft, true, bound);
          }
        }
      }
    }
    return { entries, stale };
  }

  // -- walking -------------------------------------------------------------------------------

  /** Builds the entry the app lists, from an inode image (live, or an old copy from the journal). */
  async makeEntry(inode, { ino, path, name, deleted, orphan = false }) {
    const size = inode.size;
    let status = 'ok', ranges = [], inline = null, contiguous = true;
    if (inode.flags & (FL_ENCRYPT | FL_COMPR)) {
      status = 'unsupported';
    } else if (size > this.blocksCount * this.bs) {
      status = 'bad-size';
    } else if (inode.flags & FL_INLINE) {
      inline = await this.inlineData(inode);
      if (!inline) { inline = new Uint8Array(0); status = 'partial'; } else if (deleted) status = 'deleted';
    } else if (size > 0) {
      const m = (inode.flags & FL_EXTENTS) ? await this.extentRuns(inode.ib) : await this.blockMapRuns(inode.ib, size);
      const t = this.toRanges(m.runs, size);
      ranges = t.ranges;
      contiguous = ranges.length <= 1;
      if (m.bad) status = 'bad-range';
      else if (t.overlap) status = 'bad-size';
      else if (m.incomplete) status = deleted ? 'deleted-maybe-overwritten' : 'partial';
      else if (deleted) status = (await this.anyUsed(m.runs)) ? 'deleted-maybe-overwritten' : 'deleted';
    } else if (deleted) {
      status = 'deleted';
    }
    return {
      path, name, isDir: false, size, cluster: ino, deleted, mtime: inode.mtime, contiguous, orphan,
      ext4: { status, ranges, inline },
    };
  }

  async* walk({ includeDeleted = true, onProgress, signal } = {}) {
    await this.init();
    if (includeDeleted) await this.loadJournal(onProgress, signal);

    const liveInodes = new Set(), livePaths = new Set(), stale = [];
    const queue = [{ ino: ROOT, path: '' }];
    const visited = new Set();
    let done = 0;

    // Pass 1: the live tree.
    for (let qi = 0; qi < queue.length; qi++) {
      checkAbort(signal);
      const d = queue[qi];
      if (visited.has(d.ino) || d.path.split('/').length > 64) continue;
      visited.add(d.ino);
      const dir = await this.readInode(d.ino);
      if (!dir || dir.type !== S_DIR || dir.links === 0 || dir.dtime !== 0) continue;
      liveInodes.add(d.ino);
      const { entries, stale: st } = await this.readDir(dir, includeDeleted, d.ino);
      const here = new Set();
      for (const e of entries) {
        if (e.name === '.' || e.name === '..') continue;
        here.add(e.name);
        const inode = await this.readInode(e.ino);
        const path = d.path ? d.path + '/' + e.name : e.name;
        if (!inode || inode.mode === 0 || inode.links === 0 || inode.dtime !== 0) {
          stale.push({ dir: d.path, name: e.name, ino: e.ino, ft: e.ft, broken: true });
          continue;
        }
        if (inode.type === S_DIR) { queue.push({ ino: e.ino, path }); liveInodes.add(e.ino); continue; }
        if (inode.type !== S_REG) continue;
        liveInodes.add(e.ino);
        livePaths.add(path);
        yield await this.makeEntry(inode, { ino: e.ino, path, name: e.name, deleted: false });
      }
      for (const s of st) if (!here.has(s.name)) stale.push({ dir: d.path, name: s.name, ino: s.ino, ft: s.ft, maxSeq: s.maxSeq });
      if (onProgress && ++done % 20 === 0) onProgress({ phase: 'ext4', done: Math.min(done, queue.length), total: queue.length });
      if (done % 50 === 0) await yieldUI();
    }
    if (onProgress) onProgress({ phase: 'ext4', done: queue.length, total: queue.length });
    if (!includeDeleted) return;

    // Pass 2: names that used to be there. The file's content comes from its old inode in the journal.
    const handled = new Set();
    const work = stale.map((s) => ({ ...s, depth: 0 }));
    for (let wi = 0; wi < work.length && wi < 500000; wi++) {
      checkAbort(signal);
      if (wi % 100 === 0) await yieldUI();
      const s = work[wi];
      const path = s.dir ? s.dir + '/' + s.name : s.name;
      if (livePaths.has(path) || handled.has(s.ino + '|' + path)) continue;
      handled.add(s.ino + '|' + path);
      const cur = await this.readInode(s.ino);
      const curLive = cur && cur.mode !== 0 && cur.links > 0 && cur.dtime === 0;
      const bound = s.maxSeq === undefined ? Infinity : s.maxSeq;
      if (curLive && cur.type === S_DIR && s.ft !== 2) continue;

      if (s.ft === 2 || (curLive && cur.type === S_DIR)) {
        const od = await this.oldInode(s.ino, { wantDir: true, avoidGen: curLive ? cur.gen : null, maxSeq: bound });
        if (od && s.depth < 32) {
          const kids = (await this.readDir(od, false, s.ino)).entries.concat((await this.readDir(od, true, s.ino)).stale);
          for (const e of kids) if (e.name !== '.' && e.name !== '..') work.push({ dir: path, name: e.name, ino: e.ino, ft: e.ft, depth: s.depth + 1, maxSeq: bound });
        }
        continue;
      }

      let inode = null;
      if (curLive && liveInodes.has(s.ino) && !s.broken) {
        // The inode number now belongs to a live file. If this name's folder history says when it was deleted,
        // the file that used to have this name is the older occupant of the inode.
        if (!Number.isFinite(bound)) continue;
        inode = await this.oldInode(s.ino, { avoidGen: cur.gen, maxSeq: bound });
        if (!inode) continue;
      } else if (curLive) {
        inode = cur;                                                     // alive but nothing names it any more
      } else if (cur && cur.type === S_REG && cur.links === 0 && this.plausibleOld({ ...cur, links: 1, dtime: 0 }, false)) {
        inode = cur;                                                     // a dead inode that kept its size and extents
      }
      if (!inode) inode = await this.oldInode(s.ino, { wantDir: false, avoidGen: curLive ? cur.gen : null, maxSeq: bound });
      if (!inode) {
        // The name is known but the old inode is gone from the journal: list it, marked as lost.
        yield {
          path, name: s.name, isDir: false, size: 0, cluster: s.ino, deleted: true, mtime: null, contiguous: true, orphan: false,
          ext4: { status: 'bad-size', ranges: [], inline: null },
        };
        continue;
      }
      yield await this.makeEntry(inode, { ino: s.ino, path, name: s.name, deleted: true });
    }

    // Pass 3: old inodes in the journal that no name points to (the folder block was reused).
    const j = this.journal;
    if (!j || !j.ok) return;
    const sb = this.sb, perBlock = Math.floor(this.bs / sb.inodeSize);
    const namedIno = new Set([...handled].map((h) => Number(h.slice(0, h.indexOf('|')))));
    let orphans = 0;
    for (let g = 0; g < this.groups.length; g++) {
      const gd = this.groups[g];
      const nBlocks = Math.ceil((sb.ipg * sb.inodeSize) / this.bs);
      for (let k = 0; k < nBlocks; k++) {
        if (!j.copies.has(gd.inodeTable + k)) continue;
        checkAbort(signal);
        for (let i = 0; i < perBlock; i++) {
          const ino = g * sb.ipg + k * perBlock + i + 1;
          if (ino < sb.firstIno || namedIno.has(ino) || liveInodes.has(ino)) continue;
          const cur = await this.readInode(ino);
          if (cur && cur.mode !== 0 && cur.links > 0 && cur.dtime === 0) continue;
          const old = await this.oldInode(ino, { wantDir: false });
          if (!old) continue;
          namedIno.add(ino);
          let ext = 'bin';
          if (!(old.flags & (FL_ENCRYPT | FL_COMPR))) {
            const e = await this.makeEntry(old, { ino, path: '', name: '', deleted: true });
            const first = e.ext4.inline || (e.ext4.ranges[0] && e.ext4.ranges[0][0] !== null ? await this.src.read(e.ext4.ranges[0][0], 16) : new Uint8Array(0));
            ext = sniffExt(first);
            const name = `inode_${ino}.${ext}`;
            e.name = name;
            e.path = '_lost/' + name;
            e.orphan = true;
            yield e;
            if (++orphans > 200000) return;
          }
        }
      }
    }
  }

  /** -> { runs: [[offset|null, length]], status, inline? } (offset null = zeros) */
  fileRuns(ent) {
    const x = ent.ext4;
    return { runs: x.ranges, status: x.status, inline: x.inline };
  }
}

/** The ext superblock at `start`, or its backup copy when the main one is damaged. -> Ext4Volume | null */
export async function openExt4(src, start) {
  const main = parseExt4Super(await src.read(start + 1024, 1024));
  if (main && main.groupNr === 0) return new Ext4Volume(src, start, main);
  const NOTE = 'the main superblock was damaged - used a backup copy';
  for (const bs of [4096, 1024, 2048]) {
    // Backups sit at the start of block group 1. The group size is usually 8 x block size, but not always.
    for (const bpg of new Set([8 * bs, 1024, 2048, 4096, 8192, 16384, 32768, 65536])) {
      if (bpg > 8 * bs || bpg % 8) continue;
      const first = bs === 1024 ? 1 : 0;
      const b = parseExt4Super(await src.read(start + (first + bpg) * bs, 1024));
      if (b && b.bs === bs && b.bpg === bpg && b.groupNr === 1) return new Ext4Volume(src, start, b, NOTE, true);
    }
  }
  return null;
}

