#!/usr/bin/env python3
"""Makes the sample files used by test/types2.test.js (testdata/types/). Only MP3, MKV/WebM, TIFF, AMR and RAR are needed by that test.

Real files made by real tools: ffmpeg (video, audio), ImageMagick (TIFF, BMP, WEBP), LibreOffice (.doc .xls .ppt),
Python sqlite3 and py7zr. Two kinds are built by hand from the format specification because no free encoder
or archiver is available: AMR voice recordings, RAR archives and a HEIC-shaped file. The test labels them "built from spec".

Needs: ffmpeg, imagemagick, libreoffice, pip install py7zr.   Output is committed, so CI does not need any of these.
"""
import os, shutil, sqlite3, struct, subprocess, sys, tempfile, zlib, random

OUT = os.path.join(os.path.dirname(__file__), '..', 'testdata', 'types')
os.makedirs(OUT, exist_ok=True)
tmp = tempfile.mkdtemp()


def run(*a, **kw):
    subprocess.run(a, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kw)


def ff(name, *args):
    run('ffmpeg', '-loglevel', 'error', '-y', *args, os.path.join(OUT, name))


V = ['-f', 'lavfi', '-i', 'testsrc=duration=1:size=128x96:rate=12', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1']
H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-b:a', '32k']
S3 = ['-f', 'lavfi', '-i', 'sine=frequency=330:duration=3']

ff('video_faststart.mp4', *V, *H264, '-movflags', '+faststart')


def move_moov_last(src, dst):
    """Phones usually write the index (moov) after the video data. ffmpeg here writes it first, so move it to
    the end and fix the chunk offsets so the file still plays."""
    d = open(src, 'rb').read()
    boxes, p = [], 0
    while p < len(d):
        size = struct.unpack('>I', d[p:p + 4])[0]
        boxes.append([d[p + 4:p + 8], bytearray(d[p:p + size])]); p += size
    moov = next(b for b in boxes if b[0] == b'moov')[1]
    delta = len(moov)
    i = 0
    while True:
        i = bytes(moov).find(b'stco', i)
        if i < 0: break
        n = struct.unpack('>I', moov[i + 8:i + 12])[0]
        for k in range(n):
            o = i + 12 + 4 * k
            moov[o:o + 4] = struct.pack('>I', struct.unpack('>I', moov[o:o + 4])[0] - delta)
        i += 4
    order = [b for b in boxes if b[0] != b'moov'] + [[b'moov', moov]]
    open(dst, 'wb').write(b''.join(bytes(b[1]) for b in order))


move_moov_last(os.path.join(OUT, 'video_faststart.mp4'), os.path.join(OUT, 'video_moov_last.mp4'))
ff('video.mov', *V, *H264)
ff('video.3gp', *V, *H264, '-ar', '16000')
ff('audio.m4a', *S3, '-c:a', 'aac', '-b:a', '32k')
ff('music_id3.mp3', *S3, '-c:a', 'libmp3lame', '-b:a', '64k')
ff('music_raw.mp3', *S3, '-c:a', 'libmp3lame', '-b:a', '64k', '-write_id3v2', '0', '-write_xing', '0')
ff('voice_note.opus', *S3, '-c:a', 'libopus', '-b:a', '16k')
ff('audio.ogg', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', '-c:a', 'libvorbis')
ff('sound.wav', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', '-c:a', 'pcm_s16le', '-ar', '8000')
ff('video.avi', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=96x64:rate=8', '-c:v', 'mjpeg', '-q:v', '12')
ff('video.webm', *V, '-c:v', 'libvpx', '-b:v', '80k', '-c:a', 'libvorbis')
ff('video.mkv', *V, *H264)
run('convert', '-size', '96x64', 'gradient:red-blue', os.path.join(OUT, 'photo.tiff'))
run('convert', '-size', '64x48', 'gradient:green-yellow', os.path.join(OUT, 'image.bmp'))
run('convert', '-size', '64x48', 'gradient:green-yellow', os.path.join(OUT, 'image.webp'))

# SQLite (4096-byte pages, a few hundred rows)
db = os.path.join(OUT, 'messages.sqlite')
if os.path.exists(db): os.remove(db)
c = sqlite3.connect(db)
c.execute('PRAGMA page_size=4096')
c.execute('CREATE TABLE m(id INTEGER PRIMARY KEY, body TEXT)')
c.executemany('INSERT INTO m(body) VALUES (?)', [(('message %d ' % i) * 8,) for i in range(300)])
c.commit(); c.close()

# 7z
import py7zr
sz = os.path.join(OUT, 'archive.7z')
if os.path.exists(sz): os.remove(sz)
with py7zr.SevenZipFile(sz, 'w') as z:
    z.writestr(b'hello 7z ' * 300, 'hello.txt')
    z.writestr(os.urandom(2000), 'noise.bin')

# Old Office files from LibreOffice
src = os.path.join(tmp, 'src'); os.makedirs(src)
open(os.path.join(src, 'letter.txt'), 'w').write('Dear friend,\n' + 'This is a test letter. ' * 200)
open(os.path.join(src, 'sheet.csv'), 'w').write('a,b,c\n' + ''.join('%d,%d,%d\n' % (i, i * 2, i * 3) for i in range(300)))
open(os.path.join(src, 'slides.fodp'), 'w').write(
    '<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
    'office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.presentation"><office:body><office:presentation>'
    '<draw:page draw:name="p1"><draw:frame><draw:text-box><text:p>Hello slide</text:p></draw:text-box></draw:frame></draw:page>'
    '</office:presentation></office:body></office:document>')
for f, fmt in [('letter.txt', 'doc:MS Word 97'), ('sheet.csv', 'xls:MS Excel 97'), ('slides.fodp', 'ppt:MS PowerPoint 97')]:
    run('soffice', '--headless', '--convert-to', fmt, '--outdir', src, os.path.join(src, f),
        env={**os.environ, 'HOME': tmp})
for ext, name in [('doc', 'letter.doc'), ('xls', 'sheet.xls'), ('ppt', 'slides.ppt')]:
    shutil.copy(os.path.join(src, name), os.path.join(OUT, 'old_' + name))

# -- built from the specification ------------------------------------------------------------------------

# AMR-NB voice recording: header + 100 frames of mode 7 (12.2 kbit/s). Frame header 0x3C = mode 7, good-quality bit set.
random.seed(5)
amr = b'#!AMR\n' + b''.join(bytes([0x3C]) + bytes(random.randrange(256) for _ in range(31)) for _ in range(100))
open(os.path.join(OUT, 'voice.amr'), 'wb').write(amr)


def rar4_block(btype, flags, body=b'', add=None):
    size = 7 + len(body)
    hdr = struct.pack('<BHH', btype, flags | (0x8000 if add is not None else 0), size + (4 if add is not None else 0))
    if add is not None:
        hdr = struct.pack('<BHH', btype, flags | 0x8000, size + 4) + struct.pack('<I', add) + body
    else:
        hdr = struct.pack('<BHH', btype, flags, size) + body
    return struct.pack('<H', zlib.crc32(hdr) & 0xFFFF) + hdr


# RAR 4: marker, main header, one stored file, end block
payload = b'rar test data ' * 100
fbody = struct.pack('<IIBIIBBHI', len(payload), len(payload), 3, zlib.crc32(payload), 0x5A000000, 20, 0x30, 8, 0x20) + b'a.txt'
rar4 = b'Rar!\x1a\x07\x00' + rar4_block(0x73, 0, b'\0' * 6) + rar4_block(0x74, 0, fbody, add=len(payload)) + payload + rar4_block(0x7B, 0)
open(os.path.join(OUT, 'archive4.rar'), 'wb').write(rar4)


def vi(n):
    out = bytearray()
    while True:
        b = n & 0x7F; n >>= 7
        out.append(b | (0x80 if n else 0))
        if not n: return bytes(out)


def rar5_block(btype, flags, extra=b'', data=b''):
    body = vi(btype) + vi(flags | (0x02 if data else 0)) + (vi(len(data)) if data else b'') + extra
    hs = vi(len(body))
    return struct.pack('<I', zlib.crc32(hs + body) & 0xFFFFFFFF) + hs + body + data


payload = b'rar five data ' * 100
# main header (type 1): archive flags vint 0; file header (type 2): file flags 0, unpacked size, attrs, comp info, host os, name
fh = vi(0) + vi(len(payload)) + vi(0) + vi(0) + vi(0) + b'\x00' + vi(5) + b'a.txt'
rar5 = b'Rar!\x1a\x07\x01\x00' + rar5_block(1, 0, vi(0)) + rar5_block(2, 0, fh, data=payload) + rar5_block(5, 0, vi(0))
open(os.path.join(OUT, 'archive5.rar'), 'wb').write(rar5)


def box(t, body): return struct.pack('>I', 8 + len(body)) + t + body


# HEIC-shaped file: ftyp(heic) + meta + mdat. Same box structure phones write; the picture data inside is just noise.
random.seed(7)
heic = box(b'ftyp', b'heic' + b'\0\0\0\0' + b'mif1heic') + box(b'meta', b'\0\0\0\0' + box(b'hdlr', b'\0' * 24) + box(b'pitm', b'\0\0\0\0\0\1')) \
    + box(b'mdat', bytes(random.randrange(256) for _ in range(9000)))
open(os.path.join(OUT, 'photo.heic'), 'wb').write(heic)

for f in sorted(os.listdir(OUT)):
    print('%8d  %s' % (os.path.getsize(os.path.join(OUT, f)), f))
shutil.rmtree(tmp, ignore_errors=True)
