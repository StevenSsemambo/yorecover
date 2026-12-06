#!/usr/bin/env python3
"""
FreeRecover - free, open-source file recovery for flash disks and memory cards.

Phase 1: signature-based "file carving".

When a flash disk says "please format the disk", the files are usually still
there; only the file system index (FAT/NTFS tables) is damaged. Carving ignores
the index completely: it scans the raw bytes for the start of known file types
(JPEG, PNG, GIF, PDF, ZIP/Office), works out where each file ends by reading
its internal structure, and copies it out.

SAFETY RULES BUILT IN
  * The source is only ever opened read-only. Nothing is written to it.
  * Recovered files are written to a folder you choose. Always choose a folder
    on a DIFFERENT drive than the damaged one.
  * Best practice: first make an image of the damaged disk (`image` command),
    then recover from the image file.

Usage:
  python freerecover.py image   /dev/sdb  flash.img        (or \\\\.\\E: on Windows, as Administrator)
  python freerecover.py recover flash.img -o recovered
  python freerecover.py recover flash.img --scan-only

Phase 2 (keeps original names, folders and dates; FAT12/16/32 and exFAT):
  python freerecover.py list    flash.img --deleted
  python freerecover.py restore flash.img -o restored --deleted
"""

import argparse
import csv
import fatfs
import os
import re
import stat
import struct
import sys
import time

__version__ = "0.1.0"

KB = 1024
MB = 1024 * KB
SECTOR = 512
WINDOW = 1 * MB        # read-ahead window used for small reads
SCAN_CHUNK = 8 * MB    # how much we read at a time while scanning for headers
COPY_CHUNK = 4 * MB
IMAGE_BLOCK = 1 * MB


class RecoveryError(Exception):
    """A problem the user can fix (bad path, unsafe output folder, ...)."""


# --------------------------------------------------------------------------
# Read-only reader
# --------------------------------------------------------------------------

class SectorReader:
    """Read-only, file-like reader that always issues sector-aligned reads.

    Raw devices (especially on Windows) refuse reads that are not aligned to
    the sector size. This wrapper lets the rest of the code read from any byte
    offset, while the OS only ever sees aligned reads. Small reads are served
    from a 1 MB read-ahead window so walking file structures stays fast.
    """

    def __init__(self, path, size=None):
        self.path = path
        self.f = open(path, "rb", buffering=0)      # read-only, always
        self.size = size if size is not None else self._detect_size()
        self.pos = 0
        self._win_start = 0
        self._win = b""

    def _detect_size(self):
        try:
            self.f.seek(0, os.SEEK_END)
            n = self.f.tell()
            self.f.seek(0)
            if n > 0:
                return n
        except OSError:
            pass
        raise RecoveryError(
            "Could not determine the size of the source. Pass --size <bytes>.")

    def close(self):
        self.f.close()

    def seek(self, offset, whence=os.SEEK_SET):
        if whence == os.SEEK_SET:
            self.pos = offset
        elif whence == os.SEEK_CUR:
            self.pos += offset
        else:
            self.pos = self.size + offset
        self.pos = max(0, self.pos)
        return self.pos

    def tell(self):
        return self.pos

    def _raw(self, start, length):
        """Aligned read covering [start, start+length). Returns (aligned_start, data)."""
        a = start - (start % SECTOR)
        end = min(start + length, self.size)
        b = min(end + (-end % SECTOR), self.size)
        if b <= a:
            return a, b""
        self.f.seek(a)
        parts = []
        want = b - a
        while want > 0:
            d = self.f.read(want)
            if not d:
                break
            parts.append(d)
            want -= len(d)
        return a, b"".join(parts)

    def read(self, n=-1):
        if n is None or n < 0 or n > self.size - self.pos:
            n = self.size - self.pos
        if n <= 0:
            return b""
        start, end = self.pos, self.pos + n
        w0, w1 = self._win_start, self._win_start + len(self._win)
        if w0 <= start and end <= w1:
            out = self._win[start - w0:end - w0]
        elif n < WINDOW // 2:
            a, data = self._raw(start, WINDOW)
            self._win_start, self._win = a, data
            out = data[start - a:end - a]
        else:
            a, data = self._raw(start, n)
            out = data[start - a:end - a]
        self.pos += len(out)
        return out


def read_at(r, offset, n):
    r.seek(offset)
    return r.read(n)


def find_forward(r, start, needle, limit_end, chunk=4 * MB):
    """Absolute offset of the first `needle` in [start, limit_end), or -1."""
    pos = start
    keep = len(needle) - 1
    tail = b""
    while pos < limit_end:
        r.seek(pos)
        data = r.read(min(chunk, limit_end - pos))
        if not data:
            break
        buf = tail + data
        i = buf.find(needle)
        if i != -1:
            return pos - len(tail) + i
        tail = buf[-keep:] if keep else b""
        pos += len(data)
    return -1


# --------------------------------------------------------------------------
# File type finders. Each takes (reader, start_offset, max_end) and returns
# (length, extension) if a structurally valid file starts at start_offset,
# otherwise None. Validating structure (not just the first bytes) is what keeps
# false positives out of the results.
# --------------------------------------------------------------------------

# --- JPEG ------------------------------------------------------------------

_SOF_MARKERS = set(range(0xC0, 0xD0)) - {0xC4, 0xC8, 0xCC}
_JPEG_MARKER_RE = re.compile(rb"\xff[\x01-\xcf\xd8-\xfe]")


def _skip_entropy(r, pos, max_end, chunk=1 * MB):
    """After a Start-Of-Scan header, find the next real marker (not FF00 / RSTn)."""
    while pos < max_end:
        r.seek(pos)
        data = r.read(min(chunk, max_end - pos))
        if len(data) < 2:
            return None
        m = _JPEG_MARKER_RE.search(data)
        if m:
            return pos + m.start()
        pos += len(data) - 1     # keep the last byte: it could be an 0xFF
    return None


def jpeg_end(r, start, max_end):
    # Walk the marker segments. Skipping segments by their declared length means
    # an embedded EXIF thumbnail (which has its own FFD9) cannot fool us.
    pos = start + 2
    seen_sof = seen_sos = False
    while pos + 2 <= max_end:
        hdr = read_at(r, pos, 4)
        if len(hdr) < 2 or hdr[0] != 0xFF:
            return None
        m = hdr[1]
        if m == 0xFF:                       # fill byte
            pos += 1
            continue
        if m == 0xD9:                       # End Of Image
            return (pos + 2 - start, "jpg") if (seen_sof and seen_sos) else None
        if m == 0x00 or m == 0xD8:
            return None
        if m == 0x01 or 0xD0 <= m <= 0xD7:  # standalone markers
            pos += 2
            continue
        if len(hdr) < 4:
            return None
        seglen = struct.unpack(">H", hdr[2:4])[0]
        if seglen < 2:
            return None
        if m in _SOF_MARKERS:
            seen_sof = True
        pos += 2 + seglen
        if m == 0xDA:                       # Start Of Scan: compressed data follows
            seen_sos = True
            pos = _skip_entropy(r, pos, max_end)
            if pos is None:
                return None
    return None


# --- PNG -------------------------------------------------------------------

def png_end(r, start, max_end):
    pos = start + 8
    first = True
    while pos + 12 <= max_end:
        hdr = read_at(r, pos, 8)
        if len(hdr) < 8:
            return None
        length, ctype = struct.unpack(">I4s", hdr)
        if not ctype.isalpha() or length > 0x7FFFFFFF:
            return None
        if first:
            if ctype != b"IHDR" or length != 13:
                return None
            first = False
        pos += 12 + length                  # length + type + data + CRC
        if ctype == b"IEND":
            return (pos - start, "png") if pos <= max_end else None
        if pos > max_end:
            return None
    return None


# --- GIF -------------------------------------------------------------------

def _skip_subblocks(r, pos, max_end):
    while pos < max_end:
        b = read_at(r, pos, 1)
        if not b:
            return None
        if b[0] == 0:
            return pos + 1
        pos += 1 + b[0]
    return None


def gif_end(r, start, max_end):
    head = read_at(r, start, 13)
    if len(head) < 13 or head[:6] not in (b"GIF87a", b"GIF89a"):
        return None
    pos = start + 13
    if head[10] & 0x80:
        pos += 3 * (2 ** ((head[10] & 7) + 1))
    while pos < max_end:
        b = read_at(r, pos, 1)
        if not b:
            return None
        t = b[0]
        if t == 0x3B:                       # trailer
            return (pos + 1 - start, "gif")
        if t == 0x21:                       # extension block
            pos = _skip_subblocks(r, pos + 2, max_end)
        elif t == 0x2C:                     # image descriptor
            desc = read_at(r, pos + 1, 9)
            if len(desc) < 9:
                return None
            pos += 10
            if desc[8] & 0x80:
                pos += 3 * (2 ** ((desc[8] & 7) + 1))
            pos = _skip_subblocks(r, pos + 1, max_end)   # +1: LZW code size
        else:
            return None
        if pos is None:
            return None
    return None


# --- PDF -------------------------------------------------------------------

_PDF_CONTINUES_RE = re.compile(rb"\s*(\d+\s+\d+\s+obj|xref|trailer|startxref)")


def pdf_end(r, start, max_end):
    eof = find_forward(r, start + 5, b"%%EOF", max_end)
    if eof == -1:
        return None
    end = eof + 5
    # PDFs edited and re-saved (and "linearized" PDFs) contain several %%EOF
    # markers. If more PDF content follows, keep going to the next one.
    while _PDF_CONTINUES_RE.match(read_at(r, end, 64)):
        nxt = find_forward(r, end, b"%%EOF", max_end)
        if nxt == -1:
            break
        end = nxt + 5
    tail = read_at(r, end, 2)
    if tail == b"\r\n":
        end += 2
    elif tail[:1] in (b"\n", b"\r"):
        end += 1
    return (end - start, "pdf")


# --- ZIP and ZIP-based formats (docx, xlsx, pptx, odt, apk, jar ...) --------

_ZIP_METHODS = {0, 8, 9, 12, 14, 93, 95, 98}


def _zip_names(r, cd_start, cd_size):
    if cd_size > 8 * MB:
        return []
    data = read_at(r, cd_start, cd_size)
    names, i = [], 0
    while i + 46 <= len(data) and data[i:i + 4] == b"PK\x01\x02":
        nlen, xlen, clen = struct.unpack("<HHH", data[i + 28:i + 34])
        names.append(data[i + 46:i + 46 + nlen].decode("utf-8", "replace"))
        i += 46 + nlen + xlen + clen
    return names


def _zip_kind(names):
    s = set(names)
    if "[Content_Types].xml" in s:
        if any(n.startswith("word/") for n in names):
            return "docx"
        if any(n.startswith("xl/") for n in names):
            return "xlsx"
        if any(n.startswith("ppt/") for n in names):
            return "pptx"
        return "zip"
    if "AndroidManifest.xml" in s:
        return "apk"
    if "META-INF/MANIFEST.MF" in s:
        return "jar"
    if "mimetype" in s:
        return "odf"                        # OpenDocument: odt / ods / odp
    return "zip"


def zip_end(r, start, max_end):
    head = read_at(r, start, 30)
    if len(head) < 30:
        return None
    _, ver, _flags, method, _t, _d, _crc, _cs, _us, nlen, _xlen = struct.unpack(
        "<4sHHHHHIIIHH", head)
    if ver > 100 or method not in _ZIP_METHODS or nlen == 0:
        return None
    name = read_at(r, start + 30, nlen)
    if len(name) < nlen or any(c < 0x20 for c in name):
        return None
    pos = start + 30
    while True:
        eocd = find_forward(r, pos, b"PK\x05\x06", max_end)
        if eocd == -1:
            return None
        rec = read_at(r, eocd, 22)
        if len(rec) == 22:
            _, _dn, _dcd, _nd, _nt, cd_size, cd_off, clen = struct.unpack("<4sHHHHIIH", rec)
            cd_start = eocd - cd_size
            # The end record must be consistent with where THIS zip started.
            if cd_start - cd_off == start and eocd + 22 + clen <= max_end:
                kind = _zip_kind(_zip_names(r, cd_start, cd_size))
                return (eocd + 22 + clen - start, kind)
        pos = eocd + 4


# name, header bytes, finder, maximum plausible file size
FILE_TYPES = [
    ("jpg", b"\xff\xd8\xff", jpeg_end, 64 * MB),
    ("png", b"\x89PNG\r\n\x1a\n", png_end, 64 * MB),
    ("gif", b"GIF8", gif_end, 32 * MB),
    ("pdf", b"%PDF-", pdf_end, 256 * MB),
    ("zip", b"PK\x03\x04", zip_end, 1024 * MB),   # also finds docx/xlsx/pptx/odf/apk/jar
]


def select_types(names):
    if not names:
        return list(FILE_TYPES)
    if isinstance(names, str):
        names = names.split(",")
    wanted = [n.strip().lower() for n in names if n.strip()]
    valid = {t[0] for t in FILE_TYPES}
    bad = [n for n in wanted if n not in valid]
    if bad:
        raise RecoveryError("Unknown type(s): %s. Valid: %s" % (", ".join(bad), ", ".join(sorted(valid))))
    return [t for t in FILE_TYPES if t[0] in wanted]


# --------------------------------------------------------------------------
# Scanning and carving
# --------------------------------------------------------------------------

class Progress:
    def __init__(self, label, total, enabled, bytes_mode=True):
        self.label, self.total, self.enabled = label, total, enabled
        self.bytes_mode = bytes_mode
        self.last = 0.0

    def update(self, done):
        if not self.enabled:
            return
        now = time.time()
        if now - self.last < 0.2 and done < self.total:
            return
        self.last = now
        pct = 100.0 * done / self.total if self.total else 100.0
        if self.bytes_mode:
            detail = "%s / %s MB" % (format(int(done / MB), ","), format(int(self.total / MB), ","))
        else:
            detail = "%d / %d candidates" % (done, self.total)
        sys.stderr.write("\r%s: %5.1f%%  (%s)" % (self.label, pct, detail))
        sys.stderr.flush()

    def finish(self):
        if self.enabled:
            sys.stderr.write("\n")


def scan_for_headers(r, types, align=SECTOR, quiet=True):
    """Pass 1: list every (offset, type) where a file header appears.

    Files on a FAT/exFAT/NTFS volume always start on a sector boundary, so by
    default we only accept headers at multiples of 512 bytes. That removes most
    false positives and is faster. Use align=1 for odd cases.
    """
    headers = [(t[0], t[1]) for t in types]
    overlap = max(len(h) for _, h in headers) - 1
    hits, carry, pos = [], b"", 0
    prog = Progress("Scanning", r.size, not quiet)
    while pos < r.size:
        r.seek(pos)
        data = r.read(SCAN_CHUNK)
        if not data:
            break
        buf = carry + data
        base = pos - len(carry)
        for name, h in headers:
            i = buf.find(h)
            while i != -1:
                if i + len(h) > len(carry):          # match ends in the new data
                    off = base + i
                    if off % align == 0:
                        hits.append((off, name))
                i = buf.find(h, i + 1)
        carry = buf[-overlap:] if overlap else b""
        pos += len(data)
        prog.update(pos)
    prog.update(r.size)
    prog.finish()
    hits.sort()
    return hits


def _extract(r, offset, length, path):
    r.seek(offset)
    remaining = length
    with open(path, "wb") as out:
        while remaining > 0:
            data = r.read(min(COPY_CHUNK, remaining))
            if not data:
                break
            out.write(data)
            remaining -= len(data)
    return remaining == 0


def carve(r, hits, by_name, outdir, min_size=32, scan_only=False, quiet=True):
    """Pass 2: validate each header, find the file's end, copy it out."""
    results, counts, next_free = [], {}, 0
    prog = Progress("Recovering", len(hits), not quiet, bytes_mode=False)
    for k, (off, tname) in enumerate(hits):
        prog.update(k)
        if off < next_free:                          # inside a file we already carved
            continue
        _, _, finder, max_size = by_name[tname]
        try:
            found = finder(r, off, min(r.size, off + max_size))
        except (OSError, struct.error, ValueError):
            found = None
        if not found:
            continue
        length, ext = found
        if length < min_size:
            continue
        path = None
        if not scan_only:
            counts[ext] = counts.get(ext, 0) + 1
            folder = os.path.join(outdir, ext)
            os.makedirs(folder, exist_ok=True)
            path = os.path.join(folder, "%s_%05d.%s" % (ext, counts[ext], ext))
            if not _extract(r, off, length, path):
                os.remove(path)
                counts[ext] -= 1
                continue
        results.append({"type": ext, "offset": off, "size": length, "path": path})
        next_free = off + length
    prog.update(len(hits))
    prog.finish()
    return results


def same_device(source, outdir):
    """True if outdir lives on the very block device we are recovering from."""
    try:
        s, o = os.stat(source), os.stat(outdir)
    except OSError:
        return False
    return stat.S_ISBLK(s.st_mode) and s.st_rdev == o.st_dev


def recover(source, outdir, type_names=None, align=SECTOR, min_size=32,
            size=None, scan_only=False, quiet=True):
    """Scan `source` (image file or raw device) and carve files into `outdir`.
    Returns (hits, results)."""
    types = select_types(type_names)
    by_name = {t[0]: t for t in types}
    if not scan_only:
        os.makedirs(outdir, exist_ok=True)
        if same_device(source, outdir):
            raise RecoveryError(
                "The output folder is on the damaged drive itself. Writing there can "
                "destroy the files you want to recover. Choose a folder on another drive.")
    r = SectorReader(source, size)
    try:
        hits = scan_for_headers(r, types, align, quiet)
        results = carve(r, hits, by_name, outdir, min_size, scan_only, quiet)
    finally:
        r.close()
    if not scan_only:
        with open(os.path.join(outdir, "recovery_report.csv"), "w", newline="") as f:
            w = csv.writer(f)
            w.writerow(["file", "type", "offset", "size_bytes"])
            for x in results:
                w.writerow([os.path.relpath(x["path"], outdir), x["type"], x["offset"], x["size"]])
    return hits, results


def make_image(source, dest, size=None, quiet=True):
    """Copy a damaged disk to an image file, zero-filling unreadable sectors.
    Returns the number of unreadable sectors."""
    if os.path.exists(dest) and os.path.realpath(dest) == os.path.realpath(source):
        raise RecoveryError("Source and destination are the same file.")
    r = SectorReader(source, size)
    bad = 0
    try:
        prog = Progress("Imaging", r.size, not quiet)
        with open(dest, "wb") as out:
            pos = 0
            while pos < r.size:
                n = min(IMAGE_BLOCK, r.size - pos)
                try:
                    r.seek(pos)
                    data = r.read(n)
                    if len(data) != n:
                        raise OSError("short read")
                except OSError:
                    parts = []                       # retry sector by sector
                    for s in range(pos, pos + n, SECTOR):
                        m = min(SECTOR, pos + n - s)
                        try:
                            r.seek(s)
                            d = r.read(m)
                            if len(d) != m:
                                raise OSError("short read")
                        except OSError:
                            d = b"\x00" * m
                            bad += 1
                        parts.append(d)
                    data = b"".join(parts)
                out.write(data)
                pos += n
                prog.update(pos)
        prog.finish()
    finally:
        r.close()
    return bad


# --------------------------------------------------------------------------
# Command line
# --------------------------------------------------------------------------

def _list_volume(n, v, a):
    print("\nVolume %d files:" % n)
    shown = 0
    for e in v.walk(include_deleted=a.deleted, deep=a.deep):
        tag = "DEL " if e.deleted else "    "
        when = e.mtime.strftime("%Y-%m-%d %H:%M") if e.mtime else "-"
        if e.is_dir:
            print("%s%-16s %12s  %s/" % (tag, when, "", e.path))
        else:
            print("%s%-16s %12s  %s" % (tag, when, format(e.size, ","), e.path))
        shown += 1
    if not shown:
        print("  (nothing listed - the folder structure may be destroyed; try --deep, or use `recover`)")


def _restore_one(n, v, a, multi):
    out = os.path.join(a.output, "volume_%d" % n) if multi else a.output
    os.makedirs(out, exist_ok=True)
    if same_device(a.source, out):
        raise RecoveryError(
            "The output folder is on the damaged drive itself. Choose a folder on another drive.")
    count = [0]

    def log(rec):
        count[0] += 1
        if count[0] % 25 == 0:
            sys.stderr.write("\r  restored %d files..." % count[0])
            sys.stderr.flush()

    results = fatfs.restore_volume(v, out, include_deleted=a.deleted, deep=a.deep, log=log)
    sys.stderr.write("\r" + " " * 40 + "\r")
    with open(os.path.join(out, "restore_report.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["path_on_disk", "size_bytes", "status", "deleted", "saved_as"])
        for x in results:
            w.writerow([x["path"], x["size"], x["status"], int(x["deleted"]),
                        os.path.relpath(x["dest"], out)])
    deleted = sum(1 for x in results if x["deleted"])
    guessed = sum(1 for x in results if "guess" in x["status"] or "overwritten" in x["status"])
    problems = sum(1 for x in results
                   if x["status"].startswith(("bad", "error")) or "truncated" in x["status"])
    print("Volume %d: restored %d file(s): %d deleted, %d with a guessed layout (may be damaged), %d problem(s)"
          % (n, len(results) - problems, deleted, guessed, problems))
    print("  Saved in: %s   (details in restore_report.csv)" % os.path.abspath(out))


def cmd_fs(a):
    r = SectorReader(a.source, a.size)
    try:
        vols = fatfs.find_volumes(r, a.scan_mb, a.find_volumes)
        if not vols:
            raise RecoveryError(
                "No FAT or exFAT volume could be found. Use the `recover` command "
                "(file carving) instead; it works without a file system.")
        numbered = list(enumerate(vols, 1))
        if a.volume:
            numbered = [(n, v) for n, v in numbered if n == a.volume]
            if not numbered:
                raise RecoveryError("There is no volume number %d. Run `list` to see them." % a.volume)
        for n, v in numbered:
            print("Volume %d: %s" % (n, v.summary()))
        for n, v in numbered:
            if a.cmd == "list":
                _list_volume(n, v, a)
            else:
                _restore_one(n, v, a, len(numbered) > 1)
    finally:
        r.close()
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(
        prog="freerecover",
        description="FreeRecover %s - free file recovery for flash disks (read-only)." % __version__)
    sub = p.add_subparsers(dest="cmd", required=True)

    rp = sub.add_parser("recover", help="carve files out of a disk image or raw device")
    rp.add_argument("source", help="image file, or device (/dev/sdb, \\\\.\\E:)")
    rp.add_argument("-o", "--output", default="recovered", help="output folder (use another drive!)")
    rp.add_argument("-t", "--types", help="comma-separated: jpg,png,gif,pdf,zip (default: all)")
    rp.add_argument("--align", type=int, default=SECTOR,
                    help="only accept files starting at multiples of this many bytes (default 512; 1 = anywhere)")
    rp.add_argument("--min-size", type=int, default=32, help="ignore results smaller than this (bytes)")
    rp.add_argument("--size", type=int, help="source size in bytes (only if it cannot be detected)")
    rp.add_argument("--scan-only", action="store_true", help="list what could be recovered; write nothing")

    ip = sub.add_parser("image", help="copy a damaged disk to an image file (read-only on the source)")
    ip.add_argument("source")
    ip.add_argument("destination")
    ip.add_argument("--size", type=int)

    lp = sub.add_parser("list", help="list files and folders the file system still knows about (FAT/exFAT)")
    rs = sub.add_parser("restore", help="restore files WITH original names, folders and dates (FAT/exFAT)")
    for sp in (lp, rs):
        sp.add_argument("source", help="image file, or device")
        sp.add_argument("--deleted", action="store_true", help="include deleted files")
        sp.add_argument("--deep", action="store_true",
                        help="also scan the whole data area for lost folders (slower)")
        sp.add_argument("--volume", type=int, help="only this volume number")
        sp.add_argument("--scan-mb", type=int, default=512,
                        help="how far into the disk to search for volumes if needed (default 512)")
        sp.add_argument("--find-volumes", action="store_true",
                        help="always search for volumes (use when the partition table is damaged)")
        sp.add_argument("--size", type=int, help="source size in bytes (only if it cannot be detected)")
    rs.add_argument("-o", "--output", default="restored", help="output folder (use another drive!)")

    a = p.parse_args(argv)
    try:
        if a.cmd in ("list", "restore"):
            return cmd_fs(a)
        if a.cmd == "image":
            bad = make_image(a.source, a.destination, a.size, quiet=False)
            print("Image written to %s" % a.destination)
            if bad:
                print("Warning: %d unreadable sector(s) were filled with zeros." % bad)
            return 0

        hits, results = recover(a.source, a.output, a.types, a.align, a.min_size,
                                a.size, a.scan_only, quiet=False)
        by_type = {}
        for x in results:
            by_type[x["type"]] = by_type.get(x["type"], 0) + 1
        if a.scan_only:
            for x in results:
                print("%-5s offset %-14d size %d bytes" % (x["type"], x["offset"], x["size"]))
        print("\nFound %d file(s): %s" % (
            len(results), ", ".join("%d %s" % (v, k) for k, v in sorted(by_type.items())) or "none"))
        if not a.scan_only and results:
            print("Saved in: %s   (details in recovery_report.csv)" % os.path.abspath(a.output))
        return 0
    except (RecoveryError, fatfs.FsError) as e:
        print("Error: %s" % e, file=sys.stderr)
    except PermissionError:
        print("Error: permission denied. Reading a raw drive needs Administrator (Windows) or sudo (Linux).",
              file=sys.stderr)
    except FileNotFoundError as e:
        print("Error: %s" % e, file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
