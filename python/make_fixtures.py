#!/usr/bin/env python3
"""Rebuild the test images in testdata/ using REAL formatting tools.

Needs: dosfstools (mkfs.vfat), mtools (mcopy/mmd/mdel), and for exFAT also
exfatprogs + exfat-fuse and root (loop device + mount). Only needed if you want
to regenerate the fixtures; the tests themselves use the stored .gz images.

    sudo python3 make_fixtures.py
"""
import gzip
import os
import shutil
import subprocess
import tempfile

from fixture_manifest import DELETED, EXFAT_ONLY, LIVE, content

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "testdata")
ENV = dict(os.environ, MTOOLS_SKIP_CHECK="1")


def sh(*args, **kw):
    subprocess.run(args, check=True, capture_output=True, env=ENV, **kw)


def compress(img, name):
    os.makedirs(OUT, exist_ok=True)
    with open(img, "rb") as f, gzip.open(os.path.join(OUT, name + ".img.gz"), "wb", 9) as g:
        shutil.copyfileobj(f, g)


def build_fat(name, size, mkfs_args):
    tmp = tempfile.mkdtemp()
    img = os.path.join(tmp, name + ".img")
    with open(img, "wb") as f:
        f.truncate(size)
    sh("mkfs.vfat", *mkfs_args, "-n", "FIXTURE", img)

    def put(rel, data):
        p = os.path.join(tmp, "payload")
        with open(p, "wb") as f:
            f.write(data)
        sh("mcopy", "-i", img, p, "::/" + rel)

    sh("mmd", "-i", img, "::/Docs", "::/Docs/Sub", "::/Holiday Photos", "::/Frag")
    for rel, n in LIVE.items():
        if rel.startswith("Frag/"):
            continue
        put(rel, content(rel, n))
    # Fragmenting a file: fill, free a hole, then write a file bigger than the hole.
    put("Frag/Filler1.bin", content("Frag/Filler1.bin", 10000))
    put("Frag/Second.bin", content("Frag/Second.bin", LIVE["Frag/Second.bin"]))
    sh("mdel", "-i", img, "::/Frag/Filler1.bin")
    if "32" in name:                       # forget the "next free cluster" hint so the hole is reused
        with open(img, "r+b") as f:
            for sector in (1, 7):
                f.seek(sector * 512 + 492)
                f.write(b"\xff\xff\xff\xff")
    put("Frag/Big file.bin", content("Frag/Big file.bin", LIVE["Frag/Big file.bin"]))
    for rel, n in DELETED.items():              # delete last so nothing reuses them
        put(rel, content(rel, n))
    for rel in DELETED:
        sh("mdel", "-i", img, "::/" + rel)
    compress(img, name)
    shutil.rmtree(tmp)


def build_exfat(name, size):
    tmp = tempfile.mkdtemp()
    img = os.path.join(tmp, name + ".img")
    mnt = os.path.join(tmp, "mnt")
    os.makedirs(mnt)
    with open(img, "wb") as f:
        f.truncate(size)
    sh("mkfs.exfat", "-L", "FIXTURE", img)
    loop = subprocess.run(["losetup", "-f", "--show", img], check=True,
                          capture_output=True, text=True).stdout.strip()
    try:
        sh("mount.exfat-fuse", loop, mnt)
        files = dict(LIVE)
        files.update(EXFAT_ONLY)

        def w(rel, data, mode="wb"):
            p = os.path.join(mnt, rel)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, mode) as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())

        for rel, n in files.items():
            if not rel.startswith("Frag/"):
                w(rel, content(rel, n))
        # Interleave appends to two files so both end up fragmented.
        big, second = content("Frag/Big file.bin", LIVE["Frag/Big file.bin"]), content("Frag/Second.bin", LIVE["Frag/Second.bin"])
        step = 6000
        w("Frag/Big file.bin", b"")
        w("Frag/Second.bin", b"")
        for i in range(0, len(big), step):
            w("Frag/Big file.bin", big[i:i + step], "ab")
            w("Frag/Second.bin", second[i:i + step], "ab")
        for rel, n in DELETED.items():
            w(rel, content(rel, n))
        for rel in DELETED:
            os.remove(os.path.join(mnt, rel))
        sh("sync")
    finally:
        subprocess.run(["umount", mnt], capture_output=True)
        subprocess.run(["losetup", "-d", loop], capture_output=True)
    compress(img, name)
    shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    build_fat("fat12", 1440 * 1024, ["-F", "12"])
    build_fat("fat16", 16 * 1024 * 1024, ["-F", "16"])
    build_fat("fat32", 35 * 1024 * 1024, ["-F", "32", "-s", "1"])
    build_exfat("exfat", 16 * 1024 * 1024)
    for f in sorted(os.listdir(OUT)):
        print(f, os.path.getsize(os.path.join(OUT, f)), "bytes")
