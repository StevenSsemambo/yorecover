"""Tests for the FAT/exFAT reader (Phase 2). Run:  python -m unittest -v test_fatfs

The images in testdata/ were created with REAL formatting tools (mkfs.vfat +
mtools, mkfs.exfat + the exFAT driver), see make_fixtures.py. Each test makes a
copy and damages it the way real flash disks get damaged.
"""
import contextlib
import gzip
import io
import os
import random
import shutil
import struct
import tempfile
import unittest

import fatfs
import freerecover as fr
from fixture_manifest import FIXTURES, deleted_files, fragmented, live_files

HERE = os.path.dirname(os.path.abspath(__file__))
KIND = {"fat12": "FAT12", "fat16": "FAT16", "fat32": "FAT32", "exfat": "exFAT"}
TMP = None
IMAGES = {}
_counter = [0]


def setUpModule():
    global TMP
    TMP = tempfile.mkdtemp(prefix="fatfs_tests_")
    for name in FIXTURES:
        path = os.path.join(TMP, name + ".img")
        with gzip.open(os.path.join(HERE, "..", "testdata", name + ".img.gz"), "rb") as g, open(path, "wb") as f:
            shutil.copyfileobj(g, f)
        IMAGES[name] = path


def tearDownModule():
    shutil.rmtree(TMP, ignore_errors=True)


def work_copy(name):
    _counter[0] += 1
    p = os.path.join(TMP, "work_%d.img" % _counter[0])
    shutil.copy(IMAGES[name], p)
    return p


def open_vols(path, **kw):
    r = fr.SectorReader(path)
    return r, fatfs.find_volumes(r, **kw)


def restore(path, deleted=True, deep=False, index=0, **kw):
    """-> (volume, results, {relative/path: bytes})"""
    out = tempfile.mkdtemp(dir=TMP)
    r, vols = open_vols(path, **kw)
    try:
        assert vols, "no volume found"
        vol = vols[index]
        results = fatfs.restore_volume(vol, out, include_deleted=deleted, deep=deep)
    finally:
        r.close()
    files = {}
    for root, _, names in os.walk(out):
        for n in names:
            p = os.path.join(root, n)
            with open(p, "rb") as f:
                files[os.path.relpath(p, out).replace(os.sep, "/")] = f.read()
    return vol, results, files, out


def zero(path, offset, length):
    with open(path, "r+b") as f:
        f.seek(offset)
        f.write(bytes(length))


def wipe_fat(path):
    r, vols = open_vols(path)
    v = vols[0]
    r.close()
    if v.kind == "exFAT":
        n = v.bpb["fat_len"] * v.bps * v.bpb["nfats"]
    else:
        n = v.fat_bytes * v.bpb["nfats"]
    zero(path, v.fat_start, n)


def quick_format(path):
    """Roughly what a quick format does: new empty FAT and root folder; the rest of the disk is left alone."""
    r, vols = open_vols(path)
    v = vols[0]
    roots = []
    if v.fat32:
        roots = [(v.cluster_offset(c), v.cluster_size) for c in v.follow_chain(v.root_cluster, 10000)[0]]
    else:
        roots = [(v.root_start, v.root_bytes)]
    r.close()
    wipe_fat(path)
    for off, n in roots:
        zero(path, off, n)


class RestoreTests(unittest.TestCase):
    def test_fixtures_really_are_fragmented(self):
        for fs in FIXTURES:
            with self.subTest(fs=fs):
                r, vols = open_vols(IMAGES[fs])
                try:
                    v = vols[0]
                    for path in fragmented(fs):
                        ent = [e for e in v.walk(include_deleted=False) if e.path == path][0]
                        chain, ok = v.follow_chain(ent.cluster, (ent.size + v.cluster_size - 1) // v.cluster_size)
                        self.assertTrue(ok)
                        self.assertTrue(any(b != a + 1 for a, b in zip(chain, chain[1:])),
                                        "%s fixture: %s is not fragmented" % (fs, path))
                finally:
                    r.close()

    def test_normal_restore_is_byte_exact_with_original_names(self):
        for fs in FIXTURES:
            with self.subTest(fs=fs):
                vol, results, files, _ = restore(IMAGES[fs])
                self.assertEqual(vol.kind, KIND[fs])
                for path, data in live_files(fs).items():
                    self.assertIn(path, files, "missing " + path)
                    self.assertEqual(files[path], data, "content differs: " + path)
                deleted = {k: v for k, v in files.items() if k.startswith("_deleted/")}
                self.assertEqual(len(files), len(live_files(fs)) + 2)
                self.assertEqual(deleted.get("_deleted/To be deleted.xlsx"), deleted_files()["To be deleted.xlsx"])
                gone = [v for k, v in deleted.items() if k.startswith("_deleted/Docs/")]
                self.assertEqual(gone, [deleted_files()["Docs/gone.txt"]])

    def test_statuses(self):
        for fs in FIXTURES:
            with self.subTest(fs=fs):
                _, results, _, _ = restore(IMAGES[fs])
                for x in results:
                    if x["deleted"]:
                        self.assertTrue(x["status"].startswith("deleted"), x)
                    else:
                        self.assertEqual(x["status"], "ok", x)

    def test_deleted_files_only_with_flag(self):
        for fs in FIXTURES:
            with self.subTest(fs=fs):
                _, _, files, _ = restore(IMAGES[fs], deleted=False)
                self.assertEqual(set(files), set(live_files(fs)))

    def test_modification_dates_restored(self):
        _, _, _, out = restore(IMAGES["fat32"])
        year = __import__("datetime").datetime.fromtimestamp(os.path.getmtime(os.path.join(out, "README.TXT"))).year
        self.assertGreaterEqual(year, 2024)

    def test_force_scan_does_not_duplicate_volumes(self):
        for fs in FIXTURES:
            with self.subTest(fs=fs):
                r, vols = open_vols(IMAGES[fs], force_scan=True)
                r.close()
                self.assertEqual(len(vols), 1)


class DamageTests(unittest.TestCase):
    def test_destroyed_boot_sector_uses_backup_copy(self):
        for fs in ("fat32", "exfat"):
            with self.subTest(fs=fs):
                p = work_copy(fs)
                zero(p, 0, 512)
                vol, _, files, _ = restore(p)
                self.assertIn("backup", vol.note)
                for path, data in live_files(fs).items():
                    self.assertEqual(files.get(path), data, path)

    def test_destroyed_boot_sector_without_backup_finds_nothing_but_does_not_crash(self):
        for fs in ("fat12", "fat16"):
            with self.subTest(fs=fs):
                p = work_copy(fs)
                zero(p, 0, 512)
                r, vols = open_vols(p)
                r.close()
                self.assertEqual(vols, [])

    def test_wiped_fat_contiguous_files_survive_fragmented_are_flagged(self):
        for fs in FIXTURES:
            with self.subTest(fs=fs):
                p = work_copy(fs)
                wipe_fat(p)
                _, results, files, _ = restore(p)
                for path, data in live_files(fs).items():
                    if path in fragmented(fs):
                        status = [x["status"] for x in results if x["path"] == path][0]
                        self.assertIn("guess", status)
                    else:
                        self.assertEqual(files.get(path), data, path)

    def test_quick_format_folders_are_found_and_files_inside_recovered(self):
        for fs in ("fat12", "fat16", "fat32"):
            with self.subTest(fs=fs):
                p = work_copy(fs)
                quick_format(p)
                r, vols = open_vols(p)
                r.close()
                self.assertEqual(len(vols), 1)
                _, _, files, _ = restore(p)
                by_content = {v: k for k, v in files.items()}
                expect = live_files(fs)
                for path in ("Docs/Long Document Name here.docx", "Docs/Sub/Ssemambo Okuyiga.pdf",
                             "Holiday Photos/IMG_0001.JPG", "Frag/Second.bin"):
                    self.assertIn(expect[path], by_content, "not recovered: " + path)
                    self.assertTrue(by_content[expect[path]].startswith("_lost/folder_"), by_content[expect[path]])
                # the file that lived directly in the wiped root folder is really gone
                self.assertNotIn(expect["README.TXT"], by_content)

    def test_files_inside_folders_keep_their_names_after_quick_format(self):
        p = work_copy("fat32")
        quick_format(p)
        _, _, files, _ = restore(p)
        self.assertTrue(any(k.endswith("/Long Document Name here.docx") for k in files), sorted(files))
        self.assertTrue(any(k.endswith("/Sub/Ssemambo Okuyiga.pdf") for k in files), sorted(files))


def partitioned(fs, kind):
    """The fixture placed 1 MiB into a disk with an MBR partition table."""
    with open(IMAGES[fs], "rb") as f:
        body = f.read()
    sectors = len(body) // 512
    mbr = bytearray(512)
    mbr[446 + 4] = kind
    struct.pack_into("<II", mbr, 446 + 8, 2048, sectors)
    mbr[510:512] = b"\x55\xaa"
    _counter[0] += 1
    p = os.path.join(TMP, "part_%d.img" % _counter[0])
    with open(p, "wb") as f:
        f.write(mbr + bytes(1024 * 1024 - 512) + body)
    return p


class PartitionTests(unittest.TestCase):
    def check(self, fs, p, expect_note=None):
        vol, _, files, _ = restore(p)
        self.assertEqual(vol.start, 1024 * 1024)
        if expect_note:
            self.assertIn(expect_note, vol.note)
        for path, data in live_files(fs).items():
            self.assertEqual(files.get(path), data, path)

    def test_volume_inside_partition(self):
        for fs, t in (("fat32", 0x0C), ("fat16", 0x06), ("exfat", 0x07)):
            with self.subTest(fs=fs):
                self.check(fs, partitioned(fs, t))

    def test_partition_table_destroyed_volume_still_found(self):
        for fs, t in (("fat32", 0x0C), ("fat16", 0x06), ("exfat", 0x07)):
            with self.subTest(fs=fs):
                p = partitioned(fs, t)
                zero(p, 0, 512)
                self.check(fs, p)

    def test_partition_table_and_boot_sector_both_destroyed(self):
        for fs, t in (("fat32", 0x0C), ("exfat", 0x07)):
            with self.subTest(fs=fs):
                p = partitioned(fs, t)
                zero(p, 0, 512)
                zero(p, 1024 * 1024, 512)
                self.check(fs, p, expect_note="backup")


# ---------------------------------------------------------------------------
# Parser and safety unit tests (no images needed)
# ---------------------------------------------------------------------------

def short_entry(name11, attr=0x20, cluster=5, size=10, nt=0):
    e = bytearray(32)
    e[0:11] = name11
    e[11] = attr
    e[12] = nt
    struct.pack_into("<H", e, 26, cluster)
    struct.pack_into("<I", e, 28, size)
    return bytes(e)


def lfn_entries(name, name11):
    ck = fatfs.lfn_checksum(name11)
    chars = [(name + "\x00").encode("utf-16le")[i:i + 2] for i in range(0, 2 * len(name) + 2, 2)]
    while len(chars) % 13:
        chars.append(b"\xff\xff")
    n = len(chars) // 13
    out = []
    for k in range(n):
        part = chars[13 * k:13 * (k + 1)]
        e = bytearray(32)
        e[0] = (k + 1) | (0x40 if k == n - 1 else 0)
        e[1:11] = b"".join(part[0:5])
        e[11], e[13] = 0x0F, ck
        e[14:26] = b"".join(part[5:11])
        e[28:32] = b"".join(part[11:13])
        out.append(bytes(e))
    return out[::-1]


def parse(data):
    return fatfs.parse_fat_dir(data, False, lambda c: 2 <= c < 1000)


class ParserTests(unittest.TestCase):
    NAME11 = b"LONGFI~1TXT"

    def test_long_name(self):
        name = "A fairly long file name with spaces \u014b.txt"
        data = b"".join(lfn_entries(name, self.NAME11)) + short_entry(self.NAME11)
        out = parse(data)
        self.assertEqual([e.name for e in out], [name])
        self.assertFalse(out[0].deleted)

    def test_deleted_long_name_is_still_recovered(self):
        name = "Important contract final.docx"
        raw = list(lfn_entries(name, self.NAME11)) + [short_entry(self.NAME11)]
        data = b"".join(bytes([0xE5]) + e[1:] for e in raw)
        out = parse(data)
        self.assertEqual([(e.name, e.deleted) for e in out], [(name, True)])

    def test_wrong_checksum_falls_back_to_short_name(self):
        data = b"".join(lfn_entries("Other name.txt", b"DIFFERENTTXT")) + short_entry(self.NAME11)
        self.assertEqual([e.name for e in parse(data)], ["LONGFI~1.TXT"])

    def test_deleted_short_name_loses_first_letter(self):
        e = bytearray(short_entry(b"REPORT  TXT"))
        e[0] = 0xE5
        out = parse(bytes(e))
        self.assertEqual([(x.name, x.deleted) for x in out], [("_EPORT.TXT", True)])

    def test_garbage_is_not_mistaken_for_entries(self):
        rng = random.Random(5)
        junk = rng.getrandbits(8 * 4096).to_bytes(4096, "little")
        self.assertLessEqual(len(parse(junk)), 3)

    def test_random_sectors_are_not_boot_sectors(self):
        rng = random.Random(9)
        for _ in range(3000):
            s = bytearray(rng.getrandbits(8 * 512).to_bytes(512, "little"))
            s[510:512] = b"\x55\xaa"
            self.assertIsNone(fatfs.parse_boot(bytes(s)))


class FakeVolume:
    def __init__(self, entries, data=b"hello"):
        self.entries, self.r = entries, io.BytesIO(data)

    def walk(self, include_deleted=True, deep=False):
        for e in self.entries:
            yield e

    def file_runs(self, ent):
        return [(0, 5)], "ok"


class SafetyTests(unittest.TestCase):
    def test_safe_component(self):
        sc = fatfs.safe_component
        self.assertEqual(sc(".."), "_")
        self.assertEqual(sc("."), "_")
        self.assertEqual(sc("CON"), "_CON")
        self.assertEqual(sc("a<b>:c.txt"), "a_b__c.txt")
        self.assertEqual(sc("name. "), "name")
        self.assertNotIn("/", sc("x/y"))
        self.assertNotIn("\\", sc("x\\y"))

    def test_hostile_names_cannot_escape_output_folder(self):
        out = tempfile.mkdtemp(dir=TMP)
        ents = [fatfs.Entry("../../evil/CON/x.txt", "x.txt", False, 5, 2, False, None),
                fatfs.Entry("/etc/passwd", "passwd", False, 5, 2, False, None),
                fatfs.Entry("C:\\Windows\\evil.txt", "evil.txt", False, 5, 2, True, None)]
        res = fatfs.restore_volume(FakeVolume(ents), out, include_deleted=True)
        self.assertEqual(len(res), 3)
        root = os.path.realpath(out)
        count = 0
        for r, _, names in os.walk(out):
            for n in names:
                count += 1
                self.assertTrue(os.path.realpath(os.path.join(r, n)).startswith(root + os.sep))
        self.assertEqual(count, 3)
        self.assertFalse(os.path.exists(os.path.join(os.path.dirname(out), "evil")))

    def test_duplicate_names_get_numbered(self):
        out = tempfile.mkdtemp(dir=TMP)
        ents = [fatfs.Entry("same.txt", "same.txt", False, 5, 2, False, None)] * 3
        fatfs.restore_volume(FakeVolume(ents), out)
        self.assertEqual(sorted(os.listdir(out)), ["same (2).txt", "same (3).txt", "same.txt"])


class CommandLineTests(unittest.TestCase):
    def run_cli(self, *args):
        buf, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(err):
            code = fr.main(list(args))
        return code, buf.getvalue(), err.getvalue()

    def test_list(self):
        code, out, _ = self.run_cli("list", IMAGES["fat32"], "--deleted")
        self.assertEqual(code, 0)
        self.assertIn("Long Document Name here.docx", out)
        self.assertIn("DEL ", out)
        self.assertIn("Volume 1: FAT32", out)

    def test_restore(self):
        out = os.path.join(TMP, "cli_out")
        code, text, _ = self.run_cli("restore", IMAGES["exfat"], "-o", out, "--deleted")
        self.assertEqual(code, 0)
        self.assertIn("restored 9 file(s)", text)
        self.assertTrue(os.path.exists(os.path.join(out, "restore_report.csv")))
        with open(os.path.join(out, "Docs", "Long Document Name here.docx"), "rb") as f:
            self.assertEqual(f.read(), live_files("exfat")["Docs/Long Document Name here.docx"])

    def test_no_volume_gives_friendly_error(self):
        p = os.path.join(TMP, "noise.img")
        with open(p, "wb") as f:
            f.write(random.Random(1).getrandbits(8 * 200000).to_bytes(200000, "little"))
        code, _, err = self.run_cli("restore", p, "-o", os.path.join(TMP, "noise_out"))
        self.assertEqual(code, 1)
        self.assertIn("recover", err)


if __name__ == "__main__":
    unittest.main()
