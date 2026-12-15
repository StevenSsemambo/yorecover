// Repair that keeps the files: a damaged boot sector (restored from the copy every FAT32, exFAT and NTFS volume keeps)
// and a lost or wrong partition table (rebuilt from the volumes the scan finds). This module only READS: it looks at
// a drive and returns a plan, a list of exact sector writes with the reason for each. Applying the plan is a separate
// step (desktop/fixwrite.cjs), which saves the old bytes to an undo file first and checks every write afterwards.
//
// Deliberately conservative: it never touches sector 0 when that sector is itself a file-system boot sector (a drive
// formatted without a partition table), never touches a GPT disk, never writes more than the few sectors it names,
// and does nothing when the drive already opens normally.

import { u32 } from './util.js';
import { parseBoot, findVolumes, quickVolumes } from './fatfs.js';
import { parseNtfsBoot } from './ntfs.js';

const BACKUP_NOTE = 'boot sector was damaged - used the backup copy';
const EXT_TYPES = new Set([0x05, 0x0F, 0x85]);

/** exFAT boot-region checksum: over sectors 0-10, skipping the volume flags and percent-in-use fields. */
export function exfatChecksum(region, bps) {
  let sum = 0;
  const n = bps * 11;
  for (let i = 0; i < n; i++) {
    if (i === 106 || i === 107 || i === 112) continue;
    sum = ((((sum & 1) ? 0x80000000 : 0) | (sum >>> 1)) + region[i]) >>> 0;
  }
  return sum >>> 0;
}

/** True if the 12-sector exFAT boot region in `region` is internally consistent (its checksum sector matches). */
export function exfatRegionValid(region, bps) {
  if (region.length < bps * 12) return false;
  const want = exfatChecksum(region, bps);
  for (let i = 0; i < bps; i += 4) if (u32(region, bps * 11 + i) !== want) return false;
  return true;
}

function parseEntries(s0) {
  const out = [];
  for (let i = 0; i < 4; i++) {
    const e = s0.subarray(446 + 16 * i, 462 + 16 * i);
    out.push({ slot: i, boot: e[0], type: e[4], lba: u32(e, 8), count: u32(e, 12) });
  }
  return out;
}

const copy = (b) => Uint8Array.from(b);

/** Partition type byte for a volume kind, or 0 if we do not write partition entries for it. */
function typeByte(kind) {
  return { FAT12: 0x01, FAT16: 0x06, FAT32: 0x0C, exFAT: 0x07, NTFS: 0x07 }[kind] || 0;
}

/** Size of the volume in bytes, counting the NTFS backup sector that sits just past its last counted sector. */
function volumeBytes(v) {
  if (v.kind === 'NTFS') return (v.bpb.total + 1) * v.bps;
  return v.bpb.total * v.bps;
}

/**
 * Looks at the drive and returns
 * { layout, sector, volumes: [{ start, kind, bytes, reachable, note }], issues: [{ id, title, detail, writes }], healthy, notes }.
 * Each write is { offset, data: Uint8Array, why }.
 */
export async function diagnoseBoot(src, { sector = 512, scanMb = 512, onProgress, signal } = {}) {
  const s0 = await src.read(0, 512);
  const notes = [];
  const fsAtZero = !!(parseBoot(s0) || parseNtfsBoot(s0));
  const sig = s0.length >= 512 && s0[510] === 0x55 && s0[511] === 0xAA;
  const entries = sig && !fsAtZero ? parseEntries(s0) : [];
  const live = entries.filter((e) => e.type !== 0 && e.count !== 0);
  const protective = live.some((e) => e.type === 0xEE);
  const hasExtended = live.some((e) => EXT_TYPES.has(e.type));
  const layout = fsAtZero ? 'superfloppy' : protective ? 'gpt' : live.length ? 'mbr' : 'none';

  const vols = await findVolumes(src, { forceScan: true, scanMb, onProgress, signal });
  // "Reachable" means the normal way in works: a boot sector at 0, or an entry in the partition table.
  const reachableStarts = new Set((await quickVolumes(src)).map((v) => v.start));
  const volumes = vols.map((v) => ({
    start: v.start, kind: v.kind, bytes: v.bpb && v.bpb.total ? volumeBytes(v) : 0, note: v.note || '',
    reachable: reachableStarts.has(v.start),
  }));

  const issues = [];

  // 1. A boot sector that is damaged while its backup copy is fine.
  for (const v of vols) {
    if (v.note !== BACKUP_NOTE) continue;
    const bps = v.bps;
    if (v.kind === 'FAT32') {
      const bk = v.bpb.bk * bps;
      const backup = await src.read(v.start + bk, bps);
      if (!parseBoot(backup)) continue;
      const writes = [{ offset: v.start, data: copy(backup), why: 'Restore the FAT32 boot sector from its backup copy' }];
      const info = await src.read(v.start + bk + bps, bps);
      if (u32(info, 0) === 0x41615252 && u32(info, 484) === 0x61417272) {
        writes.push({ offset: v.start + bps, data: copy(info), why: 'Restore the FAT32 information sector from its backup copy' });
      }
      issues.push({ id: 'boot-sector', title: 'The boot sector is damaged', detail: `A FAT32 volume at ${v.start.toLocaleString('en-US')} has a damaged first sector, but its backup copy is intact. Restoring it makes the drive readable again, with all its files.`, writes });
    } else if (v.kind === 'exFAT') {
      const region = await src.read(v.start + 12 * bps, 12 * bps);
      if (!exfatRegionValid(region, bps) || !parseBoot(region.subarray(0, 512))) continue;
      issues.push({ id: 'boot-sector', title: 'The boot sector is damaged', detail: `An exFAT volume at ${v.start.toLocaleString('en-US')} has a damaged boot area, but its backup copy passes its checksum. Restoring it makes the drive readable again, with all its files.`,
        writes: [{ offset: v.start, data: copy(region), why: 'Restore the exFAT boot area (12 sectors) from its backup copy' }] });
    } else if (v.kind === 'NTFS') {
      const backup = await src.read(v.start + v.bpb.total * bps, 512);
      if (!parseNtfsBoot(backup)) continue;
      issues.push({ id: 'boot-sector', title: 'The boot sector is damaged', detail: `An NTFS volume at ${v.start.toLocaleString('en-US')} has a damaged first sector, but the backup copy at its end is intact. Restoring it makes the drive readable again, with all its files.`,
        writes: [{ offset: v.start, data: copy(backup), why: 'Restore the NTFS boot sector from the backup copy at the end of the volume' }] });
    }
  }

  // 2. Volumes the partition table does not lead to.
  const lost = volumes.filter((v) => !v.reachable && v.start > 0 && typeByte(v.kind));
  if (lost.length) {
    if (layout === 'gpt') {
      notes.push('This drive uses a GPT partition table. Repairing GPT is not supported yet.');
    } else if (fsAtZero) {
      // never overwrite a boot sector at sector 0
    } else if (hasExtended) {
      notes.push('This drive has an extended partition, so its table cannot be rebuilt safely here.');
    } else if (lost.some((v) => v.start % sector !== 0)) {
      notes.push('A volume was found at an offset that is not on a sector boundary, so no partition entry was written.');
    } else {
      const sizeOf = (v) => Math.min(v.bytes, src.size - v.start);
      const ranges = lost.map((v) => [v.start, v.start + sizeOf(v)]);
      const overlaps = (e) => ranges.some(([a, b]) => e.lba * sector < b && (e.lba + e.count) * sector > a);
      const keep = live.filter((e) => !overlaps(e));
      if (keep.length + lost.length > 4) {
        notes.push('There are more volumes than the four slots in a partition table, so it cannot be rebuilt here.');
      } else {
        const out = copy(sig ? s0 : new Uint8Array(512));
        out.fill(0, 446, 510);
        const slots = [];
        for (const e of keep) slots.push({ boot: e.boot, type: e.type, lba: e.lba, count: e.count });
        for (const v of lost) slots.push({ boot: 0, type: typeByte(v.kind), lba: v.start / sector, count: Math.floor(sizeOf(v) / sector) });
        slots.sort((a, b) => a.lba - b.lba);
        slots.forEach((e, i) => {
          const o = 446 + 16 * i;
          out[o] = e.boot; out[o + 1] = 0xFE; out[o + 2] = 0xFF; out[o + 3] = 0xFF;
          out[o + 4] = e.type; out[o + 5] = 0xFE; out[o + 6] = 0xFF; out[o + 7] = 0xFF;
          new DataView(out.buffer, out.byteOffset).setUint32(o + 8, e.lba, true);
          new DataView(out.buffer, out.byteOffset).setUint32(o + 12, e.count, true);
        });
        out[510] = 0x55; out[511] = 0xAA;
        const names = lost.map((v) => `${v.kind} at ${v.start.toLocaleString('en-US')}`).join(', ');
        issues.push({
          id: 'partition-table', title: 'The partition table is missing or wrong',
          detail: `The drive's list of partitions does not lead to ${names}. Writing the entry back makes the volume appear again, with all its files. Only the first sector (512 bytes) is changed.`,
          writes: [{ offset: 0, data: out, why: 'Write the partition table entries for the volumes that were found' }],
        });
      }
    }
  }

  if (!volumes.length) notes.push('No volume was found on this drive, so there is no structure to restore. Recover files by content, or erase and set the drive up fresh.');
  if (volumes.some((v) => v.kind.startsWith('ext')) && lost.some((v) => !typeByte(v.kind))) notes.push('A Linux (ext) volume was found, but partition entries for it are not written yet.');
  return { layout, sector, volumes, issues, notes, healthy: volumes.length > 0 && !issues.length && !notes.length && volumes.every((v) => v.reachable && !v.note) };
}

/** Plain-language summary lines for the screen. */
export function describeBootDiagnosis(d) {
  const lines = [];
  for (const i of d.issues) lines.push(`${i.title}. ${i.detail}`);
  for (const n of d.notes) lines.push(n);
  if (d.healthy) lines.push('The boot sectors and partition table look fine, so this is not the problem.');
  return lines;
}

export { BACKUP_NOTE, typeByte };
