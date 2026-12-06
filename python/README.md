# FreeRecover: Python command-line tool

This is the original command-line version and the reference implementation that the web app in `../public` was checked against. It is also handy for making a disk copy: `python freerecover.py image <source> flash.img`. On Windows, raw drives (`\\.\E:`) may need `--size <bytes>` because the size cannot always be detected; a dedicated imaging tool is the safer choice there.

Free, open-source file recovery for flash disks and memory cards.
Built so nobody has to pay just to save their own files.

Two recovery methods, used together:

| | Method | Brings back | Works when |
|---|---|---|---|
| **Phase 2** | `restore` - reads the FAT / exFAT file system | original **names, folders, dates**, and **deleted files** | the file system is damaged but not erased |
| **Phase 1** | `recover` - file carving | file **contents** only (generic names) | everything else failed, even if the file system is gone |

**Always try `restore` first, then `recover` for whatever is still missing.**

## Requirements

Python 3.8 or newer. No other packages.

## Safe way to use it (important)

1. **Stop using the damaged disk.** Do not format it, do not copy anything onto it.
2. **Make an image first** (a read-only copy of the disk). On Windows, open Command Prompt as Administrator and replace `E:` with your drive letter:

       python freerecover.py image \\.\E: flash.img

   Linux/macOS: `sudo python3 freerecover.py image /dev/sdb flash.img`

   Unreadable sectors are filled with zeros and counted, so a half-dying disk still gives you an image.
3. **Look at what can be saved** (nothing is written):

       python freerecover.py list flash.img --deleted

4. **Restore with original names**, saving to a different drive than the damaged one:

       python freerecover.py restore flash.img -o D:\restored --deleted

5. **Then carve whatever is still missing:**

       python freerecover.py recover flash.img -o D:\carved

## What `restore` can handle

- **FAT12, FAT16, FAT32 and exFAT** - the formats on nearly every flash disk and memory card.
- Long names and Unicode names (Luganda, accents, ...), folders, modification dates.
- **Deleted files** (`--deleted`): saved under `_deleted/`. Old "8.3" names lose their first letter (`_EPORT.TXT`); long names are kept in full.
- **Partition table destroyed:** the volume is found by scanning for its boot sector (`--find-volumes`, `--scan-mb N`).
- **Boot sector destroyed:** the backup copy (FAT32, exFAT) is used automatically.
- **FAT table wiped or damaged:** files are assumed to be stored in one piece. They are marked `guessed` in `restore_report.csv`.
- **Quick-formatted / root folder wiped:** sub-folders are found by scanning for their `.` / `..` entries and saved under `_lost/folder_N/`. Files inside keep their names; the top-level folder names are lost, and so are files that sat directly in the root folder (use `recover` for those). Use `--deep` to force this scan even when the root folder looks fine.

Every restore writes `restore_report.csv` (path, size, status). Status values: `ok`, `deleted`, `guessed` (layout assumed - check the file opens), `deleted-maybe-overwritten`, `+truncated`.

## `recover` (carving)

Finds JPG, PNG, GIF, PDF and ZIP-based files (DOCX, XLSX, PPTX, ODF, APK, JAR, ZIP) by their internal structure. Files go into one folder per type, with `recovery_report.csv`.

| Option | Meaning |
|---|---|
| `-o, --output` | Output folder (use another drive) |
| `-t, --types` | e.g. `jpg,pdf` (default: all) |
| `--scan-only` | List results, write nothing |
| `--align N` | Only accept files starting at multiples of N bytes. Default 512; `1` = anywhere (slower, more false hits) |
| `--min-size` | Ignore tiny results (default 32 bytes) |

## Run the tests

    python -m unittest -v test_freerecover test_fatfs

`test_fatfs` uses small disk images in `../testdata/` created with real formatting tools (`make_fixtures.py` rebuilds them; needs mkfs.vfat, mtools, exfatprogs and root). Both suites need only Python.

## Known limits

- Fragmented files on a disk whose FAT is destroyed cannot be reassembled by any tool; they come back flagged `guessed`.
- Data already overwritten after the crash cannot be recovered by any software. A file marked `deleted-maybe-overwritten` shows its disk space was reused.
- Physically broken flash chips need hardware repair.
- NTFS and other file systems are not read yet (carving still works on them).
- exFAT: lost-folder discovery is not available (exFAT folders have no `.` entry to look for); restore needs the root folder intact. Carving covers the rest.
- Zip64 archives (over 4 GB) may be skipped by `recover`.
- Very long paths can exceed Windows' 260-character limit; shorten the output folder name if you see errors in the report.

## Roadmap

1. File carving - done
2. FAT12/16/32 + exFAT reader (names, folders, deleted files) - done
3. Simple desktop GUI: drive picker, progress bar, preview, "save selected"
4. NTFS support, more carved types (MP4, MP3, DOC/XLS, RAR, 7z, HEIC, WhatsApp media)
