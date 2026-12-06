#!/usr/bin/env python3
"""Build testdata/ntfs.img.gz and testdata/ntfs-expected.json with REAL NTFS tools.

Needs root, ntfs-3g (mkntfs + the FUSE driver). Run from the repository root:
    sudo python3 python/make_ntfs_fixture.py

The image holds live files, a fragmented file, deleted files and folders, and a
Windows-style Recycle Bin (both $I formats, one bin that was "emptied", one folder in
the bin). The expected file contents are recorded as SHA-256 hashes, so the tests do
not depend on any parser.
"""
import gzip, hashlib, json, os, shutil, struct, subprocess, sys, tempfile, time

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'testdata')
SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
FT_EPOCH = 11644473600


def filetime(unix):
    return int((unix + FT_EPOCH) * 10_000_000)


def content(name, size):
    """Deterministic, position-numbered content, so a reordered fragment is detectable."""
    out, i = bytearray(), 0
    while len(out) < size:
        out += f'{name}:{i:08d}\n'.encode()
        i += 1
    return bytes(out[:size])


def i_file_v2(orig_path, size, unix):
    p = (orig_path + '\0').encode('utf-16-le')
    return struct.pack('<QQQI', 2, size, filetime(unix), len(p) // 2) + p


def i_file_v1(orig_path, size, unix):
    p = (orig_path + '\0').encode('utf-16-le').ljust(520, b'\0')
    return struct.pack('<QQQ', 1, size, filetime(unix)) + p


def main():
    work = tempfile.mkdtemp()
    img, mnt = os.path.join(work, 'ntfs.img'), os.path.join(work, 'mnt')
    os.mkdir(mnt)
    subprocess.run(['truncate', '-s', '12M', img], check=True)
    subprocess.run(['mkntfs', '-F', '-q', '-f', '-L', 'YOTEST', '-s', '512', '-c', '4096', img],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(['ntfs-3g', '-o', 'rw', img, mnt], check=True)
    exp = {'live': {}, 'deleted': {}, 'recycle': {}}
    T = 1710498600  # 2024-03-15 10:30:00 UTC
    try:
        def put(rel, data, kind, key=None, mtime=T):
            p = os.path.join(mnt, rel)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, 'wb') as f:
                f.write(data)
            os.utime(p, (mtime, mtime))
            exp[kind][key or rel] = {'sha256': hashlib.sha256(data).hexdigest(), 'size': len(data), 'mtime': mtime}

        # live files
        put('readme.txt', content('readme', 180), 'live')
        put('empty.txt', b'', 'live')
        put('docs/report.txt', content('report', 40000), 'live')
        put('docs/Résumé ünï.txt', content('resume', 300), 'live')
        put('photos/img1.bin', content('img1', 80000), 'live')
        put('photos/big.bin', content('big', 600000), 'live')
        # fragmented files: grow two files in alternation so their blocks interleave on disk
        def interleave(x, y, blocks=30, bs=8192):
            dx, dy = content(x, blocks * bs), content(y, blocks * bs)
            for i in range(blocks):
                for rel, d in ((x, dx), (y, dy)):
                    with open(os.path.join(mnt, rel), 'ab') as f:
                        f.write(d[i * bs:(i + 1) * bs])
                        f.flush()
                        os.fsync(f.fileno())
            for rel, d in ((x, dx), (y, dy)):
                os.utime(os.path.join(mnt, rel), (T, T))
            return dx, dy
        os.makedirs(os.path.join(mnt, 'frag'))
        dx, dy = interleave('frag/fragA.bin', 'frag/fragB.bin')
        for rel, d in (('frag/fragA.bin', dx), ('frag/fragB.bin', dy)):
            exp['live'][rel] = {'sha256': hashlib.sha256(d).hexdigest(), 'size': len(d), 'mtime': T}
        dx, dy = interleave('frag/fragC.bin', 'frag/fragD.bin')
        exp['deleted']['frag/fragC.bin'] = {'sha256': hashlib.sha256(dx).hexdigest(), 'size': len(dx), 'mtime': T}
        exp['live']['frag/fragD.bin'] = {'sha256': hashlib.sha256(dy).hexdigest(), 'size': len(dy), 'mtime': T}

        # files that will be deleted
        put('docs/old.pdf', b'%PDF-1.4\n' + content('oldpdf', 120000), 'deleted', 'docs/old.pdf')
        put('docs/tiny_deleted.txt', content('tinydel', 120), 'deleted', 'docs/tiny_deleted.txt')
        put('trash/a.bin', content('trasha', 30000), 'deleted', 'trash/a.bin')
        put('trash/inner/b.txt', content('trashb', 100), 'deleted', 'trash/inner/b.txt')

        # Recycle Bin
        rb = f'$Recycle.Bin/{SID}/'
        def bin_file(id_, ext, orig, size, ver, emptied, mtime=T + 3600):
            data = content('R' + id_, size)
            put(rb + '$R' + id_ + ext, data, 'recycle', orig)
            i = (i_file_v2 if ver == 2 else i_file_v1)(orig, size, mtime)
            with open(os.path.join(mnt, rb + '$I' + id_ + ext), 'wb') as f:
                f.write(i)
            exp['recycle'][orig].update({'id': id_ + ext, 'emptied': emptied, 'ver': ver, 'deletedAt': mtime})
        bin_file('AAA111', '.docx', r'C:\Users\Steven\Documents\thesis.docx', 50000, 2, False)
        bin_file('BBB222', '.png', r'C:\Users\Steven\Pictures\holiday photo.png', 20000, 1, False)
        bin_file('CCC333', '.xlsx', r'C:\Users\Steven\Desktop\budget 2026.xlsx', 70000, 2, True)
        bin_file('DDD444', '.txt', r'C:\Users\Steven\notes.txt', 90, 2, True)
        # a folder in the bin
        os.makedirs(os.path.join(mnt, rb + '$REEE555/sub'))
        d1, d2 = content('inner1', 25000), content('inner2', 200)
        for rel, d in (('inner1.bin', d1), ('sub/inner2.txt', d2)):
            with open(os.path.join(mnt, rb + '$REEE555/' + rel), 'wb') as f:
                f.write(d)
        exp['recycle'][r'C:\Users\Steven\Pictures\Trip'] = {
            'id': 'EEE555', 'emptied': False, 'ver': 2, 'deletedAt': T + 3600, 'isDir': True,
            'children': {'inner1.bin': hashlib.sha256(d1).hexdigest(), 'sub/inner2.txt': hashlib.sha256(d2).hexdigest()}}
        with open(os.path.join(mnt, rb + '$IEEE555'), 'wb') as f:
            f.write(i_file_v2(r'C:\Users\Steven\Pictures\Trip', 25200, T + 3600))
        subprocess.run(['sync'])

        # now delete things; the bin is "emptied" for CCC333 and DDD444
        for rel in ('docs/old.pdf', 'docs/tiny_deleted.txt', 'frag/fragC.bin'):
            os.remove(os.path.join(mnt, rel))
        shutil.rmtree(os.path.join(mnt, 'trash'))
        for id_ in ('CCC333.xlsx', 'DDD444.txt'):
            os.remove(os.path.join(mnt, rb + '$R' + id_))
            os.remove(os.path.join(mnt, rb + '$I' + id_))
    finally:
        subprocess.run(['sync'])
        subprocess.run(['umount', mnt], check=False)
        time.sleep(0.5)
    with open(img, 'rb') as f, gzip.open(os.path.join(OUT, 'ntfs.img.gz'), 'wb', 9) as g:
        shutil.copyfileobj(f, g)
    with open(os.path.join(OUT, 'ntfs-expected.json'), 'w') as f:
        json.dump(exp, f, indent=1, ensure_ascii=False, sort_keys=True)
    shutil.rmtree(work, ignore_errors=True)
    print('wrote testdata/ntfs.img.gz and testdata/ntfs-expected.json')


if __name__ == '__main__':
    sys.exit(main())
