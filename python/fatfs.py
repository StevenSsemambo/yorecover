#!/usr/bin/env python3
"""
fatfs.py - read FAT12 / FAT16 / FAT32 / exFAT file systems from damaged disks.

This is Phase 2 of FreeRecover. Where Phase 1 (carving) recovers file CONTENTS
but loses names, this module reads the file system's own directory structures
and brings back:

  * original file names (including long names, Luganda/Unicode names ...)
  * original folder structure and modification dates
  * deleted files (their directory entries stay on disk until overwritten)

It also copes with common kinds of damage:

  * partition table gone      -> the volume is located by scanning for boot sectors
  * boot sector destroyed     -> the backup boot sector is used
  * FAT table wiped/damaged   -> files are assumed to be stored in one piece
  * root folder wiped (quick-format or corruption) -> sub-folders are found by
    scanning for their "." / ".." entries and shown under _lost/

Everything here is read-only. The reader object only needs seek() and read().
"""

import array
import os
import re
import struct
import sys
from collections import namedtuple
from datetime import datetime

KB = 1024
MB = 1024 * KB
COPY_CHUNK = 4 * MB
MAX_DIR_BYTES = 64 * MB


class FsError(Exception):
    pass


def u16(b, o):
    return struct.unpack_from("<H", b, o)[0]


def u32(b, o):
    return struct.unpack_from("<I", b, o)[0]


def u64(b, o):
    return struct.unpack_from("<Q", b, o)[0]


def read_at(r, offset, n):
    r.seek(offset)
    return r.read(n)


def dos_datetime(date, time):
    """FAT/exFAT packed date + time -> datetime, or None if it is nonsense."""
    try:
        return datetime(1980 + (date >> 9), (date >> 5) & 15, date & 31,
                        time >> 11, (time >> 5) & 63, (time & 31) * 2)
    except ValueError:
        return None


class Entry:
    """One file or folder found in a volume."""
    __slots__ = ("path", "name", "is_dir", "size", "cluster", "deleted",
                 "mtime", "contiguous", "orphan")

    def __init__(self, path, name, is_dir, size, cluster, deleted, mtime,
                 contiguous=False, orphan=False):
        self.path, self.name, self.is_dir, self.size = path, name, is_dir, size
        self.cluster, self.deleted, self.mtime = cluster, deleted, mtime
        self.contiguous, self.orphan = contiguous, orphan


# --------------------------------------------------------------------------
# Boot sector parsing
# --------------------------------------------------------------------------

def _parse_exfat_boot(bs):
    bps_shift, spc_shift = bs[108], bs[109]
    if not 9 <= bps_shift <= 12 or spc_shift > 25 - bps_shift:
        return None
    fat_off, fat_len, heap_off, ccount, root = struct.unpack_from("<IIIII", bs, 80)
    nfats = bs[110]
    if nfats not in (1, 2) or ccount == 0 or fat_off == 0 or heap_off <= fat_off:
        return None
    if root < 2 or root >= ccount + 2:
        return None
    return {"type": "exFAT", "bps": 1 << bps_shift, "spc": 1 << spc_shift,
            "fat_off": fat_off, "fat_len": fat_len, "heap_off": heap_off,
            "clusters": ccount, "root_cluster": root, "nfats": nfats,
            "total": u64(bs, 72), "bk": 12}


def parse_boot(bs):
    """Return a dict describing the volume if `bs` is a plausible FAT/exFAT boot
    sector, else None. Strict on purpose: random sectors must not pass."""
    if len(bs) < 512 or bs[510:512] != b"\x55\xaa":
        return None
    if bs[3:11] == b"EXFAT   ":
        return _parse_exfat_boot(bs)
    if bs[0] not in (0xEB, 0xE9):
        return None
    bps, spc, res, nfats = u16(bs, 11), bs[13], u16(bs, 14), bs[16]
    root_entries, tot16, fatsz16, tot32 = u16(bs, 17), u16(bs, 19), u16(bs, 22), u32(bs, 32)
    if bps not in (512, 1024, 2048, 4096):
        return None
    if spc == 0 or spc & (spc - 1) or spc > 128:
        return None
    if res < 1 or not 1 <= nfats <= 4:
        return None
    is32 = fatsz16 == 0 and root_entries == 0
    fatsz = u32(bs, 36) if is32 else fatsz16
    total = tot16 or tot32
    if fatsz == 0 or total == 0:
        return None
    root_sectors = (root_entries * 32 + bps - 1) // bps
    data_sectors = total - res - nfats * fatsz - root_sectors
    if data_sectors <= 0:
        return None
    clusters = data_sectors // spc
    if is32:
        kind, root_cluster, bk = "FAT32", u32(bs, 44), u16(bs, 50)
        if root_cluster < 2 or root_cluster >= clusters + 2:
            return None
    else:
        if root_entries == 0:
            return None
        kind = "FAT12" if clusters < 4085 else "FAT16"
        root_cluster, bk = 0, 0
    return {"type": kind, "bps": bps, "spc": spc, "res": res, "nfats": nfats,
            "fatsz": fatsz, "root_entries": root_entries, "total": total,
            "clusters": clusters, "root_cluster": root_cluster, "bk": bk}


# --------------------------------------------------------------------------
# Name helpers
# --------------------------------------------------------------------------

_BAD83 = frozenset(b'"*+,./:;<=>?[\\]|')
DOT = b".          "
DOTDOT = b"..         "


def _plausible_short(name11):
    for i, c in enumerate(name11):
        if c < 0x20 and not (i == 0 and c == 0x05):
            return False
        if c in _BAD83:
            return False
    return True


def lfn_checksum(name11):
    s = 0
    for c in name11:
        s = (((s & 1) << 7) + (s >> 1) + c) & 0xFF
    return s


def _short_name(name11, nt, deleted):
    b = bytearray(name11)
    if deleted:
        b[0] = ord("_")             # the real first letter was overwritten by 0xE5
    elif b[0] == 0x05:
        b[0] = 0xE5
    base = bytes(b[:8]).rstrip(b" ").decode("cp437", "replace")
    ext = bytes(b[8:]).rstrip(b" ").decode("cp437", "replace")
    if nt & 0x08:
        base = base.lower()
    if nt & 0x10:
        ext = ext.lower()
    return base + ("." + ext if ext else "")


def _lfn_text(entries):
    raw = b"".join(le[1:11] + le[14:26] + le[28:32] for le in reversed(entries))
    text = raw.decode("utf-16le", "replace")
    end = text.find("\x00")
    return text[:end] if end != -1 else text


def _lfn_valid(entries, name11, deleted):
    cks = {le[13] for le in entries}
    if len(cks) != 1:
        return False
    ck = cks.pop()
    if not deleted:
        first = entries[0][0]
        if not first & 0x40 or (first & 0x1F) != len(entries):
            return False
        return lfn_checksum(name11) == ck
    # Deleted: the first byte of the short name was replaced by 0xE5, so try
    # every possible original byte until the checksum matches.
    return any(lfn_checksum(bytes([c]) + bytes(name11[1:])) == ck for c in range(0x21, 0x100))


RawFat = namedtuple("RawFat", "name is_dir cluster size mtime deleted")


def _fat_cluster(e, fat32):
    return u16(e, 26) | ((u16(e, 20) << 16) if fat32 else 0)


def parse_fat_dir(data, fat32, valid_cluster):
    """Parse a FAT directory (bytes) into RawFat tuples, deleted ones included."""
    out, lfn = [], []
    for pos in range(0, len(data) - 31, 32):
        e = data[pos:pos + 32]
        b0 = e[0]
        if b0 == 0x00:
            break                                   # end of directory
        attr = e[11]
        if (attr & 0x3F) == 0x0F:                   # long-name fragment
            lfn.append(e)
            continue
        pending, lfn = lfn, []
        if attr & 0x08 or attr & 0xC0:              # volume label / reserved bits
            continue
        name11 = bytes(e[0:11])
        if name11 == DOT or name11 == DOTDOT or not _plausible_short(name11):
            continue
        deleted = b0 == 0xE5
        is_dir = bool(attr & 0x10)
        cluster = _fat_cluster(e, fat32)
        size = u32(e, 28)
        if is_dir:
            if not valid_cluster(cluster):
                continue
            size = 0
        elif cluster == 0:
            if size != 0:
                continue
        elif not valid_cluster(cluster):
            continue
        name = None
        if pending and _lfn_valid(pending, name11, deleted):
            name = _lfn_text(pending)
        if not name:
            name = _short_name(name11, e[12], deleted)
        out.append(RawFat(name, is_dir, cluster, size,
                          dos_datetime(u16(e, 24), u16(e, 22)), deleted))
    return out


def _plausible_dirent(e):
    attr = e[11]
    if (attr & 0x3F) == 0x0F:
        return True
    return attr & 0xC0 == 0 and _plausible_short(bytes(e[0:11]))


RawEx = namedtuple("RawEx", "name is_dir cluster size mtime deleted contiguous")


def parse_exfat_dir(data, valid_cluster):
    """Parse an exFAT directory (bytes). Each file is a set: 0x85 file entry,
    0xC0 stream extension, then 0xC1 name entries (0x05/0x40/0x41 if deleted)."""
    out, n, i = [], len(data), 0
    while i + 32 <= n:
        t = data[i]
        if t == 0x00:
            break
        if t not in (0x85, 0x05):
            i += 32
            continue
        cnt = data[i + 1]
        end = i + 32 * (1 + cnt)
        if cnt < 2 or cnt > 18 or end > n:
            i += 32
            continue
        s = data[i + 32:i + 64]
        if s[0] not in (0xC0, 0x40):
            i += 32
            continue
        name_len, flags = s[3], s[1]
        first, dlen = u32(s, 20), u64(s, 24)
        name_bytes, ok = b"", True
        for k in range(2, cnt + 1):
            ne = data[i + 32 * k:i + 32 * k + 32]
            if ne[0] not in (0xC1, 0x41):
                ok = False
                break
            name_bytes += ne[2:32]
        if not ok or name_len == 0 or name_len * 2 > len(name_bytes):
            i += 32
            continue
        name = name_bytes[:name_len * 2].decode("utf-16le", "replace")
        if any(ord(ch) < 0x20 for ch in name):
            i += 32
            continue
        if first == 0:
            if dlen != 0:
                i += 32
                continue
        elif not valid_cluster(first):
            i += 32
            continue
        ts = u32(data, i + 12)
        out.append(RawEx(name, bool(u16(data, i + 4) & 0x10), first, dlen,
                         dos_datetime(ts >> 16, ts & 0xFFFF), t == 0x05,
                         bool(flags & 0x02)))
        i = end
    return out


# --------------------------------------------------------------------------
# Volumes
# --------------------------------------------------------------------------

class _VolumeBase:
    kind = ""

    def __init__(self, r, start, bpb, note=""):
        self.r, self.start, self.bpb, self.note = r, start, bpb, note
        self.bps, self.spc = bpb["bps"], bpb["spc"]
        self.cluster_size = self.bps * self.spc
        self.clusters = bpb["clusters"]
        self._fat = None

    def valid_cluster(self, c):
        return 2 <= c < self.clusters + 2

    def summary(self):
        mb = self.bpb["total"] * self.bps / MB
        s = "%s volume at byte offset %s (%.0f MB)" % (self.kind, format(self.start, ","), mb)
        return s + (" - " + self.note if self.note else "")

    def _runs(self, clusters, size):
        """Cluster numbers -> [(absolute_offset, length)], merging neighbours."""
        runs, remaining, i = [], size, 0
        while i < len(clusters) and remaining > 0:
            j = i
            while j + 1 < len(clusters) and clusters[j + 1] == clusters[j] + 1:
                j += 1
            length = min((j - i + 1) * self.cluster_size, remaining)
            runs.append((self.cluster_offset(clusters[i]), length))
            remaining -= length
            i = j + 1
        return runs

    def _read_clusters(self, clusters):
        parts = []
        for off, ln in self._runs(clusters, len(clusters) * self.cluster_size):
            parts.append(read_at(self.r, off, ln))
        return b"".join(parts)

    def _best_fat_copy(self, first_offset, copy_bytes, need):
        best, best_score = b"", -1
        for i in range(self.bpb["nfats"]):
            data = read_at(self.r, first_offset + i * copy_bytes, need)
            score = len(data) - data.count(0)       # the least-wiped copy wins
            if score > best_score:
                best, best_score = data, score
        return best


class FatVolume(_VolumeBase):
    """FAT12 / FAT16 / FAT32."""

    def __init__(self, r, start, bpb, note=""):
        _VolumeBase.__init__(self, r, start, bpb, note)
        self.kind = bpb["type"]
        self.fat32 = self.kind == "FAT32"
        self.fat_start = start + bpb["res"] * self.bps
        self.fat_bytes = bpb["fatsz"] * self.bps
        self.root_start = self.fat_start + bpb["nfats"] * self.fat_bytes
        self.root_bytes = bpb["root_entries"] * 32
        self.data_start = self.root_start + ((self.root_bytes + self.bps - 1) // self.bps) * self.bps
        self.root_cluster = bpb["root_cluster"]
        self._eoc = {"FAT12": 0xFF8, "FAT16": 0xFFF8, "FAT32": 0x0FFFFFF8}[self.kind]

    def cluster_offset(self, c):
        return self.data_start + (c - 2) * self.cluster_size

    # -- the FAT table ------------------------------------------------------

    def _load_fat(self):
        if self._fat is not None:
            return
        entries = self.clusters + 2
        width = {"FAT12": 1.5, "FAT16": 2, "FAT32": 4}[self.kind]
        need = min(self.fat_bytes, int(entries * width) + 4)
        data = self._best_fat_copy(self.fat_start, self.fat_bytes, need)
        if self.kind == "FAT12":
            self._fat = data
        else:
            code = "I" if self.fat32 else "H"
            arr = array.array(code)
            arr.frombytes(data[:len(data) // arr.itemsize * arr.itemsize])
            if sys.byteorder == "big":
                arr.byteswap()
            self._fat = arr

    def next_entry(self, c):
        t = self._fat
        if self.kind == "FAT12":
            off = c + (c >> 1)
            if off + 2 > len(t):
                return None
            v = t[off] | (t[off + 1] << 8)
            return (v >> 4) if (c & 1) else (v & 0xFFF)
        if c >= len(t):
            return None
        v = t[c]
        return (v & 0x0FFFFFFF) if self.fat32 else v

    def follow_chain(self, first, limit):
        """-> (clusters, ok). ok is False if the chain is broken before `limit`
        clusters were collected (a free/bad/out-of-range link, or a loop)."""
        self._load_fat()
        out, seen, c = [], set(), first
        while len(out) < limit:
            if not self.valid_cluster(c) or c in seen:
                return out, False
            out.append(c)
            seen.add(c)
            nxt = self.next_entry(c)
            if nxt is None or nxt == 0 or nxt == self._eoc - 1:
                return out, False
            if nxt >= self._eoc:
                return out, True
            c = nxt
        return out, True

    # -- directories --------------------------------------------------------

    def _guess_more(self, clusters):
        """FAT chain unusable: keep reading the following clusters while the
        directory looks like it continues."""
        cs = self.cluster_size
        while len(clusters) < 256:
            last = clusters[-1]
            tail = read_at(self.r, self.cluster_offset(last) + cs - 32, 32)
            if len(tail) < 32 or tail[0] == 0:
                break
            nxt = last + 1
            if not self.valid_cluster(nxt):
                break
            head = read_at(self.r, self.cluster_offset(nxt), 32)
            if len(head) < 32 or head[0] == 0 or not _plausible_dirent(head):
                break
            clusters.append(nxt)
        return clusters

    def _read_dir(self, first, deleted=False):
        if first == 0:
            if not self.fat32:
                return read_at(self.r, self.root_start, self.root_bytes)
            first = self.root_cluster
        if not self.valid_cluster(first):
            return b""
        if deleted:
            clusters, ok = [first], False
        else:
            clusters, ok = self.follow_chain(first, max(1, MAX_DIR_BYTES // self.cluster_size))
            if not clusters:
                clusters = [first]
        if not ok:
            clusters = self._guess_more(clusters)
        return self._read_clusters(clusters)

    def _is_dir_start(self, data, cluster):
        """A real sub-folder begins with a '.' entry pointing at itself."""
        if len(data) < 32:
            return False
        e = data[:32]
        return (e[0] in (0x2E, 0xE5) and bytes(e[1:11]) == b" " * 10
                and _fat_cluster(e, self.fat32) == cluster)

    def walk(self, include_deleted=True, deep=False):
        self._load_fat()
        seen = set()
        count = 0
        for ent in self._walk_dir(self._read_dir(0), "", False, include_deleted, seen, False):
            count += 1
            yield ent
        if deep or count == 0:
            for ent in self._walk_orphans(seen, include_deleted):
                yield ent

    def _walk_dir(self, data, prefix, in_deleted, include_deleted, seen, orphan):
        for raw in parse_fat_dir(data, self.fat32, self.valid_cluster):
            deleted = in_deleted or raw.deleted
            if deleted and not include_deleted:
                continue
            path = prefix + raw.name
            ent = Entry(path, raw.name, raw.is_dir, raw.size, raw.cluster, deleted,
                        raw.mtime, False, orphan)
            if not raw.is_dir:
                yield ent
                continue
            if raw.cluster in seen:
                continue
            sub = self._read_dir(raw.cluster, deleted)
            if not self._is_dir_start(sub, raw.cluster):
                continue
            seen.add(raw.cluster)
            yield ent
            for child in self._walk_dir(sub, path + "/", deleted, include_deleted, seen, orphan):
                yield child

    def find_orphan_dirs(self):
        """Scan every cluster for the '.' + '..' pair that starts a folder.
        Returns {folder_cluster: parent_cluster}."""
        found = {}
        cs = self.cluster_size
        per = max(1, (8 * MB) // cs)
        pat = b"." + b" " * 10
        c, end = 2, self.clusters + 2
        while c < end:
            n = min(per, end - c)
            data = read_at(self.r, self.data_start + (c - 2) * cs, n * cs)
            i = data.find(pat)
            while i != -1:
                if i % cs == 0 and len(data) >= i + 64 and data[i + 11] & 0x10:
                    e0, e1 = data[i:i + 32], data[i + 32:i + 64]
                    own = c + i // cs
                    if (_fat_cluster(e0, self.fat32) == own and bytes(e1[:11]) == DOTDOT
                            and e1[11] & 0x10):
                        found[own] = _fat_cluster(e1, self.fat32)
                i = data.find(pat, i + 1)
            c += n
        return found

    def _walk_orphans(self, seen, include_deleted):
        found = self.find_orphan_dirs()
        tops = sorted(c for c, p in found.items() if c not in seen and p not in found)
        rest = sorted(c for c in found if c not in tops)
        for c in tops + rest:
            if c in seen:
                continue
            data = self._read_dir(c)
            if not self._is_dir_start(data, c):
                continue
            seen.add(c)
            prefix = "_lost/folder_%d/" % c
            yield Entry(prefix.rstrip("/"), "folder_%d" % c, True, 0, c, False, None, False, True)
            for ent in self._walk_dir(data, prefix, False, include_deleted, seen, True):
                yield ent

    # -- file data ----------------------------------------------------------

    def file_runs(self, ent):
        """-> ([(offset, length)], status)."""
        size = ent.size
        if size == 0:
            return [], "ok"
        cs = self.cluster_size
        need = (size + cs - 1) // cs
        if need > self.clusters:
            return [], "bad-size"
        self._load_fat()
        status = "ok"
        if ent.deleted:
            clusters = list(range(ent.cluster, ent.cluster + need))
            status = "deleted"
        else:
            chain, _ok = self.follow_chain(ent.cluster, need)
            if len(chain) >= need:
                clusters = chain[:need]
            else:
                clusters = list(range(ent.cluster, ent.cluster + need))
                status = "guessed"
        if not (self.valid_cluster(clusters[0]) and self.valid_cluster(clusters[-1])):
            return [], "bad-range"
        if ent.deleted and any(self.next_entry(c) not in (0, None) for c in clusters):
            status = "deleted-maybe-overwritten"
        return self._runs(clusters, size), status


class ExFatVolume(_VolumeBase):
    kind = "exFAT"

    def __init__(self, r, start, bpb, note=""):
        _VolumeBase.__init__(self, r, start, bpb, note)
        self.fat_start = start + bpb["fat_off"] * self.bps
        self.heap_start = start + bpb["heap_off"] * self.bps
        self.root_cluster = bpb["root_cluster"]

    def cluster_offset(self, c):
        return self.heap_start + (c - 2) * self.cluster_size

    def _load_fat(self):
        if self._fat is not None:
            return
        copy_bytes = self.bpb["fat_len"] * self.bps
        need = min(copy_bytes, (self.clusters + 2) * 4)
        data = self._best_fat_copy(self.fat_start, copy_bytes, need)
        arr = array.array("I")
        arr.frombytes(data[:len(data) // 4 * 4])
        if sys.byteorder == "big":
            arr.byteswap()
        self._fat = arr

    def follow_chain(self, first, limit):
        self._load_fat()
        out, seen, c = [], set(), first
        while len(out) < limit:
            if not self.valid_cluster(c) or c in seen:
                return out, False
            out.append(c)
            seen.add(c)
            if c >= len(self._fat):
                return out, False
            nxt = self._fat[c]
            if nxt == 0 or nxt == 0xFFFFFFF7:
                return out, False
            if nxt >= 0xFFFFFFF8:
                return out, True
            c = nxt
        return out, True

    def _read_dir_data(self, first, size=None, contiguous=False, deleted=False):
        cs = self.cluster_size
        if first == 0:
            first = self.root_cluster
        if not self.valid_cluster(first):
            return b""
        if size and (contiguous or deleted):
            return read_at(self.r, self.cluster_offset(first), min(size, MAX_DIR_BYTES))
        need = ((size + cs - 1) // cs) if size else MAX_DIR_BYTES // cs
        chain, ok = self.follow_chain(first, need)
        if size and len(chain) < need:               # broken chain: assume one piece
            return read_at(self.r, self.cluster_offset(first), min(size, MAX_DIR_BYTES))
        if not size and not ok:                      # root with a broken chain
            return self._read_until_end_marker(first)
        data = self._read_clusters(chain or [first])
        return data[:size] if size else data

    def _read_until_end_marker(self, first, max_clusters=1024):
        parts, c = [], first
        while len(parts) < max_clusters and self.valid_cluster(c):
            chunk = read_at(self.r, self.cluster_offset(c), self.cluster_size)
            parts.append(chunk)
            if any(chunk[k] == 0 for k in range(0, len(chunk) - 31, 32)):
                break
            c += 1
        return b"".join(parts)

    def walk(self, include_deleted=True, deep=False):
        self._load_fat()
        seen = {self.root_cluster}
        data = self._read_dir_data(0)
        for ent in self._walk_dir(data, "", False, include_deleted, seen):
            yield ent

    def _walk_dir(self, data, prefix, in_deleted, include_deleted, seen):
        for raw in parse_exfat_dir(data, self.valid_cluster):
            deleted = in_deleted or raw.deleted
            if deleted and not include_deleted:
                continue
            path = prefix + raw.name
            ent = Entry(path, raw.name, raw.is_dir, raw.size, raw.cluster, deleted,
                        raw.mtime, raw.contiguous, False)
            if not raw.is_dir:
                yield ent
                continue
            if raw.cluster == 0 or raw.cluster in seen:
                continue
            seen.add(raw.cluster)
            yield ent
            sub = self._read_dir_data(raw.cluster, raw.size, raw.contiguous, deleted)
            for child in self._walk_dir(sub, path + "/", deleted, include_deleted, seen):
                yield child

    def file_runs(self, ent):
        size = ent.size
        if size == 0:
            return [], "ok"
        cs = self.cluster_size
        need = (size + cs - 1) // cs
        if need > self.clusters:
            return [], "bad-size"
        self._load_fat()
        guess = list(range(ent.cluster, ent.cluster + need))
        if ent.contiguous:
            clusters, status = guess, "ok"
        else:
            chain, _ok = self.follow_chain(ent.cluster, need)
            if len(chain) >= need:
                clusters, status = chain[:need], "ok"
            else:
                clusters, status = guess, "guessed"
        if ent.deleted:
            status = "deleted" if status == "ok" else "deleted-guessed"
        if not (self.valid_cluster(clusters[0]) and self.valid_cluster(clusters[-1])):
            return [], "bad-range"
        return self._runs(clusters, size), status


# --------------------------------------------------------------------------
# Finding volumes
# --------------------------------------------------------------------------

def _make_volume(r, start, bpb, note=""):
    cls = ExFatVolume if bpb["type"] == "exFAT" else FatVolume
    vol = cls(r, start, bpb, note)
    if vol.cluster_offset(2) >= r.size:
        raise FsError("volume does not fit in the image")
    return vol


def _volume_at(r, start):
    """Volume whose first sector is at `start`; falls back to a backup boot sector."""
    note = ""
    bpb = parse_boot(read_at(r, start, 512))
    if bpb is None:
        for dist in (6 * 512, 12 * 512):
            b = parse_boot(read_at(r, start + dist, 512))
            if b and b["bk"] * b["bps"] == dist:
                bpb, note = b, "boot sector was damaged - used the backup copy"
                break
    if bpb is None:
        return None
    try:
        return _make_volume(r, start, bpb, note)
    except FsError:
        return None


def _gpt_starts(r):
    h = read_at(r, 512, 92)
    if h[:8] != b"EFI PART":
        return []
    lba, n, sz = u64(h, 72), u32(h, 80), u32(h, 84)
    if sz < 128 or n == 0 or n > 4096:
        return []
    data = read_at(r, lba * 512, n * sz)
    out = []
    for i in range(n):
        e = data[i * sz:(i + 1) * sz]
        if len(e) >= 48 and e[:16] != bytes(16):
            out.append(u64(e, 32) * 512)
    return out


def _logical_starts(r, ext_start):
    out, ebr = [], ext_start
    for _ in range(64):
        s = read_at(r, ebr, 512)
        if len(s) < 512 or s[510:512] != b"\x55\xaa":
            break
        e1, e2 = s[446:462], s[462:478]
        if e1[4] and u32(e1, 12):
            out.append(ebr + u32(e1, 8) * 512)
        if e2[4] and u32(e2, 8):
            ebr = ext_start + u32(e2, 8) * 512
        else:
            break
    return out


def _partition_starts(r):
    s0 = read_at(r, 0, 512)
    if len(s0) < 512 or s0[510:512] != b"\x55\xaa":
        return []
    starts = []
    for i in range(4):
        e = s0[446 + 16 * i:462 + 16 * i]
        ptype, lba, count = e[4], u32(e, 8), u32(e, 12)
        if ptype == 0 or count == 0 or lba == 0:
            continue
        if ptype == 0xEE:
            starts += _gpt_starts(r)
        elif ptype in (0x05, 0x0F, 0x85):
            starts += _logical_starts(r, lba * 512)
        else:
            starts.append(lba * 512)
    return starts


def _quick_volumes(r):
    if parse_boot(read_at(r, 0, 512)):
        starts = [0]
    else:
        starts = _partition_starts(r) or [0]
    vols = []
    for s in starts:
        v = _volume_at(r, s)
        if v:
            vols.append(v)
    return vols


def _alignment_prior(s):
    return 1 if (s == 0 or s % (1 << 20) == 0 or s % (63 * 512) == 0) else 0


def _score_start(r, s, bpb):
    """How believable is it that the volume starts at byte offset s?"""
    if s < 0:
        return -1
    score = _alignment_prior(s)
    if bpb["type"] == "exFAT":
        fat = read_at(r, s + bpb["fat_off"] * bpb["bps"], 8)
        if fat[:4] == b"\xf8\xff\xff\xff" and fat[4:8] == b"\xff\xff\xff\xff":
            score += 3
    else:
        fat = read_at(r, s + bpb["res"] * bpb["bps"], 12)
        if len(fat) >= 8 and fat[0] >= 0xF0 and fat[1:4] == b"\xff\xff\x0f":
            score += 3
    return score


def _scan_volumes(r, scan_bytes):
    cands, pos, end = [], 0, min(r.size, scan_bytes)
    while pos < end:
        r.seek(pos)
        data = r.read(min(8 * MB, end - pos))
        if not data:
            break
        i = data.find(b"\x55\xaa")
        while i != -1:
            if i % 512 == 510:
                bpb = parse_boot(data[i - 510:i + 2])
                if bpb:
                    cands.append((pos + i - 510, bpb))
            i = data.find(b"\x55\xaa", i + 1)
        pos += len(data)
    by_off = dict(cands)
    vols = {}
    for off, bpb in sorted(cands, key=lambda x: x[0]):
        back = bpb["bk"] * bpb["bps"]
        start, note = off, ""
        if back:
            if by_off.get(off - back) == bpb:
                continue                              # a backup copy; the primary adds the volume
            if by_off.get(off + back) != bpb:         # no twin: primary or backup?
                if _score_start(r, off - back, bpb) > _score_start(r, off, bpb):
                    start = off - back
                    note = "boot sector was damaged - used the backup copy"
        if start in vols:
            continue
        try:
            vols[start] = _make_volume(r, start, bpb, note)
        except FsError:
            pass
    return list(vols.values())


def find_volumes(r, scan_mb=512, force_scan=False):
    """Locate FAT/exFAT volumes on an image or device. Tries the partition
    table / boot sector first; if that finds nothing (or force_scan), scans the
    first `scan_mb` MB for boot sectors, which survives a wiped partition table."""
    vols = _quick_volumes(r)
    if force_scan or not vols:
        known = {v.start for v in vols}
        for v in _scan_volumes(r, scan_mb * MB):
            if v.start not in known:
                vols.append(v)
    return sorted(vols, key=lambda v: v.start)


# --------------------------------------------------------------------------
# Restoring files
# --------------------------------------------------------------------------

_WIN_BAD = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_RESERVED = {"CON", "PRN", "AUX", "NUL"} | {"COM%d" % i for i in range(1, 10)} | {"LPT%d" % i for i in range(1, 10)}


def safe_component(name):
    """Make one file/folder name safe on Windows and Linux, and never '..'."""
    n = _WIN_BAD.sub("_", name).strip().rstrip(". ")
    if n in ("", ".", ".."):
        n = "_"
    if n.split(".")[0].upper() in _RESERVED:
        n = "_" + n
    if len(n) > 180:
        base, ext = os.path.splitext(n)
        n = base[:180 - len(ext)] + ext
    return n


def _unique_path(path):
    if not os.path.exists(path):
        return path
    base, ext = os.path.splitext(path)
    k = 2
    while os.path.exists("%s (%d)%s" % (base, k, ext)):
        k += 1
    return "%s (%d)%s" % (base, k, ext)


def restore_volume(vol, outdir, include_deleted=False, deep=False, log=None):
    """Copy every file out of `vol` into `outdir`, keeping names and folders.
    Deleted files go under outdir/_deleted/. Returns a list of result dicts."""
    results = []
    for ent in vol.walk(include_deleted=include_deleted, deep=deep):
        parts = [safe_component(p) for p in ent.path.split("/")]
        if ent.deleted:
            parts.insert(0, "_deleted")
        dest = os.path.join(outdir, *parts)
        rec = {"path": ent.path, "dest": dest, "size": ent.size, "deleted": ent.deleted,
               "orphan": ent.orphan, "status": "ok", "is_dir": ent.is_dir}
        try:
            if ent.is_dir:
                if not ent.deleted:
                    os.makedirs(dest, exist_ok=True)
                continue
            runs, status = vol.file_runs(ent)
            rec["status"] = status
            if status in ("bad-size", "bad-range"):
                results.append(rec)
                continue
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            dest = _unique_path(dest)
            rec["dest"] = dest
            written = 0
            with open(dest, "wb") as out:
                for off, length in runs:
                    vol.r.seek(off)
                    left = length
                    while left > 0:
                        data = vol.r.read(min(COPY_CHUNK, left))
                        if not data:
                            break
                        out.write(data)
                        left -= len(data)
                        written += len(data)
            if written < ent.size:
                rec["status"] = status + "+truncated"
            if ent.mtime is not None:
                ts = ent.mtime.timestamp()
                os.utime(dest, (ts, ts))
        except (OSError, ValueError) as e:
            rec["status"] = "error: %s" % e
        results.append(rec)
        if log:
            log(rec)
    return results
