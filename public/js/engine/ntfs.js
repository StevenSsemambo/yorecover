// NTFS reader: finds files (live and deleted) from the Master File Table, rebuilds their
// folders, tells apart deleted files whose space is still free from those that were
// overwritten, and understands the Windows Recycle Bin, including bins that were emptied.
// Read-only. Pure functions plus one class; runs in browsers, workers and Node.

import { u16, u32, u64, eq, ascii, MB, yieldUI, checkAbort } from './util.js';

export class NtfsError extends Error {
  constructor(message) { super(message); this.name = 'NtfsError'; }
}

const FILE_SIG = ascii('FILE');
const ROOT = 5;
const T_SI = 0x10, T_LIST = 0x20, T_NAME = 0x30, T_DATA = 0x80;

const refNum = (b, o) => u32(b, o) + (u32(b, o + 4) & 0xFFFF) * 4294967296;
const refSeq = (b, o) => u32(b, o + 4) >>> 16;
const utf16 = (b) => new TextDecoder('utf-16le').decode(b);

function ftDate(b, o) {
  const ft = u32(b, o + 4) * 4294967296 + u32(b, o);
  if (!ft) return null;
  const ms = ft / 10000 - 11644473600000;
  return ms > 0 && ms < 4e12 ? new Date(ms) : null;
}

/** Describe the volume if `bs` is an NTFS boot sector, else null. */
export function parseNtfsBoot(bs) {
  if (bs.length < 512 || bs[510] !== 0x55 || bs[511] !== 0xAA) return null;
  if (!eq(bs, 3, ascii('NTFS    '))) return null;
  const bps = u16(bs, 11), spc = bs[13];
  if (![512, 1024, 2048, 4096].includes(bps)) return null;
  if (spc === 0 || spc > 128 || (spc & (spc - 1))) return null;
  const total = u64(bs, 40), mftLcn = u64(bs, 48), mirrLcn = u64(bs, 56);
  if (!total || !mftLcn) return null;
  const cs = bps * spc;
  const cpr = bs[64] > 127 ? bs[64] - 256 : bs[64];
  const recSize = cpr > 0 ? cpr * cs : 2 ** -cpr;
  if (![512, 1024, 2048, 4096].includes(recSize)) return null;
  if (mftLcn * spc >= total) return null;
  return { type: 'NTFS', bps, spc, total, mftLcn, mirrLcn, recSize, clusters: Math.floor(total / spc) };
}

// -- one MFT record ------------------------------------------------------------------------

/** Undo the "update sequence" protection: the last 2 bytes of every 512-byte stride. */
function applyFixups(rec) {
  const usaOff = u16(rec, 4), usaCnt = u16(rec, 6);
  if (usaCnt < 2 || usaOff < 42 || usaOff + usaCnt * 2 > rec.length) return false;
  for (let i = 1; i < usaCnt; i++) {
    const p = i * 512 - 2;
    if (p + 2 > rec.length) break;
    if (rec[p] !== rec[usaOff] || rec[p + 1] !== rec[usaOff + 1]) return false;   // torn write
    rec[p] = rec[usaOff + 2 * i];
    rec[p + 1] = rec[usaOff + 2 * i + 1];
  }
  return true;
}

function decodeRuns(b, pos, end) {
  const runs = [];
  let lcn = 0;
  while (pos < end && b[pos] !== 0) {
    const h = b[pos++], ln = h & 15, on = h >> 4;
    if (ln === 0 || ln > 8 || on > 8 || pos + ln + on > end) return null;
    let len = 0;
    for (let i = ln - 1; i >= 0; i--) len = len * 256 + b[pos + i];
    pos += ln;
    if (on === 0) {
      runs.push({ lcn: null, len });                       // sparse: reads as zeros
    } else {
      let off = 0;
      for (let i = on - 1; i >= 0; i--) off = off * 256 + b[pos + i];
      if (b[pos + on - 1] & 0x80) off -= 2 ** (8 * on);    // signed, relative to the previous run
      pos += on;
      lcn += off;
      if (lcn < 0) return null;
      runs.push({ lcn, len });
    }
  }
  return runs;
}

/** Parse one record. Returns null if it is not a valid record. */
function parseRecord(raw, num, recSize) {
  if (raw.length < recSize) return null;
  const rec = raw.slice(0, recSize);
  if (!eq(rec, 0, FILE_SIG) || !applyFixups(rec)) return null;
  const flags = u16(rec, 22);
  const info = {
    num, seq: u16(rec, 16), inUse: !!(flags & 1), isDir: !!(flags & 2), base: refNum(rec, 32),
    names: [], mtime: null, dataParts: [], attrList: null,
  };
  const end = Math.min(recSize, u32(rec, 24) || recSize);
  let off = u16(rec, 20);
  while (off + 16 <= end) {
    const type = u32(rec, off);
    if (type === 0xFFFFFFFF) break;
    const len = u32(rec, off + 4);
    if (len < 16 || (len & 7) || off + len > recSize) break;
    const nonres = rec[off + 8], nameLen = rec[off + 9], aflags = u16(rec, off + 12);
    let content = null;
    if (!nonres) {
      const cl = u32(rec, off + 16), co = u16(rec, off + 20);
      if (co + cl <= len) content = rec.subarray(off + co, off + co + cl);
    }
    if (type === T_SI && content && content.length >= 16) {
      info.mtime = ftDate(content, 8);
    } else if (type === T_NAME && content && content.length >= 66) {
      const nl = content[64];
      if (66 + nl * 2 <= content.length) {
        info.names.push({
          parent: refNum(content, 0), parentSeq: refSeq(content, 0), ns: content[65],
          name: utf16(content.subarray(66, 66 + nl * 2)), mtime: ftDate(content, 16),
        });
      }
    } else if (type === T_DATA && nameLen === 0) {
      if (!nonres) {
        if (content) info.dataParts.push({ resident: true, startVcn: 0, bytes: content.slice() });
      } else {
        info.dataParts.push({
          resident: false, startVcn: u64(rec, off + 16), size: u64(rec, off + 48), flags: aflags,
          runs: decodeRuns(rec, off + u16(rec, off + 32), off + len),
        });
      }
    } else if (type === T_LIST) {
      info.attrList = content
        ? { resident: true, bytes: content.slice() }
        : { resident: false, size: u64(rec, off + 48), runs: decodeRuns(rec, off + u16(rec, off + 32), off + len) };
    }
    off += len;
  }
  return info;
}

function bestName(names) {
  let best = null, rank = 0;
  for (const n of names) {
    if (!n.name) continue;
    const r = n.ns === 1 || n.ns === 3 ? 3 : n.ns === 0 ? 2 : 1;   // Windows names beat 8.3 names
    if (r > rank) { best = n; rank = r; }
  }
  return best;
}

function parseAttrList(b) {
  const out = [];
  for (let o = 0; o + 26 <= b.length;) {
    const len = u16(b, o + 4);
    if (len < 26) break;
    out.push({ type: u32(b, o), nameLen: b[o + 6], startVcn: u64(b, o + 8), ref: refNum(b, o + 16) });
    o += len;
  }
  return out;
}

// -- the Recycle Bin ----------------------------------------------------------------------------

/** Parse a "$I" file: the original path, size and deletion time of a Recycle Bin item. */
export function parseRecycleI(b) {
  if (b.length < 28 || u32(b, 4) !== 0) return null;
  const ver = u32(b, 0);
  let path;
  if (ver === 2) {
    const n = u32(b, 24);
    if (n < 1 || n > 32767 || 28 + n * 2 > b.length) return null;
    path = utf16(b.subarray(28, 28 + n * 2));
  } else if (ver === 1) {
    path = utf16(b.subarray(24, Math.min(b.length, 24 + 520)));
  } else {
    return null;
  }
  path = path.split('\0')[0];
  if (path.length < 3 || !(/^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\'))) return null;
  return { orig: path, size: u64(b, 8), deleted: ftDate(b, 16) };
}

/** C:\Users\Me\a.docx -> { full: 'Users/Me/a.docx', name: 'a.docx' } */
export function normalizeOrig(orig) {
  const parts = orig.replace(/^[A-Za-z]:/, '').split(/[\\/]+/).filter((p) => p && p !== '.' && p !== '..');
  return parts.length ? { full: parts.join('/'), name: parts[parts.length - 1] } : null;
}

// -- the volume ---------------------------------------------------------------------------------------

export class NtfsVolume {
  constructor(src, start, bpb, note = '') {
    this.src = src;
    this.start = start;
    this.bpb = bpb;
    this.note = note;
    this.kind = 'NTFS';
    this.bps = bpb.bps;
    this.spc = bpb.spc;
    this.clusterSize = bpb.bps * bpb.spc;
    this.clusters = bpb.clusters;
    this.recSize = bpb.recSize;
    this.mftMap = null;
    this.bitmap = null;
  }

  summary() {
    const mb = (this.bpb.total * this.bps) / MB;
    return `NTFS volume at byte offset ${this.start.toLocaleString('en-US')} (${mb.toFixed(0)} MB)` + (this.note ? ' - ' + this.note : '');
  }

  /** Same call the FAT volumes have; NTFS needs nothing loaded up front. */
  async loadFat() { await this.init(); }

  // runs [{lcn,len}] -> byte ranges [[absoluteOffset|null, length]], trimmed to `size`
  toRanges(runs, size) {
    const cs = this.clusterSize;
    const ranges = [];
    let left = size, badRange = false;
    for (const r of runs) {
      if (left <= 0) break;
      const len = Math.min(r.len * cs, left);
      if (r.lcn === null) {
        ranges.push([null, len]);
      } else {
        if (r.lcn + r.len > this.clusters) badRange = true;
        const abs = this.start + r.lcn * cs;
        const last = ranges[ranges.length - 1];
        if (last && last[0] !== null && last[0] + last[1] === abs) last[1] += len; else ranges.push([abs, len]);
      }
      left -= len;
    }
    return { ranges, short: left > 0, badRange };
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

  async init() {
    if (this.mftMap) return;
    const cs = this.clusterSize;
    let info = null, mirrored = false;
    for (const lcn of [this.bpb.mftLcn, this.bpb.mirrLcn]) {
      if (!lcn) continue;
      const raw = await this.src.read(this.start + lcn * cs, this.recSize);
      const r = parseRecord(raw, 0, this.recSize);
      if (r && r.dataParts.length && !r.dataParts[0].resident && r.dataParts[0].runs) { info = r; break; }
      mirrored = true;
    }
    if (!info) throw new NtfsError('The NTFS file table (MFT) cannot be read');
    if (mirrored) this.note = (this.note ? this.note + '; ' : '') + 'the main file table was damaged - used its backup copy';
    const build = (parts) => {
      const map = [];
      let pos = 0;
      for (const p of parts) {
        for (const r of p.runs || []) {
          const bytes = r.len * cs;
          if (r.lcn !== null) map.push({ from: pos, to: pos + bytes, abs: this.start + r.lcn * cs });
          pos += bytes;
        }
      }
      return { map, size: pos };
    };
    let { map, size } = build(info.dataParts);
    this.mftMap = map;
    this.mftSize = Math.min(info.dataParts[0].size, size);
    if (info.attrList) {                                   // a very fragmented MFT: more extents elsewhere in it
      const d = await this.resolveData(info);
      if (d.runs) {
        ({ map, size } = build([{ runs: d.runs }]));
        this.mftMap = map;
        this.mftSize = Math.min(d.size, size);
      }
    }
  }

  async readMft(off, len) {
    const out = new Uint8Array(len);
    for (const seg of this.mftMap) {
      if (seg.to <= off) continue;
      if (seg.from >= off + len) break;
      const a = Math.max(off, seg.from), b = Math.min(off + len, seg.to);
      out.set(await this.src.read(seg.abs + (a - seg.from), b - a), a - off);
    }
    return out;
  }

  async readRecord(num) {
    const off = num * this.recSize;
    if (off + this.recSize > this.mftSize) return null;
    return parseRecord(await this.readMft(off, this.recSize), num, this.recSize);
  }

  async* records(onProgress, signal, pass = 1) {
    const per = Math.max(1, Math.floor((4 * MB) / this.recSize));
    const total = Math.floor(this.mftSize / this.recSize);
    for (let n = 0; n < total; n += per) {
      checkAbort(signal);
      const count = Math.min(per, total - n);
      const data = await this.readMft(n * this.recSize, count * this.recSize);
      for (let i = 0; i < count; i++) {
        const r = parseRecord(data.subarray(i * this.recSize, (i + 1) * this.recSize), n + i, this.recSize);
        if (r) yield r;
      }
      if (onProgress) onProgress({ phase: 'ntfs', pass, done: n + count, total });
      await yieldUI();
    }
  }

  /** The unnamed data stream of a record, gathering extents held in other records. */
  async resolveData(info) {
    let parts = info.dataParts;
    if (info.attrList) {
      const l = info.attrList;
      let list = l.bytes;
      if (!l.resident && l.runs) {
        const { ranges } = this.toRanges(l.runs, Math.min(l.size, 1 * MB));
        list = await this.readRanges(ranges, Math.min(l.size, 1 * MB));
      }
      for (const e of list ? parseAttrList(list) : []) {
        if (e.type !== T_DATA || e.nameLen !== 0 || e.ref === info.num) continue;
        const ext = await this.readRecord(e.ref);
        if (ext && ext.base === info.num) parts = parts.concat(ext.dataParts);
      }
    }
    if (!parts.length) return { empty: true, size: 0, ranges: [] };
    parts = [...new Map(parts.map((p) => [p.startVcn, p])).values()].sort((a, b) => a.startVcn - b.startVcn);
    const first = parts[0];
    if (first.resident) return { resident: true, bytes: first.bytes, size: first.bytes.length };
    const runs = [];
    let vcn = 0, incomplete = first.startVcn !== 0;
    for (const p of parts) {
      if (p.resident || !p.runs) { incomplete = true; break; }
      if (p.startVcn !== vcn) { incomplete = true; break; }
      for (const r of p.runs) { runs.push(r); vcn += r.len; }
    }
    return { runs, size: first.size, flags: first.flags, incomplete };
  }

  async loadBitmap() {
    if (this.bitmap !== null) return;
    this.bitmap = false;
    try {
      const rec = await this.readRecord(6);
      const d = rec && await this.resolveData(rec);
      if (!d || !d.runs) return;
      const want = Math.min(d.size, Math.ceil(this.clusters / 8) + 8, 256 * MB);
      this.bitmap = await this.readRanges(this.toRanges(d.runs, want).ranges, want);
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
    }
  }

  clusterUsed(lcn) {
    const b = this.bitmap;
    return b && (lcn >> 3) < b.length ? (b[lcn >> 3] >> (lcn & 7)) & 1 : 0;
  }

  async* walk({ includeDeleted = true, onProgress, signal } = {}) {
    await this.init();
    if (includeDeleted) await this.loadBitmap();

    // Pass 1: every folder, and the Recycle Bin's "$I" index files.
    const dirs = new Map(), iFiles = new Map();
    let recycleRoot = -1;
    for await (const r of this.records(onProgress, signal, 1)) {
      if (r.base !== 0 || (r.num < 16 && !r.isDir)) continue;   // system files; folders (like $Extend) are kept for paths
      const n = bestName(r.names);
      if (!n) continue;
      if (r.isDir) {
        dirs.set(r.num, { name: n.name, parent: n.parent, parentSeq: n.parentSeq, seq: r.seq, inUse: r.inUse });
        if (n.parent === ROOT && n.name.toLowerCase() === '$recycle.bin') recycleRoot = r.num;
      } else if (n.name.startsWith('$I')) {
        iFiles.set(`${n.parent}|${n.name.slice(2)}`, r);
      }
    }
    const isBinFolder = (num) => recycleRoot >= 0 && dirs.has(num) && dirs.get(num).parent === recycleRoot;

    const iInfo = new Map();
    for (const [key, r] of iFiles) {
      if (!isBinFolder(Number(key.split('|')[0]))) continue;
      try {
        const d = await this.resolveData(r);
        const bytes = d.resident ? d.bytes : d.runs ? await this.readRanges(this.toRanges(d.runs, Math.min(d.size, 1024)).ranges, Math.min(d.size, 1024)) : null;
        const info = bytes && parseRecycleI(bytes);
        if (info && normalizeOrig(info.orig)) iInfo.set(key, info);
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
      }
    }

    const memo = new Map();
    const dirPath = (num, seq, depth = 0) => {
      if (num === ROOT) return { path: '', orphan: false };
      const d = dirs.get(num);
      if (!d || depth > 60 || !(d.seq === seq || (!d.inUse && d.seq === seq + 1))) return { path: '_lost', orphan: true };
      if (memo.has(num)) return memo.get(num);
      let out;
      const key = `${d.parent}|${d.name.slice(2)}`;
      if (isBinFolder(d.parent) && d.name.startsWith('$R') && iInfo.has(key)) {
        out = { path: 'Recycle Bin/' + normalizeOrig(iInfo.get(key).orig).full, orphan: false };
      } else {
        const up = dirPath(d.parent, d.parentSeq, depth + 1);
        out = { path: up.path ? up.path + '/' + d.name : d.name, orphan: up.orphan };
      }
      memo.set(num, out);
      return out;
    };

    // Pass 2: the files.
    for await (const r of this.records(onProgress, signal, 2)) {
      if (r.base !== 0 || r.num < 16 || r.isDir) continue;
      if (!r.inUse && !includeDeleted) continue;
      const n = bestName(r.names);
      if (!n) continue;
      let name = n.name, path = null, orphan = false, recycle = null;
      if (isBinFolder(n.parent) && /^\$[IR]/.test(name)) {
        if (name.startsWith('$I')) continue;               // folded into its "$R" file below
        const inf = iInfo.get(`${n.parent}|${name.slice(2)}`);
        if (inf) {
          const p = normalizeOrig(inf.orig);
          name = p.name;
          path = 'Recycle Bin/' + p.full;
          recycle = { orig: inf.orig, deletedAt: inf.deleted, origSize: inf.size };
        }
      }
      if (!path) {
        const up = dirPath(n.parent, n.parentSeq);
        path = up.path ? up.path + '/' + name : name;
        orphan = up.orphan;
      }
      if (path.startsWith('$Extend/')) continue;

      const d = await this.resolveData(r);
      const size = d.size;
      if (!r.inUse && size === 0) continue;
      let ranges = [], inline = null, status = 'ok';
      if (d.resident) {
        inline = d.bytes;
        if (!r.inUse) status = 'deleted';
      } else if (!d.empty) {
        if (d.flags & 0x4001) status = 'unsupported';              // compressed or encrypted
        const t = this.toRanges(d.runs || [], size);
        ranges = t.ranges;
        if (status !== 'unsupported') {
          if (t.badRange) status = 'bad-range';
          else if (t.short || size > this.clusters * this.clusterSize) status = 'bad-size';
          else if (d.incomplete) status = r.inUse ? 'partial' : 'deleted-maybe-overwritten';
          else if (!r.inUse) {
            status = 'deleted';
            for (const run of d.runs) {
              if (run.lcn === null) continue;
              for (let c = 0; c < run.len && status === 'deleted'; c++) if (this.clusterUsed(run.lcn + c)) status = 'deleted-maybe-overwritten';
              if (status !== 'deleted') break;
            }
          }
        }
      } else if (!r.inUse) {
        status = 'deleted';
      }
      yield {
        path, name, isDir: false, size, cluster: r.num, deleted: !r.inUse, mtime: r.mtime || n.mtime,
        contiguous: ranges.length <= 1, orphan, recycle, ntfs: { status, ranges, inline },
      };
    }
  }

  /** -> { runs: [[offset|null, length]], status, inline? } (offset null = zeros) */
  fileRuns(ent) {
    const x = ent.ntfs;
    return { runs: x.ranges, status: x.status, inline: x.inline };
  }
}
