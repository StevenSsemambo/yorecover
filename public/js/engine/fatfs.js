// Phase 2 in JavaScript: read FAT12/16/32 and exFAT file systems from damaged disks.
//
// Brings back original names (long and Unicode), folders, dates and DELETED files,
// and copes with: destroyed partition table (volume found by scanning for its boot
// sector), destroyed boot sector (backup copy), wiped FAT (files assumed to be in one
// piece) and wiped root folder (sub-folders found by their "." / ".." entries).
// Everything is read-only.

import { u16, u32, u64, eq, ascii, MB, dosDatetime, yieldUI, checkAbort, concat, safeComponent } from './util.js';
import { NtfsVolume, NtfsError, parseNtfsBoot } from './ntfs.js';
import { Ext4Error, parseExt4Super, openExt4 } from './ext4.js';

export class FsError extends Error {}

const FILE_MAGIC = ascii('FILE');
const BACKUP_NOTE = 'boot sector was damaged - used the backup copy';

// -- names --------------------------------------------------------------------

const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

export const cp437 = (bytes) => {
  let s = '';
  for (const b of bytes) s += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
  return s;
};

const BAD83 = new Set(Array.from('"*+,./:;<=>?[\\]|', (c) => c.charCodeAt(0)));
const DOT = ascii('.          ');
const DOTDOT = ascii('..         ');
const EXFAT_NAME = ascii('EXFAT   ');
const UTF16 = () => new TextDecoder('utf-16le', { ignoreBOM: true });

function plausibleShort(n) {
  for (let i = 0; i < 11; i++) {
    const c = n[i];
    if (c < 0x20 && !(i === 0 && c === 0x05)) return false;
    if (BAD83.has(c)) return false;
  }
  return true;
}

export function lfnChecksum(n) {
  let s = 0;
  for (let i = 0; i < 11; i++) s = ((((s & 1) << 7) + (s >> 1) + n[i]) & 0xFF);
  return s;
}

function shortName(name11, nt, deleted) {
  const b = Array.from(name11);
  if (deleted) b[0] = 0x5F;                 // the real first letter was overwritten by 0xE5
  else if (b[0] === 0x05) b[0] = 0xE5;
  let base = cp437(b.slice(0, 8)).replace(/ +$/, '');
  let ext = cp437(b.slice(8)).replace(/ +$/, '');
  if (nt & 0x08) base = base.toLowerCase();
  if (nt & 0x10) ext = ext.toLowerCase();
  return base + (ext ? '.' + ext : '');
}

function lfnText(entries) {
  const parts = [];
  for (let k = entries.length - 1; k >= 0; k--) {
    const e = entries[k];
    parts.push(e.subarray(1, 11), e.subarray(14, 26), e.subarray(28, 32));
  }
  const text = UTF16().decode(concat(parts));
  const end = text.indexOf('\u0000');
  return end === -1 ? text : text.slice(0, end);
}

function lfnValid(entries, name11, deleted) {
  const ck = entries[0][13];
  for (const e of entries) if (e[13] !== ck) return false;
  if (!deleted) {
    const first = entries[0][0];
    if (!(first & 0x40) || (first & 0x1F) !== entries.length) return false;
    return lfnChecksum(name11) === ck;
  }
  // Deleted: the first byte of the short name was replaced by 0xE5, so try every
  // possible original byte until the checksum matches.
  const tmp = Uint8Array.from(name11);
  for (let c = 0x21; c < 0x100; c++) {
    tmp[0] = c;
    if (lfnChecksum(tmp) === ck) return true;
  }
  return false;
}

// -- boot sectors ----------------------------------------------------------------

function parseExfatBoot(bs) {
  const bpsShift = bs[108], spcShift = bs[109];
  if (bpsShift < 9 || bpsShift > 12 || spcShift > 25 - bpsShift) return null;
  const fatOff = u32(bs, 80), fatLen = u32(bs, 84), heapOff = u32(bs, 88);
  const clusters = u32(bs, 92), root = u32(bs, 96), nfats = bs[110];
  if ((nfats !== 1 && nfats !== 2) || clusters === 0 || fatOff === 0 || heapOff <= fatOff) return null;
  if (root < 2 || root >= clusters + 2) return null;
  return {
    type: 'exFAT', bps: 2 ** bpsShift, spc: 2 ** spcShift, fatOff, fatLen, heapOff,
    clusters, rootCluster: root, nfats, total: u64(bs, 72), bk: 12,
  };
}

/** Describe the volume if `bs` is a plausible FAT/exFAT boot sector, else null.
 *  Strict on purpose: random sectors must not pass. */
export function parseBoot(bs) {
  if (bs.length < 512 || bs[510] !== 0x55 || bs[511] !== 0xAA) return null;
  if (eq(bs, 3, EXFAT_NAME)) return parseExfatBoot(bs);
  if (bs[0] !== 0xEB && bs[0] !== 0xE9) return null;
  const bps = u16(bs, 11), spc = bs[13], res = u16(bs, 14), nfats = bs[16];
  const rootEntries = u16(bs, 17), tot16 = u16(bs, 19), fatsz16 = u16(bs, 22), tot32 = u32(bs, 32);
  if (![512, 1024, 2048, 4096].includes(bps)) return null;
  if (spc === 0 || (spc & (spc - 1)) || spc > 128) return null;
  if (res < 1 || nfats < 1 || nfats > 4) return null;
  const is32 = fatsz16 === 0 && rootEntries === 0;
  const fatsz = is32 ? u32(bs, 36) : fatsz16;
  const total = tot16 || tot32;
  if (!fatsz || !total) return null;
  const rootSectors = Math.floor((rootEntries * 32 + bps - 1) / bps);
  const dataSectors = total - res - nfats * fatsz - rootSectors;
  if (dataSectors <= 0) return null;
  const clusters = Math.floor(dataSectors / spc);
  let type, rootCluster = 0, bk = 0;
  if (is32) {
    type = 'FAT32';
    rootCluster = u32(bs, 44);
    bk = u16(bs, 50);
    if (rootCluster < 2 || rootCluster >= clusters + 2) return null;
  } else {
    if (rootEntries === 0) return null;
    type = clusters < 4085 ? 'FAT12' : 'FAT16';
  }
  return { type, bps, spc, res, nfats, fatsz, rootEntries, total, clusters, rootCluster, bk };
}

// -- directory parsing --------------------------------------------------------------

const fatCluster = (e, fat32) => u16(e, 26) + (fat32 ? u16(e, 20) * 65536 : 0);

/** Parse a FAT directory into [{name,isDir,cluster,size,mtime,deleted}], deleted ones included. */
export function parseFatDir(data, fat32, validCluster) {
  const out = [];
  let lfn = [];
  for (let pos = 0; pos + 32 <= data.length; pos += 32) {
    const e = data.subarray(pos, pos + 32);
    const b0 = e[0];
    if (b0 === 0x00) break;                         // end of directory
    const attr = e[11];
    if ((attr & 0x3F) === 0x0F) { lfn.push(e); continue; }     // long-name fragment
    const pending = lfn;
    lfn = [];
    if ((attr & 0x08) || (attr & 0xC0)) continue;    // volume label / reserved bits
    const name11 = e.subarray(0, 11);
    if (eq(name11, 0, DOT) || eq(name11, 0, DOTDOT) || !plausibleShort(name11)) continue;
    const deleted = b0 === 0xE5;
    const isDir = !!(attr & 0x10);
    const cluster = fatCluster(e, fat32);
    let size = u32(e, 28);
    if (isDir) {
      if (!validCluster(cluster)) continue;
      size = 0;
    } else if (cluster === 0) {
      if (size !== 0) continue;
    } else if (!validCluster(cluster)) {
      continue;
    }
    let name = null;
    if (pending.length && lfnValid(pending, name11, deleted)) name = lfnText(pending);
    if (!name) name = shortName(name11, e[12], deleted);
    out.push({ name, isDir, cluster, size, mtime: dosDatetime(u16(e, 24), u16(e, 22)), deleted });
  }
  return out;
}

const plausibleDirent = (e) => {
  const attr = e[11];
  if ((attr & 0x3F) === 0x0F) return true;
  return (attr & 0xC0) === 0 && plausibleShort(e.subarray(0, 11));
};

/** exFAT: each item is a set: 0x85 file entry + 0xC0 stream + 0xC1 names (0x05/0x40/0x41 if deleted). */
export function parseExfatDir(data, validCluster) {
  const out = [];
  const dec = UTF16();
  const n = data.length;
  let i = 0;
  while (i + 32 <= n) {
    const t = data[i];
    if (t === 0x00) break;
    if (t !== 0x85 && t !== 0x05) { i += 32; continue; }
    const cnt = data[i + 1];
    const end = i + 32 * (1 + cnt);
    if (cnt < 2 || cnt > 18 || end > n) { i += 32; continue; }
    const s = data.subarray(i + 32, i + 64);
    if (s[0] !== 0xC0 && s[0] !== 0x40) { i += 32; continue; }
    const nameLen = s[3], flags = s[1];
    const first = u32(s, 20), dlen = u64(s, 24);
    const nb = new Uint8Array(30 * (cnt - 1));
    let ok = true;
    for (let k = 2; k <= cnt; k++) {
      const ne = data.subarray(i + 32 * k, i + 32 * k + 32);
      if (ne[0] !== 0xC1 && ne[0] !== 0x41) { ok = false; break; }
      nb.set(ne.subarray(2, 32), 30 * (k - 2));
    }
    if (!ok || nameLen === 0 || nameLen * 2 > nb.length) { i += 32; continue; }
    const name = dec.decode(nb.subarray(0, nameLen * 2));
    if ([...name].some((ch) => ch.charCodeAt(0) < 0x20)) { i += 32; continue; }
    if (first === 0) { if (dlen !== 0) { i += 32; continue; } }
    else if (!validCluster(first)) { i += 32; continue; }
    const ts = u32(data, i + 12);
    out.push({
      name, isDir: !!(u16(data, i + 4) & 0x10), cluster: first, size: dlen,
      mtime: dosDatetime(ts >>> 16, ts & 0xFFFF), deleted: t === 0x05, contiguous: !!(flags & 0x02),
    });
    i = end;
  }
  return out;
}

// -- volumes ---------------------------------------------------------------------------

const MAX_DIR_BYTES = 64 * MB;

function entryOf(raw, path, deleted, orphan) {
  return {
    path, name: raw.name, isDir: raw.isDir, size: raw.size, cluster: raw.cluster, deleted,
    mtime: raw.mtime, contiguous: !!raw.contiguous, orphan,
  };
}

class VolumeBase {
  constructor(src, start, bpb, note = '') {
    this.src = src;
    this.start = start;
    this.bpb = bpb;
    this.note = note;
    this.bps = bpb.bps;
    this.spc = bpb.spc;
    this.clusterSize = this.bps * this.spc;
    this.clusters = bpb.clusters;
    this.fat = null;
  }

  validCluster(c) { return c >= 2 && c < this.clusters + 2; }

  summary() {
    const mb = (this.bpb.total * this.bps) / MB;
    return `${this.kind} volume at byte offset ${this.start.toLocaleString('en-US')} (${mb.toFixed(0)} MB)` +
      (this.note ? ' - ' + this.note : '');
  }

  /** Cluster numbers -> [[absoluteOffset, length]], merging neighbours. */
  runs(clusters, size) {
    const runs = [];
    let remaining = size, i = 0;
    while (i < clusters.length && remaining > 0) {
      let j = i;
      while (j + 1 < clusters.length && clusters[j + 1] === clusters[j] + 1) j++;
      const length = Math.min((j - i + 1) * this.clusterSize, remaining);
      runs.push([this.clusterOffset(clusters[i]), length]);
      remaining -= length;
      i = j + 1;
    }
    return runs;
  }

  async readClusters(clusters) {
    const parts = [];
    for (const [off, len] of this.runs(clusters, clusters.length * this.clusterSize)) {
      parts.push(await this.src.read(off, len));
    }
    return concat(parts);
  }

  async bestFatCopy(firstOffset, copyBytes, need) {
    let best = new Uint8Array(0), bestScore = -1;
    for (let i = 0; i < this.bpb.nfats; i++) {
      const d = await this.src.read(firstOffset + i * copyBytes, need);
      let score = 0;
      for (let k = 0; k < d.length; k++) if (d[k] !== 0) score++;   // the least-wiped copy wins
      if (score > bestScore) { best = d; bestScore = score; }
    }
    return best;
  }
}

export class FatVolume extends VolumeBase {
  constructor(src, start, bpb, note = '') {
    super(src, start, bpb, note);
    this.kind = bpb.type;
    this.fat32 = this.kind === 'FAT32';
    this.fatStart = start + bpb.res * this.bps;
    this.fatBytes = bpb.fatsz * this.bps;
    this.rootStart = this.fatStart + bpb.nfats * this.fatBytes;
    this.rootBytes = bpb.rootEntries * 32;
    this.dataStart = this.rootStart + Math.ceil(this.rootBytes / this.bps) * this.bps;
    this.rootCluster = bpb.rootCluster;
    this.eoc = { FAT12: 0xFF8, FAT16: 0xFFF8, FAT32: 0x0FFFFFF8 }[this.kind];
  }

  clusterOffset(c) { return this.dataStart + (c - 2) * this.clusterSize; }

  /** Must be awaited before nextEntry / followChain / fileRuns (walk() does it). */
  async loadFat() {
    if (this.fat) return;
    const width = { FAT12: 1.5, FAT16: 2, FAT32: 4 }[this.kind];
    const need = Math.min(this.fatBytes, Math.floor((this.clusters + 2) * width) + 4);
    const data = await this.bestFatCopy(this.fatStart, this.fatBytes, need);
    if (this.kind === 'FAT12') {
      this.fat = data;
    } else {
      const w = this.fat32 ? 4 : 2;
      const buf = data.slice(0, data.length - (data.length % w)).buffer;   // fresh, aligned copy
      this.fat = this.fat32 ? new Uint32Array(buf) : new Uint16Array(buf);
    }
  }

  nextEntry(c) {
    const t = this.fat;
    if (this.kind === 'FAT12') {
      const off = c + (c >> 1);
      if (off + 2 > t.length) return null;
      const v = t[off] | (t[off + 1] << 8);
      return c & 1 ? v >> 4 : v & 0xFFF;
    }
    if (c >= t.length) return null;
    return this.fat32 ? t[c] & 0x0FFFFFFF : t[c];
  }

  /** -> {clusters, ok}; ok=false if the chain breaks before `limit` clusters. */
  followChain(first, limit) {
    const out = [], seen = new Set();
    let c = first;
    while (out.length < limit) {
      if (!this.validCluster(c) || seen.has(c)) return { clusters: out, ok: false };
      out.push(c);
      seen.add(c);
      const nxt = this.nextEntry(c);
      if (nxt === null || nxt === 0 || nxt === this.eoc - 1) return { clusters: out, ok: false };
      if (nxt >= this.eoc) return { clusters: out, ok: true };
      c = nxt;
    }
    return { clusters: out, ok: true };
  }

  // FAT chain unusable: keep reading the following clusters while the folder seems to continue.
  async guessMore(clusters) {
    const cs = this.clusterSize;
    while (clusters.length < 256) {
      const last = clusters[clusters.length - 1];
      const tail = await this.src.read(this.clusterOffset(last) + cs - 32, 32);
      if (tail.length < 32 || tail[0] === 0) break;
      const nxt = last + 1;
      if (!this.validCluster(nxt)) break;
      const head = await this.src.read(this.clusterOffset(nxt), 32);
      if (head.length < 32 || head[0] === 0 || !plausibleDirent(head)) break;
      clusters.push(nxt);
    }
    return clusters;
  }

  async readDir(first, deleted = false) {
    if (first === 0) {
      if (!this.fat32) return this.src.read(this.rootStart, this.rootBytes);
      first = this.rootCluster;
    }
    if (!this.validCluster(first)) return new Uint8Array(0);
    let clusters, ok;
    if (deleted) {
      clusters = [first];
      ok = false;
    } else {
      ({ clusters, ok } = this.followChain(first, Math.max(1, Math.floor(MAX_DIR_BYTES / this.clusterSize))));
      if (!clusters.length) clusters = [first];
    }
    if (!ok) clusters = await this.guessMore(clusters);
    return this.readClusters(clusters);
  }

  isDirStart(data, cluster) {
    if (data.length < 32) return false;
    if (data[0] !== 0x2E && data[0] !== 0xE5) return false;
    for (let i = 1; i < 11; i++) if (data[i] !== 0x20) return false;
    return fatCluster(data, this.fat32) === cluster;
  }

  /** Async generator of entries: {path,name,isDir,size,cluster,deleted,mtime,orphan}. */
  async* walk({ includeDeleted = true, deep = false, onProgress, signal } = {}) {
    await this.loadFat();
    const seen = new Set();
    let count = 0;
    const root = await this.readDir(0);
    for await (const e of this.walkDir(root, '', false, includeDeleted, seen, false, signal)) {
      count++;
      yield e;
    }
    if (deep || count === 0) yield* this.walkOrphans(seen, includeDeleted, onProgress, signal);
  }

  async* walkDir(data, prefix, inDeleted, includeDeleted, seen, orphan, signal) {
    checkAbort(signal);
    for (const raw of parseFatDir(data, this.fat32, (c) => this.validCluster(c))) {
      const deleted = inDeleted || raw.deleted;
      if (deleted && !includeDeleted) continue;
      const path = prefix + raw.name;
      const ent = entryOf(raw, path, deleted, orphan);
      if (!raw.isDir) { yield ent; continue; }
      if (seen.has(raw.cluster)) continue;
      const sub = await this.readDir(raw.cluster, deleted);
      if (!this.isDirStart(sub, raw.cluster)) continue;
      seen.add(raw.cluster);
      yield ent;
      yield* this.walkDir(sub, path + '/', deleted, includeDeleted, seen, orphan, signal);
    }
  }

  /** Scan every cluster for the "." + ".." pair that starts a folder -> Map(cluster -> parent). */
  async findOrphanDirs(onProgress, signal) {
    const found = new Map();
    const cs = this.clusterSize;
    const per = Math.max(1, Math.floor((8 * MB) / cs));
    const end = this.clusters + 2;
    for (let c = 2; c < end; c += per) {
      checkAbort(signal);
      const n = Math.min(per, end - c);
      const data = await this.src.read(this.dataStart + (c - 2) * cs, n * cs);
      for (let k = 0; k < n; k++) {
        const o = k * cs;
        if (o + 64 > data.length) break;
        if (data[o] !== 0x2E || !(data[o + 11] & 0x10) || !eq(data, o, DOT)) continue;
        const e0 = data.subarray(o, o + 32), e1 = data.subarray(o + 32, o + 64);
        const own = c + k;
        if (fatCluster(e0, this.fat32) === own && eq(e1, 0, DOTDOT) && (e1[11] & 0x10)) {
          found.set(own, fatCluster(e1, this.fat32));
        }
      }
      if (onProgress) onProgress({ phase: 'folders', done: Math.min(c - 2 + per, this.clusters), total: this.clusters });
      await yieldUI();
    }
    return found;
  }

  async* walkOrphans(seen, includeDeleted, onProgress, signal) {
    const found = await this.findOrphanDirs(onProgress, signal);
    const tops = [...found].filter(([c, p]) => !seen.has(c) && !found.has(p)).map(([c]) => c).sort((a, b) => a - b);
    const topSet = new Set(tops);
    const rest = [...found.keys()].filter((c) => !topSet.has(c)).sort((a, b) => a - b);
    for (const c of [...tops, ...rest]) {
      if (seen.has(c)) continue;
      const data = await this.readDir(c);
      if (!this.isDirStart(data, c)) continue;
      seen.add(c);
      const prefix = `_lost/folder_${c}/`;
      yield { path: prefix.slice(0, -1), name: `folder_${c}`, isDir: true, size: 0, cluster: c, deleted: false, mtime: null, contiguous: false, orphan: true };
      yield* this.walkDir(data, prefix, false, includeDeleted, seen, true, signal);
    }
  }

  /** -> {runs: [[offset,length]], status}. Needs loadFat() first. */
  fileRuns(ent) {
    const size = ent.size;
    if (size === 0) return { runs: [], status: 'ok' };
    const cs = this.clusterSize;
    const need = Math.ceil(size / cs);
    if (need > this.clusters) return { runs: [], status: 'bad-size' };
    const guess = Array.from({ length: need }, (_, i) => ent.cluster + i);
    let clusters, status = 'ok';
    if (ent.deleted) {
      clusters = guess;
      status = 'deleted';
    } else {
      const { clusters: chain } = this.followChain(ent.cluster, need);
      if (chain.length >= need) clusters = chain.slice(0, need);
      else { clusters = guess; status = 'guessed'; }
    }
    if (!(this.validCluster(clusters[0]) && this.validCluster(clusters[clusters.length - 1]))) {
      return { runs: [], status: 'bad-range' };
    }
    if (ent.deleted && clusters.some((c) => { const v = this.nextEntry(c); return v !== 0 && v !== null; })) {
      status = 'deleted-maybe-overwritten';
    }
    return { runs: this.runs(clusters, size), status };
  }
}

export class ExFatVolume extends VolumeBase {
  constructor(src, start, bpb, note = '') {
    super(src, start, bpb, note);
    this.kind = 'exFAT';
    this.fatStart = start + bpb.fatOff * this.bps;
    this.heapStart = start + bpb.heapOff * this.bps;
    this.rootCluster = bpb.rootCluster;
  }

  clusterOffset(c) { return this.heapStart + (c - 2) * this.clusterSize; }

  async loadFat() {
    if (this.fat) return;
    const copyBytes = this.bpb.fatLen * this.bps;
    const need = Math.min(copyBytes, (this.clusters + 2) * 4);
    const data = await this.bestFatCopy(this.fatStart, copyBytes, need);
    this.fat = new Uint32Array(data.slice(0, data.length - (data.length % 4)).buffer);
  }

  followChain(first, limit) {
    const out = [], seen = new Set();
    let c = first;
    while (out.length < limit) {
      if (!this.validCluster(c) || seen.has(c)) return { clusters: out, ok: false };
      out.push(c);
      seen.add(c);
      if (c >= this.fat.length) return { clusters: out, ok: false };
      const nxt = this.fat[c];
      if (nxt === 0 || nxt === 0xFFFFFFF7) return { clusters: out, ok: false };
      if (nxt >= 0xFFFFFFF8) return { clusters: out, ok: true };
      c = nxt;
    }
    return { clusters: out, ok: true };
  }

  async readDirData(first, size = 0, contiguous = false, deleted = false) {
    const cs = this.clusterSize;
    if (first === 0) first = this.rootCluster;
    if (!this.validCluster(first)) return new Uint8Array(0);
    if (size && (contiguous || deleted)) {
      return this.src.read(this.clusterOffset(first), Math.min(size, MAX_DIR_BYTES));
    }
    const need = size ? Math.ceil(size / cs) : Math.floor(MAX_DIR_BYTES / cs);
    const { clusters, ok } = this.followChain(first, need);
    if (size && clusters.length < need) {                  // broken chain: assume one piece
      return this.src.read(this.clusterOffset(first), Math.min(size, MAX_DIR_BYTES));
    }
    if (!size && !ok) return this.readUntilEndMarker(first);    // root with a broken chain
    const data = await this.readClusters(clusters.length ? clusters : [first]);
    return size ? data.subarray(0, size) : data;
  }

  async readUntilEndMarker(first, maxClusters = 1024) {
    const parts = [];
    let c = first;
    while (parts.length < maxClusters && this.validCluster(c)) {
      const chunk = await this.src.read(this.clusterOffset(c), this.clusterSize);
      parts.push(chunk);
      let ended = false;
      for (let k = 0; k + 32 <= chunk.length; k += 32) if (chunk[k] === 0) { ended = true; break; }
      if (ended) break;
      c++;
    }
    return concat(parts);
  }

  async* walk({ includeDeleted = true, signal } = {}) {
    await this.loadFat();
    const seen = new Set([this.rootCluster]);
    const data = await this.readDirData(0);
    yield* this.walkDir(data, '', false, includeDeleted, seen, signal);
  }

  async* walkDir(data, prefix, inDeleted, includeDeleted, seen, signal) {
    checkAbort(signal);
    for (const raw of parseExfatDir(data, (c) => this.validCluster(c))) {
      const deleted = inDeleted || raw.deleted;
      if (deleted && !includeDeleted) continue;
      const path = prefix + raw.name;
      const ent = entryOf(raw, path, deleted, false);
      if (!raw.isDir) { yield ent; continue; }
      if (raw.cluster === 0 || seen.has(raw.cluster)) continue;
      seen.add(raw.cluster);
      yield ent;
      const sub = await this.readDirData(raw.cluster, raw.size, raw.contiguous, deleted);
      yield* this.walkDir(sub, path + '/', deleted, includeDeleted, seen, signal);
    }
  }

  fileRuns(ent) {
    const size = ent.size;
    if (size === 0) return { runs: [], status: 'ok' };
    const need = Math.ceil(size / this.clusterSize);
    if (need > this.clusters) return { runs: [], status: 'bad-size' };
    const guess = Array.from({ length: need }, (_, i) => ent.cluster + i);
    let clusters, status;
    if (ent.contiguous) { clusters = guess; status = 'ok'; }
    else {
      const { clusters: chain } = this.followChain(ent.cluster, need);
      if (chain.length >= need) { clusters = chain.slice(0, need); status = 'ok'; }
      else { clusters = guess; status = 'guessed'; }
    }
    if (ent.deleted) status = status === 'ok' ? 'deleted' : 'deleted-guessed';
    if (!(this.validCluster(clusters[0]) && this.validCluster(clusters[clusters.length - 1]))) {
      return { runs: [], status: 'bad-range' };
    }
    return { runs: this.runs(clusters, size), status };
  }
}

// -- finding volumes --------------------------------------------------------------------

async function makeVolume(src, start, bpb, note = '') {
  const vol = bpb.type === 'exFAT' ? new ExFatVolume(src, start, bpb, note) : new FatVolume(src, start, bpb, note);
  if (vol.clusterOffset(2) >= src.size) throw new FsError('volume does not fit in the image');
  return vol;
}

async function makeNtfs(src, start, nb, note = '') {
  const vol = new NtfsVolume(src, start, nb, note);
  if (start + nb.mftLcn * vol.clusterSize >= src.size) throw new NtfsError('volume does not fit in the image');
  return vol;
}

async function extVolumeAt(src, start) {
  try {
    const v = await openExt4(src, start);
    if (!v) return null;
    await v.init();
    return v;
  } catch (e) {
    if (e instanceof Ext4Error) return null;
    throw e;
  }
}

async function volumeAt(src, start) {
  const nb = parseNtfsBoot(await src.read(start, 512));
  if (nb) {
    try { return await makeNtfs(src, start, nb); } catch (e) { if (e instanceof NtfsError) return null; throw e; }
  }
  let note = '';
  let bpb = parseBoot(await src.read(start, 512));
  if (!bpb) {
    for (const dist of [6 * 512, 12 * 512]) {
      const b = parseBoot(await src.read(start + dist, 512));
      if (b && b.bk * b.bps === dist) { bpb = b; note = BACKUP_NOTE; break; }
    }
  }
  if (!bpb) return await extVolumeAt(src, start);
  try { return await makeVolume(src, start, bpb, note); } catch (e) { if (e instanceof FsError) return null; throw e; }
}

async function gptStarts(src) {
  const h = await src.read(512, 92);
  if (!eq(h, 0, ascii('EFI PART'))) return [];
  const lba = u64(h, 72), n = u32(h, 80), sz = u32(h, 84);
  if (sz < 128 || n === 0 || n > 4096) return [];
  const data = await src.read(lba * 512, n * sz);
  const out = [];
  for (let i = 0; i < n; i++) {
    const e = data.subarray(i * sz, (i + 1) * sz);
    if (e.length >= 48 && e.subarray(0, 16).some((b) => b !== 0)) out.push(u64(e, 32) * 512);
  }
  return out;
}

async function logicalStarts(src, extStart) {
  const out = [];
  let ebr = extStart;
  for (let i = 0; i < 64; i++) {
    const s = await src.read(ebr, 512);
    if (s.length < 512 || s[510] !== 0x55 || s[511] !== 0xAA) break;
    const e1 = s.subarray(446, 462), e2 = s.subarray(462, 478);
    if (e1[4] && u32(e1, 12)) out.push(ebr + u32(e1, 8) * 512);
    if (e2[4] && u32(e2, 8)) ebr = extStart + u32(e2, 8) * 512;
    else break;
  }
  return out;
}

async function partitionStarts(src) {
  const s0 = await src.read(0, 512);
  if (s0.length < 512 || s0[510] !== 0x55 || s0[511] !== 0xAA) return [];
  let starts = [];
  for (let i = 0; i < 4; i++) {
    const e = s0.subarray(446 + 16 * i, 462 + 16 * i);
    const ptype = e[4], lba = u32(e, 8), count = u32(e, 12);
    if (ptype === 0 || count === 0 || lba === 0) continue;
    if (ptype === 0xEE) starts = starts.concat(await gptStarts(src));
    else if (ptype === 0x05 || ptype === 0x0F || ptype === 0x85) starts = starts.concat(await logicalStarts(src, lba * 512));
    else starts.push(lba * 512);
  }
  return starts;
}

/** Volumes reachable the normal way (a boot sector at 0, or through the partition table). No scanning. */
export async function quickVolumes(src) {
  let starts;
  const first = await src.read(0, 512);
  if (parseBoot(first) || parseNtfsBoot(first)) starts = [0];
  else starts = await partitionStarts(src);
  if (!starts.length) starts = [0];
  const vols = [];
  for (const s of starts) {
    const v = await volumeAt(src, s);
    if (v) vols.push(v);
  }
  return vols;
}

const alignmentPrior = (s) => (s === 0 || s % (1 << 20) === 0 || s % (63 * 512) === 0 ? 1 : 0);

// How believable is it that the volume starts at byte offset s?
async function scoreStart(src, s, bpb) {
  if (s < 0) return -1;
  let score = alignmentPrior(s);
  if (bpb.type === 'exFAT') {
    const f = await src.read(s + bpb.fatOff * bpb.bps, 8);
    if (eq(f, 0, Uint8Array.of(0xF8, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF))) score += 3;
  } else {
    const f = await src.read(s + bpb.res * bpb.bps, 12);
    if (f.length >= 8 && f[0] >= 0xF0 && f[1] === 0xFF && f[2] === 0xFF && f[3] === 0x0F) score += 3;
  }
  return score;
}

async function scanVolumes(src, scanBytes, onProgress, signal) {
  const cands = [], ntfsCands = [], extCands = [];
  const end = Math.min(src.size, scanBytes);
  const CH = 8 * MB;
  for (let pos = 0; pos < end; pos += CH) {
    checkAbort(signal);
    const data = await src.read(pos, Math.min(CH, end - pos));
    for (let i = 0; i + 512 <= data.length; i += 512) {
      if (i + 1082 <= data.length && data[i + 1080] === 0x53 && data[i + 1081] === 0xEF) {     // ext superblock magic 0xEF53
        const sbx = parseExt4Super(data.subarray(i + 1024, i + 2048));
        if (sbx && sbx.groupNr === 0) extCands.push(pos + i);
      }
      if (data[i + 510] === 0x55 && data[i + 511] === 0xAA) {
        const bpb = parseBoot(data.subarray(i, i + 512));
        if (bpb) cands.push([pos + i, bpb]);
        else {
          const nb = parseNtfsBoot(data.subarray(i, i + 512));
          if (nb) ntfsCands.push([pos + i, nb]);
        }
      }
    }
    if (onProgress) onProgress({ phase: 'volumes', done: Math.min(pos + CH, end), total: end });
    await yieldUI();
  }
  cands.sort((a, b) => a[0] - b[0]);
  const byOff = new Map(cands);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const vols = new Map();
  for (const [off, bpb] of cands) {
    const back = bpb.bk * bpb.bps;
    let start = off, note = '';
    if (back) {
      const before = byOff.get(off - back);
      if (before && same(before, bpb)) continue;           // a backup copy; the primary adds the volume
      const after = byOff.get(off + back);
      if (!(after && same(after, bpb))) {                  // no twin: is this the primary or the backup?
        if ((await scoreStart(src, off - back, bpb)) > (await scoreStart(src, off, bpb))) {
          start = off - back;
          note = BACKUP_NOTE;
        }
      }
    }
    if (vols.has(start)) continue;
    try { vols.set(start, await makeVolume(src, start, bpb, note)); } catch (e) { if (!(e instanceof FsError)) throw e; }
  }
  await addNtfsVolumes(src, ntfsCands, vols);
  for (const start of extCands) {
    if (vols.has(start)) continue;
    const v = await extVolumeAt(src, start);
    if (v) vols.set(start, v);
  }
  return [...vols.values()];
}

// An NTFS boot sector is also kept as a backup in the volume's last sector. A sector found
// during the scan is a primary unless the file table is only reachable if it is a backup.
async function addNtfsVolumes(src, cands, vols) {
  const mftOk = async (start, nb) => eq(await src.read(start + nb.mftLcn * nb.bps * nb.spc, 4), 0, FILE_MAGIC);
  const offs = new Set(cands.map((c) => c[0]));
  for (const [off, nb] of cands) {
    const back = nb.total * nb.bps;
    if (offs.has(off - back)) continue;                    // this is the backup of a primary we also found
    let start = off, note = '';
    if (!(await mftOk(off, nb)) && off - back >= 0 && (await mftOk(off - back, nb))) {
      start = off - back;
      note = BACKUP_NOTE;
    }
    if (vols.has(start)) continue;
    try { vols.set(start, await makeNtfs(src, start, nb, note)); } catch (e) { if (!(e instanceof NtfsError)) throw e; }
  }
}

/** Locate FAT/exFAT/NTFS/ext2-3-4 volumes. Tries the partition table / boot sector first; if that
 *  finds nothing (or forceScan), scans the first `scanMb` MB for boot sectors, which
 *  survives a wiped partition table. */
export async function findVolumes(src, { scanMb = 512, forceScan = false, onProgress, signal } = {}) {
  const vols = await quickVolumes(src);
  if (forceScan || !vols.length) {
    const known = new Set(vols.map((v) => v.start));
    for (const v of await scanVolumes(src, scanMb * MB, onProgress, signal)) if (!known.has(v.start)) vols.push(v);
  }
  return vols.sort((a, b) => a.start - b.start);
}

// -- reading file data ------------------------------------------------------------------------

/** Where the file will be saved (relative parts): deleted files go under "_deleted". */
export function outputParts(ent) {
  const parts = ent.path.split('/').map(safeComponent);
  if (ent.deleted) parts.unshift('_deleted');
  return parts;
}

/** Stream a file's bytes. Call `await vol.loadFat()` first. Returns the status via `info.status`. */
export async function* fileChunks(vol, ent, info = {}, chunk = 4 * MB) {
  const { runs, status, inline } = vol.fileRuns(ent);
  info.status = status;
  info.runs = runs;
  if (inline) { if (inline.length) yield inline; return; }      // small NTFS files live inside the file table
  for (const [off, len] of runs) {
    let o = off, left = len;
    while (left > 0) {
      if (off === null) {                                        // a sparse hole reads as zeros
        const z = Math.min(chunk, left);
        yield new Uint8Array(z);
        left -= z;
        continue;
      }
      const d = await vol.src.read(o, Math.min(chunk, left));
      if (!d.length) return;
      yield d;
      o += d.length;
      left -= d.length;
    }
  }
}
