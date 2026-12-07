#!/usr/bin/env python3
"""Build testdata/ext4.img.gz, ext3.img.gz, ext4-inline.img.gz, ext4-debugfs.img.gz and ext4-expected.json with the REAL tools.

Needs root, e2fsprogs (mke2fs, debugfs) and a kernel that can loop-mount ext4. Run from the repository root:
    sudo python3 python/make_ext4_fixture.py

Files are created and deleted THROUGH THE KERNEL (mount, rm, sync), so a deleted file looks exactly
as it does on a real disk: the inode wiped, the folder entry merged into its neighbour, the old inode
only in the journal. `sync` between steps puts each stage in its own journal transaction, like time
passing on a real disk. Expected contents are SHA-256 hashes taken BEFORE deleting, so the tests do
not depend on any parser.

ext4.img      4 KB blocks, 3 block groups (backup superblock in group 1), extents, hashed folder (300 files), fragmented files, a sparse
              file, a deleted folder tree, a deleted file whose name was wiped, and a deleted file whose
              space was reused (disk filled up) next to one whose space was not.
ext3.img      1 KB blocks, block maps (single and double indirect), deleted files.
ext4-inline.img  inline data: tiny files and folders kept inside the inode.
ext4-debugfs.img  deleted the OLD way (name left in the folder's slack space, dead inode keeps its extents).
"""
import gzip, hashlib, json, os, shutil, subprocess, sys, tempfile

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'testdata')


def sh(*a, **k):
    return subprocess.run(a, check=True, capture_output=True, text=True, **k).stdout


def content(name, size, head=b''):
    """Deterministic, position-numbered content: a reordered or shifted block is detectable."""
    out, i = bytearray(head), 0
    while len(out) < size:
        out += f'{name}:{i:08d}\n'.encode()
        i += 1
    return bytes(out[:size])


class Disk:
    def __init__(self, name, size_mb, mkfs):
        self.name = name
        self.tmp = tempfile.mkdtemp(prefix='yoext-')
        self.img = os.path.join(self.tmp, name)
        self.mnt = os.path.join(self.tmp, 'mnt')
        os.mkdir(self.mnt)
        with open(self.img, 'wb') as f:
            f.truncate(size_mb * 1024 * 1024)
        sh(*mkfs, self.img)
        sh('mount', '-o', 'loop', self.img, self.mnt)
        self.live, self.deleted = {}, {}

    def p(self, rel):
        return os.path.join(self.mnt, rel)

    def write(self, rel, data, mtime=None):
        path = self.p(rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(data)
        if mtime:
            os.utime(path, (mtime, mtime))
        st = os.stat(path)
        self.live[rel] = {'size': len(data), 'mtime': int(st.st_mtime), 'sha256': hashlib.sha256(data).hexdigest()}

    def sync(self):
        os.sync()

    def delete(self, rel, intact=True):
        info = self.live.pop(rel)
        info['intact'] = intact
        self.deleted[rel] = info
        os.remove(self.p(rel))

    def delete_tree(self, rel):
        for k in [k for k in self.live if k.startswith(rel + '/')]:
            info = self.live.pop(k)
            info['intact'] = True
            self.deleted[k] = info
        shutil.rmtree(self.p(rel))

    def finish(self, after_umount=None):
        os.sync()
        sh('umount', self.mnt)
        if after_umount:
            after_umount(self)
        sh('e2fsck', '-fn', self.img)                   # the image must be a healthy ext file system
        with open(self.img, 'rb') as f, gzip.open(os.path.join(OUT, self.name + '.gz'), 'wb', 9) as g:
            shutil.copyfileobj(f, g)
        return {'live': self.live, 'deleted': self.deleted}


def build_ext4():
    d = Disk('ext4.img', 24, ['mke2fs', '-q', '-F', '-t', 'ext4', '-b', '4096', '-g', '2048', '-L', 'YoExt4', '-J', 'size=4'])
    t0 = 1_700_000_000
    d.write('readme.txt', content('readme', 100), t0)
    d.write('docs/empty.txt', b'', t0 + 1)
    d.write('docs/work/report.docx', content('report', 30000, b'PK\x03\x04'), t0 + 2)
    d.write('docs/work/notes ünï.txt', content('notes', 3000), t0 + 3)
    d.write('photos/img_0001.jpg', content('img1', 150000, b'\xff\xd8\xff\xe0'), t0 + 4)
    d.write('photos/img_0002.jpg', content('img2', 40000, b'\xff\xd8\xff\xe0'), t0 + 5)
    sparse = bytearray(2 * 1024 * 1024)
    sparse[:4000] = content('sparse-head', 4000)
    sparse[1024 * 1024:1024 * 1024 + 5000] = content('sparse-mid', 5000)
    path = d.p('docs/sparse.bin')
    with open(path, 'wb') as f:
        f.write(sparse[:4000])
        f.seek(1024 * 1024)
        f.write(sparse[1024 * 1024:1024 * 1024 + 5000])
        f.truncate(len(sparse))
    d.live['docs/sparse.bin'] = {'size': len(sparse), 'mtime': int(os.stat(path).st_mtime), 'sha256': hashlib.sha256(bytes(sparse)).hexdigest()}
    for i in range(300):                                 # enough entries to make the folder a hashed tree
        d.write(f'many/f{i:04d}.txt', content(f'many{i}', 20 + i), t0 + 10)
    # three interleaved appends -> fragmented extents
    parts = {k: bytearray() for k in 'ABC'}
    files = {k: open(d.p(f'frag/frag{k}.bin'), 'ab') if os.makedirs(d.p('frag'), exist_ok=True) is None else None for k in 'ABC'}
    for r in range(12):
        for k in 'ABC':
            chunk = content(f'frag{k}-{r}', 20000)
            files[k].write(chunk)
            files[k].flush()
            os.fsync(files[k].fileno())
            parts[k] += chunk
    for k in 'ABC':
        files[k].close()
        data = bytes(parts[k])
        d.live[f'frag/frag{k}.bin'] = {'size': len(data), 'mtime': int(os.stat(d.p(f'frag/frag{k}.bin')).st_mtime), 'sha256': hashlib.sha256(data).hexdigest()}
    d.write('docs/work/budget.xlsx', content('budget', 60000, b'PK\x03\x04'), t0 + 20)
    d.write('photos/img_0003.jpg', content('img3', 90000, b'\xff\xd8\xff\xe0'), t0 + 21)
    d.write('old/2019/a.pdf', content('a-pdf', 45000, b'%PDF-1.4\n'), t0 + 22)
    d.write('old/2019/b.jpg', content('b-jpg', 25000, b'\xff\xd8\xff\xe0'), t0 + 23)
    d.write('old/c.txt', content('c-txt', 1500), t0 + 24)
    d.write('orphan_target.jpg', content('orphan', 20000, b'\xff\xd8\xff\xe0'), t0 + 25)
    d.write('victimA.bin', content('victimA', 400000), t0 + 26)
    d.write('victimB.bin', content('victimB', 400000), t0 + 27)
    d.sync()                                             # everything above is now in an earlier journal transaction

    # Only victimA is deleted before the disk is filled, so only ITS space gets reused. Everything else is
    # deleted afterwards, while its blocks are still allocated to it during the fill, so they stay intact.
    d.delete('victimA.bin', intact=False)
    d.sync()
    filler = d.p('filler.bin')
    with open(filler, 'wb') as f:                        # fill the disk completely (root may use the reserved blocks too)
        try:
            blob = b'FILLER-' * 4096
            while True:
                f.write(blob)
                f.flush()
        except OSError:
            pass
    d.sync()
    for rel in ['docs/work/budget.xlsx', 'photos/img_0003.jpg', 'frag/fragC.bin', 'many/f0007.txt', 'many/f0100.txt', 'orphan_target.jpg', 'victimB.bin']:
        d.delete(rel)
    d.delete_tree('old')
    d.sync()
    out = d.finish()
    out['orphan'] = out['deleted'].pop('orphan_target.jpg')
    out['orphan']['name_bytes'] = 'orphan_target.jpg'
    return out


def build_ext3():
    d = Disk('ext3.img', 8, ['mke2fs', '-q', '-F', '-t', 'ext3', '-b', '1024', '-L', 'YoExt3', '-J', 'size=1'])
    t0 = 1_650_000_000
    d.write('a.txt', content('a', 300), t0)
    d.write('big/medium.bin', content('medium', 200000), t0 + 1)       # single indirect
    d.write('big/large.bin', content('large', 700000), t0 + 2)         # double indirect
    d.write('big/gone.bin', content('gone', 500000), t0 + 3)
    d.write('gone_small.txt', content('gone-small', 900), t0 + 4)
    d.sync()
    d.delete('big/gone.bin')
    d.delete('gone_small.txt')
    d.sync()
    return d.finish()


def build_inline():
    d = Disk('ext4-inline.img', 12, ['mke2fs', '-q', '-F', '-t', 'ext4', '-O', 'inline_data', '-b', '4096', '-L', 'YoInline', '-J', 'size=4'])
    t0 = 1_680_000_000
    d.write('tiny.txt', b'twenty bytes of text', t0)
    d.write('sixty.txt', content('sixty', 60), t0 + 1)
    d.write('small100.txt', content('s100', 100), t0 + 2)
    d.write('normal150.txt', content('n150', 3000), t0 + 3)
    d.write('sub/inner.txt', b'inside an inline folder', t0 + 4)
    d.write('sub/deeper/x.txt', content('x', 50), t0 + 5)
    d.write('sub/gone.txt', content('gone', 80), t0 + 6)
    d.sync()
    d.delete('sub/gone.txt')
    d.sync()
    return d.finish()


def build_debugfs():
    """Deleted the way older kernels and many other tools do it: `debugfs rm` removes the folder entry by
    merging it into the previous one (the old name stays in the slack space) and leaves the dead inode's
    size and extents in place. No journal is needed to get these files back."""
    d = Disk('ext4-debugfs.img', 12, ['mke2fs', '-q', '-F', '-t', 'ext4', '-b', '4096', '-L', 'YoDebugfs', '-J', 'size=4'])
    t0 = 1_690_000_000
    d.write('top.pdf', content('top', 30000, b'%PDF-1.4\n'), t0)
    d.write('docs/a.docx', content('a', 20000, b'PK\x03\x04'), t0 + 1)
    d.write('docs/b.jpg', content('b', 70000, b'\xff\xd8\xff\xe0'), t0 + 2)
    d.write('docs/c.txt', content('c', 2500), t0 + 3)
    d.write('docs/keep.txt', content('keep', 800), t0 + 4)
    gone = ['top.pdf', 'docs/b.jpg', 'docs/c.txt']

    def rm(disk):
        for rel in gone:
            sh('debugfs', '-w', '-R', f'rm /{rel}', disk.img)
    for rel in gone:
        info = d.live.pop(rel)
        info['intact'] = True
        d.deleted[rel] = info
    return d.finish(after_umount=rm)


def main():
    if os.geteuid() != 0:
        sys.exit('needs root: sudo python3 python/make_ext4_fixture.py')
    expected = {'ext4': build_ext4(), 'ext3': build_ext3(), 'inline': build_inline(), 'debugfs': build_debugfs()}
    with open(os.path.join(OUT, 'ext4-expected.json'), 'w') as f:
        json.dump(expected, f, indent=1, sort_keys=True)
    print({k: (len(v['live']), len(v['deleted'])) for k, v in expected.items()})


if __name__ == '__main__':
    main()
