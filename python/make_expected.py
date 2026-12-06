#!/usr/bin/env python3
"""Writes testdata/expected.json (hashes of every fixture file) and testdata/carve.img.gz
(a small image for the carving tests). The JavaScript port is tested against these."""
import gzip, hashlib, json, os, random, sys
import freerecover as fr
import test_freerecover as t
from fixture_manifest import FIXTURES, deleted_files, fragmented, live_files

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "testdata")
sha = lambda b: hashlib.sha256(b).hexdigest()

def carve_image():
    rng = random.Random(77)
    img = bytearray(1536 * 1024)                       # zeros: gaps compress to nothing
    expected, cursor = [], [65536]
    def place(data, ext):
        off = cursor[0]
        img[off:off + len(data)] = data
        expected.append({"offset": off, "ext": ext, "size": len(data), "sha256": sha(data)})
        end = off + len(data)
        cursor[0] = end + (-end % 512) + 512 * rng.randrange(1, 6)
    place(t.make_jpeg(rng, 12000), "jpg")
    place(t.make_png(rng), "png")
    place(t.make_gif(), "gif")
    place(t.make_pdf(rng), "pdf")
    place(t.make_pdf(rng, incremental=True), "pdf")
    place(t.make_zip(rng, "docx"), "docx")
    place(t.make_zip(rng, "xlsx"), "xlsx")
    place(t.make_zip(rng, "zip"), "zip")
    place(t.make_jpeg(rng, 30000), "jpg")
    junk = []
    off = cursor[0]                                    # fake JPEG header + garbage
    img[off:off + 600] = b"\xff\xd8\xff\xe0\x00\x10JF" + t.rand_bytes(rng, 592)
    junk.append(off)
    off += 1024                                        # fake zip header, no end record
    img[off:off + 40] = b"PK\x03\x04\x14\x00\x00\x00\x08\x00" + bytes(16) + b"\x05\x00\x00\x00hello" + b"\x00" * 5
    junk.append(off)
    return bytes(img), expected, junk

img, carve, junk = carve_image()
with gzip.open(os.path.join(OUT, "carve.img.gz"), "wb", 9) as f:
    f.write(img)

exp = {"carve": {"files": carve, "junkOffsets": junk}, "fs": {}}
for fs in FIXTURES:
    exp["fs"][fs] = {
        "live": {k: {"size": len(v), "sha256": sha(v)} for k, v in live_files(fs).items()},
        "deleted": {k: {"size": len(v), "sha256": sha(v)} for k, v in deleted_files().items()},
        "fragmented": sorted(fragmented(fs)),
    }
with open(os.path.join(OUT, "expected.json"), "w") as f:
    json.dump(exp, f, indent=1, ensure_ascii=False)

# sanity: the Python carver agrees with the expected list
import tempfile
p = os.path.join(tempfile.mkdtemp(), "c.img"); open(p, "wb").write(img)
_, res = fr.recover(p, tempfile.mkdtemp())
assert [(r["offset"], r["type"], r["size"]) for r in res] == [(c["offset"], c["ext"], c["size"]) for c in carve], res
print("carve.img.gz + expected.json OK:", len(carve), "carved files,", len(junk), "junk headers")
