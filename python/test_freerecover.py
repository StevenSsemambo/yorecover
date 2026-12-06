"""Tests for FreeRecover. Run:  python -m unittest -v test_freerecover

They build a fake 6 MB flash disk full of random junk, wipe the first 64 KB
(like a destroyed file table), hide known files inside it, and check that the
carver gets every one back byte-for-byte.
"""
import hashlib
import io
import os
import random
import struct
import tempfile
import unittest
import zipfile
import zlib

import freerecover as fr

SECTOR = 512


def sha(b):
    return hashlib.sha256(b).hexdigest()


def rand_bytes(rng, n):
    return rng.getrandbits(8 * n).to_bytes(n, "little")


def png_chunk(kind, data):
    crc = zlib.crc32(kind + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", crc)


def make_png(rng):
    ihdr = struct.pack(">IIBBBBB", 16, 16, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + rand_bytes(rng, 48) for _ in range(16))
    return (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr)
            + png_chunk(b"IDAT", zlib.compress(raw)) + png_chunk(b"IEND", b""))


def _stuff(raw):
    return raw.replace(b"\xff", b"\xff\x00")      # JPEG byte stuffing


def make_jpeg(rng, n=20000):
    def seg(marker, payload):
        return b"\xff" + bytes([marker]) + struct.pack(">H", len(payload) + 2) + payload
    # An EXIF thumbnail with its own FFD9 inside: the classic trap for naive carvers.
    thumb = b"\xff\xd8\xff\xe0" + rand_bytes(rng, 50) + b"\xff\xd9"
    return (b"\xff\xd8"
            + seg(0xE0, b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00")
            + seg(0xE1, b"Exif\x00\x00" + thumb)
            + seg(0xDB, b"\x00" + bytes(64))
            + seg(0xC0, b"\x08" + struct.pack(">HH", 16, 16) + b"\x01\x01\x11\x00")
            + seg(0xC4, b"\x00" + bytes(16))
            + seg(0xDA, b"\x01\x01\x00\x00\x3f\x00")
            + _stuff(rand_bytes(rng, n // 2)) + b"\xff\xd0" + _stuff(rand_bytes(rng, n // 2))
            + b"\xff\xd9")


def make_pdf(rng, incremental=False):
    body = (b"%PDF-1.4\n1 0 obj\n<< /Length 3000 >>\nstream\n" + rand_bytes(rng, 3000)
            + b"\nendstream\nendobj\n"
            b"xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 2 >>\nstartxref\n10\n%%EOF\n")
    if incremental:
        body += (b"2 0 obj\n<< /Foo /Bar >>\nendobj\n"
                 b"xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 3 >>\nstartxref\n999\n%%EOF\n")
    return body


def make_gif():
    return bytes.fromhex(
        "47494638396101000100800000" "000000ffffff"
        "21f9040100000000" "2c00000000010001000002024401" "00" "3b")


def make_zip(rng, kind):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        if kind == "docx":
            z.writestr("[Content_Types].xml", "<Types/>")
            z.writestr("word/document.xml", "<w:document>" + "hello " * 300 + "</w:document>")
        elif kind == "xlsx":
            z.writestr("[Content_Types].xml", "<Types/>")
            z.writestr("xl/workbook.xml", "<workbook>" + "cell " * 300 + "</workbook>")
        else:
            z.writestr("notes.txt", "plain zip " * 200)
        z.writestr("blob.bin", rand_bytes(rng, 5000))
    return buf.getvalue()


class CarverTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        rng = random.Random(1234)
        size = 6 * 1024 * 1024
        img = bytearray(rand_bytes(rng, size))
        img[:65536] = bytes(65536)                 # "formatted": file table gone
        cls.expected, cursor = [], [65536]

        def place(data, ext):
            off = cursor[0]
            img[off:off + len(data)] = data
            cls.expected.append((off, ext, data))
            end = off + len(data)
            cursor[0] = end + (-end % SECTOR) + SECTOR * rng.randrange(1, 20)

        place(make_jpeg(rng), "jpg")
        place(make_png(rng), "png")
        place(make_gif(), "gif")
        place(make_pdf(rng), "pdf")
        place(make_pdf(rng, incremental=True), "pdf")
        place(make_zip(rng, "docx"), "docx")
        place(make_zip(rng, "xlsx"), "xlsx")
        place(make_zip(rng, "zip"), "zip")
        place(make_jpeg(rng, 90000), "jpg")

        # A fake JPEG header followed by garbage: must NOT be recovered.
        cls.junk_off = cursor[0]
        img[cls.junk_off:cls.junk_off + 8] = b"\xff\xd8\xff\xe0\x00\x10JF"

        cls.img_bytes = bytes(img)
        cls.imgpath = os.path.join(cls.tmp.name, "disk.img")
        with open(cls.imgpath, "wb") as f:
            f.write(cls.img_bytes)
        cls.out = os.path.join(cls.tmp.name, "out")
        cls.hits, cls.results = fr.recover(cls.imgpath, cls.out)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_every_file_recovered_byte_exact(self):
        by_off = {x["offset"]: x for x in self.results}
        for off, ext, data in self.expected:
            self.assertIn(off, by_off, "nothing recovered at offset %d (%s)" % (off, ext))
            x = by_off[off]
            self.assertEqual(x["type"], ext)
            with open(x["path"], "rb") as f:
                self.assertEqual(sha(f.read()), sha(data), "content differs for %s at %d" % (ext, off))

    def test_no_false_positives(self):
        self.assertEqual(len(self.results), len(self.expected))
        self.assertNotIn(self.junk_off, [x["offset"] for x in self.results])

    def test_report_written(self):
        self.assertTrue(os.path.exists(os.path.join(self.out, "recovery_report.csv")))

    def test_scan_only_writes_nothing(self):
        out = os.path.join(self.tmp.name, "scan_only_out")
        _, results = fr.recover(self.imgpath, out, scan_only=True)
        self.assertEqual(len(results), len(self.expected))
        self.assertFalse(os.path.exists(out))

    def test_type_filter(self):
        out = os.path.join(self.tmp.name, "pdf_only")
        _, results = fr.recover(self.imgpath, out, type_names="pdf")
        self.assertEqual({x["type"] for x in results}, {"pdf"})
        self.assertEqual(len(results), 2)

    def test_unaligned_files_need_align_1(self):
        rng = random.Random(7)
        jpg = make_jpeg(rng)
        img = bytearray(rand_bytes(rng, 200000))
        img[1000:1000 + len(jpg)] = jpg            # 1000 is not a multiple of 512
        path = os.path.join(self.tmp.name, "odd.img")
        with open(path, "wb") as f:
            f.write(img)
        _, none = fr.recover(path, os.path.join(self.tmp.name, "odd1"))
        self.assertEqual(len(none), 0)
        _, found = fr.recover(path, os.path.join(self.tmp.name, "odd2"), align=1)
        self.assertEqual(len(found), 1)
        with open(found[0]["path"], "rb") as f:
            self.assertEqual(f.read(), jpg)

    def test_sector_reader_matches_plain_reads(self):
        rng = random.Random(99)
        r = fr.SectorReader(self.imgpath)
        try:
            for _ in range(300):
                off = rng.randrange(0, len(self.img_bytes) - 1)
                n = rng.choice([1, 4, 100, 511, 513, 4096, 300000, 2000000])
                r.seek(off)
                self.assertEqual(r.read(n), self.img_bytes[off:off + n])
        finally:
            r.close()

    def test_image_command_makes_exact_copy(self):
        dest = os.path.join(self.tmp.name, "copy.img")
        bad = fr.make_image(self.imgpath, dest)
        self.assertEqual(bad, 0)
        with open(dest, "rb") as f:
            self.assertEqual(sha(f.read()), sha(self.img_bytes))

    def test_refuses_same_file_for_image(self):
        with self.assertRaises(fr.RecoveryError):
            fr.make_image(self.imgpath, self.imgpath)

    def test_unknown_type_rejected(self):
        with self.assertRaises(fr.RecoveryError):
            fr.recover(self.imgpath, os.path.join(self.tmp.name, "x"), type_names="mp9")


if __name__ == "__main__":
    unittest.main()
