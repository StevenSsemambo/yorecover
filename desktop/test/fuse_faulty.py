# A file whose reads fail with a real kernel I/O error (EIO) on chosen byte ranges, made with FUSE.
# usage: fuse_faulty.py BACKING MOUNTDIR START+LEN [START+LEN ...]
import errno, os, stat, sys
from mfusepy import FUSE, FuseOSError, Operations
backing, mnt = sys.argv[1], sys.argv[2]
BAD = [tuple(int(x) for x in a.split('+')) for a in sys.argv[3:]]
SIZE = os.path.getsize(backing)
class F(Operations):
    use_ns = True
    def getattr(self, path, fh=None):
        if path == '/': return dict(st_mode=stat.S_IFDIR | 0o755, st_nlink=2)
        if path == '/disk.img': return dict(st_mode=stat.S_IFREG | 0o444, st_nlink=1, st_size=SIZE)
        raise FuseOSError(errno.ENOENT)
    def readdir(self, path, fh): return ['.', '..', 'disk.img']
    def read(self, path, size, offset, fh):
        for pos, n in BAD:
            if offset < pos + n and offset + size > pos: raise FuseOSError(errno.EIO)
        with open(backing, 'rb') as f:
            f.seek(offset); return f.read(size)
FUSE(F(), mnt, foreground=True, nothreads=True)
