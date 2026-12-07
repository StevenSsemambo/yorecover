// Recovery Advisor: looks at a disk copy before any recovery and says, honestly, what is
// likely to be possible. It samples the disk (or reads all of it when small), recognises
// file systems and encryption, and measures how much is blank, erased or random.
// Wording is deliberately cautious: it describes what the disk looks like, not guarantees.

import { u16, u32, u64, ascii, eq, MB, formatBytes } from './util.js';
import { findVolumes } from './fatfs.js';

const PAGE = 4096;
const SAMPLE = 64 * 1024;
const SAMPLES = 192;

function entropy(page) {
  const h = new Uint32Array(256);
  for (let i = 0; i < page.length; i++) h[page[i]]++;
  let e = 0;
  for (let i = 0; i < 256; i++) {
    if (h[i]) { const p = h[i] / page.length; e -= p * Math.log2(p); }
  }
  return e;
}

function classify(page) {
  let z = true, o = true;
  for (let i = 0; i < page.length && (z || o); i++) {
    if (page[i] !== 0) z = false;
    if (page[i] !== 0xFF) o = false;
  }
  if (z) return 'zero';
  if (o) return 'ones';
  return entropy(page) >= 7.5 ? 'high' : 'low';
}

async function samplePages(src, signal) {
  const c = { zero: 0, ones: 0, high: 0, low: 0, total: 0 };
  const count = (buf) => {
    for (let o = 0; o + PAGE <= buf.length; o += PAGE) { c[classify(buf.subarray(o, o + PAGE))]++; c.total++; }
  };
  const exact = src.size <= SAMPLES * SAMPLE;
  if (exact) {
    for (let pos = 0; pos < src.size; pos += MB) {
      if (signal && signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      count(await src.read(pos, Math.min(MB, src.size - pos)));
    }
  } else {
    const span = src.size - SAMPLE;
    for (let i = 0; i < SAMPLES; i++) {
      if (signal && signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      const pos = Math.floor((span * i) / (SAMPLES - 1) / PAGE) * PAGE;
      count(await src.read(pos, SAMPLE));
    }
  }
  return { ...c, exact };
}

async function partitionStarts(src) {
  const starts = new Set([0]);
  const mbr = await src.read(0, 512);
  if (mbr.length === 512 && mbr[510] === 0x55 && mbr[511] === 0xAA) {
    let gpt = false;
    for (let i = 0; i < 4; i++) {
      const o = 446 + i * 16, type = mbr[o + 4], lba = u32(mbr, o + 8), n = u32(mbr, o + 12);
      if (type === 0xEE) gpt = true;
      else if (type && lba && n && lba * 512 < src.size) starts.add(lba * 512);
    }
    if (gpt) {
      const h = await src.read(512, 512);
      if (eq(h, 0, ascii('EFI PART'))) {
        const at = u64(h, 72) * 512, n = Math.min(u32(h, 80), 128), size = u32(h, 84);
        if (size >= 128 && size <= 512) {
          const t = await src.read(at, n * size);
          for (let i = 0; i < n; i++) {
            const o = i * size;
            if (o + 40 > t.length) break;
            if (t.subarray(o, o + 16).some((x) => x !== 0)) {
              const lba = u64(t, o + 32);
              if (lba && lba * 512 < src.size) starts.add(lba * 512);
            }
          }
        }
      }
    }
  }
  return [...starts].sort((a, b) => a - b);
}

async function signaturesAt(src, start) {
  const h = await src.read(start, 4096);
  const found = [];
  if (h.length >= 11 && eq(h, 3, ascii('-FVE-FS-'))) found.push('bitlocker');
  if (h.length >= 6 && eq(h, 0, Uint8Array.of(0x4C, 0x55, 0x4B, 0x53, 0xBA, 0xBE))) found.push('luks');
  if (h.length >= 1082 && u16(h, 1080) === 0xEF53) found.push('ext');
  if (h.length >= 1026 && (eq(h, 1024, ascii('H+')) || eq(h, 1024, ascii('HX')))) found.push('hfs');
  if (h.length >= 36 && eq(h, 32, ascii('NXSB'))) found.push('apfs');
  return found;
}

const NAMES = { bitlocker: 'BitLocker', luks: 'LUKS (Linux)', ext: 'Linux ext2/3/4', hfs: 'Mac HFS+', apfs: 'Apple APFS' };

/**
 * @param src      a source with .size and async .read(offset, length)
 * @param options  { volumes, map, signal }  volumes: from findVolumes (looked up if omitted);
 *                 map: from parseMapfile (optional)
 * @returns { outlook: 'good'|'partial'|'poor'|'unclear', headline, findings: [{level, text}], stats }
 */
export async function analyzeImage(src, { volumes, map, signal } = {}) {
  volumes ??= await findVolumes(src, { signal });
  const pages = await samplePages(src, signal);
  const starts = await partitionStarts(src);
  const sigs = [];
  for (const s of starts) for (const k of await signaturesAt(src, s)) sigs.push({ kind: k, start: s });

  const findings = [];
  const add = (level, text) => findings.push({ level, text });
  const pct = (n) => Math.round((100 * n) / Math.max(1, pages.total));
  const blank = pages.total ? pages.zero / pages.total : 0;
  const erased = pages.total ? pages.ones / pages.total : 0;
  const data = pages.total ? (pages.high + pages.low) / pages.total : 0;
  const encrypted = sigs.filter((s) => s.kind === 'bitlocker' || s.kind === 'luks');
  const readable = new Set(volumes.map((v) => v.start));
  const foreign = sigs.filter((s) => ['ext', 'hfs', 'apfs'].includes(s.kind) && !(s.kind === 'ext' && readable.has(s.start)));
  const unreadable = map ? map.unreadable : 0;
  const unreadablePart = map ? unreadable / src.size : 0;

  for (const v of volumes) {
    let t = `${v.kind} volume found. File names, folders and dates can be read, and deleted files can come back if their space has not been reused.`;
    if (/^ext[234]$/.test(v.kind)) {
      t = `${v.kind} (Linux) volume found. File names, folders and dates can be read. `;
      t += v.kind === 'ext2'
        ? 'This file system has no journal, so deleted files usually cannot get their names back; the content search can still find them.'
        : 'Linux wipes a deleted file\u2019s record, so deleted files come back only from the journal, which keeps recent history. Older deletions, or space that has been reused, may need the content search.';
    }
    if (v.kind === 'NTFS') t += ' Files emptied from the Recycle Bin can usually get their original names back.';
    add('good', t);
  }
  for (const s of foreign) {
    add('warn', `A ${NAMES[s.kind]} volume was found. YoRecover cannot read its file list yet, but the content search can still find photos, documents, videos and databases (without their original names).`);
  }
  for (const s of encrypted) {
    add('bad', `A ${NAMES[s.kind]} encrypted volume was found. Its contents are scrambled, so nothing can be recovered from it unless it is unlocked first (with its password or recovery key) and a copy of the unlocked volume is made.`);
  }
  if (!volumes.length && !foreign.length && !encrypted.length) {
    add('info', 'No file system was recognised. The start of the disk may be damaged or erased. The content search can still find many kinds of files.');
  }
  if (blank >= 0.9) {
    add(volumes.length ? 'info' : 'warn', `About ${pct(pages.zero)}% of this disk reads as blank (all zeros). On a flash disk that usually means it was wiped or barely used. On an SSD or phone it is what a factory reset or TRIM leaves behind. Blank space cannot hold old files, so if you expected files here they may be gone.`);
  }
  if (erased >= 0.5) {
    add('warn', `About ${pct(pages.ones)}% of this disk reads as all ones (0xFF), which is how erased flash memory looks. Erased data cannot be brought back.`);
  }
  const structured = volumes.length || foreign.length || encrypted.length;
  const randomLooking = !structured && pages.high + pages.low > 0 && pages.high / (pages.high + pages.low) >= 0.97;
  if (randomLooking) {
    add('warn', 'Almost all the data on this disk looks random. That is normal for photos, videos and compressed files, but it is also what an encrypted disk looks like. If this was a phone, or a disk with encryption turned on, file recovery will probably fail.');
  }
  if (map) {
    if (unreadable === 0) {
      add('good', 'The copy has no unreadable areas: every sector of the drive was read.');
    } else {
      add(unreadablePart > 0.05 ? 'bad' : 'warn', `${formatBytes(unreadable)} (${(unreadablePart * 100).toFixed(unreadablePart < 0.01 ? 2 : 1)}%) of the drive could not be read when it was copied. Files stored there are damaged, and YoRecover marks the ones that touch those sectors.`);
      if (map.bad.some((b) => b.pos < MB)) {
        add('warn', 'The very start of the drive, where the partition table and file system headers live, has unreadable sectors. The folder structure may be incomplete. The content search can still find files.');
      }
    }
  }
  if (!pages.exact) add('info', `Based on ${SAMPLES} samples spread across the disk, so percentages are estimates.`);

  let outlook;
  if (encrypted.length || (blank + erased >= 0.98 && !volumes.length) || unreadablePart > 0.5) outlook = 'poor';
  else if (volumes.length && unreadablePart < 0.05) outlook = 'good';
  else if (volumes.length || foreign.length || data > 0.02) outlook = 'partial';
  else outlook = 'poor';
  if (randomLooking && outlook === 'partial') outlook = 'unclear';
  const headline = {
    good: 'Good chance. The file system looks readable.',
    partial: 'Partly recoverable. Some files should be found, perhaps without their names.',
    poor: 'Poor chance. This disk shows signs that most data is gone or locked.',
    unclear: 'Unclear. The data looks random, which may mean encryption.',
  }[outlook];
  return { outlook, headline, findings, stats: { ...pages, blank, erased, data, unreadable } };
}
