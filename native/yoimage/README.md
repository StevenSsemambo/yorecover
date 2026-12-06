# YoImage

Copies a failing drive, flash disk or memory card into an image file, safely. Part of the
[YoRecover](../../README.md) project. Free, open source, one small file with no installation.

A normal copy tool gives up or hammers a damaged drive until it dies. YoImage works the way
data-recovery professionals do:

1. **Copy** the healthy parts first, in large blocks. On a read error it notes the block and
   jumps ahead instead of grinding on the bad spot.
2. **Come back** to what it skipped, in smaller blocks.
3. **Trim:** for each failed block, read sector by sector from both edges inward.
4. **Scrape:** read the middle of failed blocks sector by sector.
5. **Retry** the sectors that still fail (`--retries`, default 1).

Easy data comes first, so a drive that dies half-way has already given up as much as possible.
Everything is written to a **map file**, so you can stop with Ctrl+C and run the same command
again to continue. The map uses the same text format as GNU ddrescue (each can resume the
other's work), and YoRecover reads it to mark files that sat on unreadable sectors.

**It never writes to the drive it reads.** The source is opened read-only. It also refuses
to write onto the source file, onto any device, or over an existing image without a map
(unless you add `--force`).

## Use

```
yoimage --list                          show the drives this computer can see
yoimage SOURCE OUTPUT.img [options]
```

| System | SOURCE | Notes |
|---|---|---|
| Windows | `1` (drive number), `E:` (one volume), or `\\.\PhysicalDrive1` | Run as Administrator |
| Linux | `/dev/sdb` (the whole drive, not `/dev/sdb1`) | `sudo yoimage ...` |
| Mac | `/dev/disk4` | `sudo`; it uses the faster raw device automatically |

Save the image on a **different** drive, with enough free space. If that drive is formatted
FAT32 it cannot hold a file over 4 GB: use NTFS or exFAT.

```
sudo yoimage /dev/sdb flash.img --hash
```

Then open `flash.img` in YoRecover, and use **Load bad-sector map** with `flash.img.map`.

### Options

| Option | Meaning |
|---|---|
| `--retries N` | Extra attempts on sectors that still fail (default 1) |
| `--map FILE` | Map file (default `OUTPUT.img.map`) |
| `--hash` | Also write `OUTPUT.img.sha256` |
| `--block-size SIZE` | First-pass read size (default 1M) |
| `--sector-size N` | Bytes per sector (default: detected, else 512) |
| `--min-skip`, `--max-skip` | How far to jump after an error, doubling between the two (64K to 64M) |
| `--direct` | Linux only: bypass the system cache for exact error reporting |
| `--force` | Overwrite an existing image that has no map |
| `--simulate-bad R` | **Test mode:** pretend ranges such as `1M+64K,9M+4K` are unreadable |

Exit codes: `0` every sector read, `2` finished with unreadable areas, `1` error, `130` stopped.

## What has and has not been tested

Tested automatically (`go test`): the map and its text format (randomised against a simple
model), the rescue algorithm against simulated damaged drives (isolated sectors, a dead
megabyte, drives that recover, interruption and resume), and the command line including its
safety refusals. By hand on Linux: real block devices (a loop device, with and without
`--direct`), and map interoperability with GNU ddrescue in both directions.

**Not yet tested on real failing hardware**, and the Windows and Mac drive-opening code is
verified to compile and follows the platform documentation, but has not been run on those
systems. Please report what you find.

## Build

Needs Go 1.21+. No other dependencies.

```
cd native/yoimage
go test ./...
go build -trimpath -ldflags "-s -w" -o yoimage .
```

Releases for Windows, Linux and Mac are built by GitHub Actions when a tag like
`yoimage-v1.0.0` is pushed.
