# YoRecover

Free, open-source file recovery for flash disks and memory cards, as an installable web app (PWA).
Built so nobody has to pay just to get their own files back.

- **Nothing is uploaded.** Everything runs in the browser, on the person's own device.
- **Works offline** after the first visit, and can be installed like an app.
- **Read-only.** It never writes to the disk copy it recovers from.
- **Desktop app (Windows and Linux).** The browser cannot read a raw USB drive. The desktop app can: choose the drive from a list and it recovers straight from it, no disk-copy step. It is the same interface and engine. See [`desktop/README.md`](desktop/README.md).

## How a person uses it

1. Copy the damaged flash disk into one file (a disk image) with a free imaging tool. The page explains how for Windows, Linux and Mac. Browsers cannot read a raw USB drive, which is why this step exists.
2. Open or drop that file on the page.
3. The app lists what it found, with original names and folders, deleted files, and files found by content when the folder list is gone.
4. Select files, then save them to a folder or as one ZIP.

## What it recovers

| Situation | What comes back |
|---|---|
| Disk says "please format", folders still there | Everything, with original names, folders and dates |
| Files were deleted | Deleted files, saved under `_deleted/` |
| Linux disk or Android SD card (ext2, ext3, ext4) | Live files with names, folders and dates; deleted files with names and folders, brought back from the file system's journal; space that was reused is flagged |
| Windows NTFS disk (laptop, external hard drive) | Live and deleted files with names, folders and dates, read from the file table; fragmented files put back together; deleted files whose space was reused are flagged |
| Deleted from the Recycle Bin, even after emptying it | Files come back under `Recycle Bin/` with their **original name and folder** (read from the bin's own index records, which usually survive), plus when they were deleted |
| Partition table destroyed | Found by scanning for the volume |
| Boot sector destroyed | Recovered through the backup boot sector (FAT32, exFAT, NTFS) or backup superblock (ext) |
| FAT table wiped | Files stored in one piece; fragmented ones are flagged "Check that it opens" |
| Quick-formatted (root folder wiped) | Files inside sub-folders with their names, under `_lost/` |
| File system gone completely | Found by content, with generated names: photos (JPG, PNG, GIF, BMP, WebP), videos and phone media (MP4, MOV, 3GP, M4A, HEIC), voice notes and audio (Opus/OGG, WAV), PDFs, Word/Excel/PowerPoint (new and old DOC/XLS/PPT), MP3 and AMR audio, MKV/WebM video, camera RAW photos (CR2, NEF, ARW, DNG, TIFF), ZIP, 7-Zip and RAR archives, and SQLite databases (WhatsApp, contacts, SMS) |

File systems: FAT12, FAT16, FAT32, exFAT, NTFS and ext2/3/4. Overwritten data cannot be recovered by any software.

ext notes: Linux erases a deleted file's record, so deleted files come back from the journal, which only keeps recent history. A disk with no journal (ext2) or an old deletion may give back fewer files; the content search covers the rest. Encrypted or compressed ext files are listed but marked "not supported yet", and the meta_bg layout is not read yet.

NTFS notes: files compressed or encrypted by Windows (EFS, BitLocker) are listed but marked "not supported yet", because saving their raw bytes would produce unusable files. Alternate data streams are ignored. If the main file table is damaged, its backup copy is used.

## Failing disks: YoImage, the Recovery Advisor and the bad-sector map

- **YoImage** (`native/yoimage`, a small program for Windows, Mac and Linux) makes the disk copy from a failing drive the careful way: healthy parts first, damaged parts approached gradually, retries, and a map of what could not be read. Stop it and run it again to continue. It never writes to the drive. See its [README](native/yoimage/README.md).
- **Load bad-sector map.** Give YoRecover the `.map` file (YoImage's or GNU ddrescue's) and every file that sat on unreadable sectors is marked *damaged*, instead of looking fine.
- **Recovery Advisor.** Before you look at any file, a card says what to expect and why: whether a readable file system was found, whether the disk is encrypted (BitLocker, LUKS), blank or erased (what TRIM, wiping and factory resets leave), unreadable, or just looks like random data. It describes what the disk looks like. It never promises.

## Making a drive work again (desktop app)

**Assess this drive (start here).** Every drive in the list has a **Fix this drive** button, so you do not have to scan first. **Fix this drive** opens with one button that reads the drive in several ways, changing nothing, and returns one verdict that decides what is offered: **recover** (files probably there: from the drive's own records, from a damaged-but-restorable structure, or from recognisable files found in a sample), **recover what can be read** (some unreadable areas), **copy files off only** (data is there but the drive is worn, unstable or dropping off; rebuilding is not offered), **rebuild** (the drive reads fine and probably nothing is left; a full scan is still offered), **stop** (nothing readable, or failing with nothing seen), or **can't tell** (a full scan decides). Every verdict shows its confidence and the evidence. Hardware verdicts are never "confident": without the drive's own error codes, a bad port looks the same as a bad drive, so the advice always starts with another port or computer. The main button is chosen for the person; the others stay available but demoted, and erasing a drive where files were found needs an extra "I am giving these up" confirmation. The evidence: reads spread across the drive with retries (a place that answers the second time is a hiccup, not damage), detection of a drive dropping off mid-check, reads that change between two tries, the boot sector, partition table and file records, a sample of the data for file signatures, and the software problems the other checks find. It looks at a sample, not every sector, so it is a strong sign, not a guarantee.

**Hardware that software cannot fix.** If the drive reports no capacity or only a few MB, nothing on it can be read, many reads fail, or it stops accepting data, YoRecover says it looks like a dead or failing controller or worn memory, says plainly that no software can repair that, and what to do instead (another port or computer, a data-recovery lab if the files matter, or replacing the drive). It only says "likely" where the evidence is strong.

**Fake-capacity drives.** The thorough test finds drives that claim more space than they have: they overwrite old data (or drop new data) once the real space is full, which leaves one unbroken run of bad blocks, unlike a worn drive's scattered ones. The number of blocks that came back correctly is the real size. **Set it up using only the real size** then erases once more and creates a partition 3% smaller than that, so the drive can no longer lose data silently.

**Fix without erasing.** The same screen first offers a repair that keeps your files. It looks for a destroyed boot sector (restored from the copy the file system keeps: FAT32, exFAT and NTFS) or a lost partition table (rebuilt from the volume it finds), the usual causes of "you need to format the disk" and "the file or directory is corrupted and unreadable". The window only names a problem it was shown. The bytes are worked out again in the main process, the old bytes are saved to an undo file before anything is written, each write is read back, and any failure rolls everything back. **Undo this repair** puts the drive back exactly as it was, and refuses if the drive was written to afterwards. GPT disks and extended partitions are diagnosed but not rewritten. On Windows, writing needs Run as administrator.

**Folders turned into shortcuts (Windows).** A common flash-disk virus hides your folders and leaves fake shortcuts that start it. The same screen has a step that finds those fake shortcuts, hidden program files and `autorun.inf` in the drive's top folder, moves them into a folder named `YoRecover-removed-viruses` (renamed, never run, nothing permanently deleted) and shows the hidden folders again. A shortcut that just opens a file or folder, and visible programs, are left alone. It only changes file attributes and moves files; your files are not touched.

**Drive settings and file-system check.** Another step uses the computer's own tools, and erases nothing. It finds a drive that is switched off (offline), marked read-only, or missing its drive letter, and fixes each with one click. It also checks the file system without changing anything, and if errors are found, repairs them in place: `chkdsk` on Windows; `fsck.vfat`, `fsck.exfat`, `ntfsfix` and `e2fsck` on Linux. It also finds and fixes the less obvious write-protections: a partition marked read-only, Windows' own setting that blocks writing to every USB drive (the `WriteProtect` registry value, which needs administrator rights and may be set on purpose on school or office computers), and a drive kept offline because its ID clashes with another disk. **Restart the USB connection** switches the drive's connection off and on (Windows, administrator) for drives that keep disappearing. The rebuild also tells the drive everything is free (`blkdiscard` on Linux, a re-trim on Windows), as the SD Association's formatter does, and says plainly when a Windows setting is blocking the erase. A physical lock switch on a memory card adapter has to be slid by hand. What no software can do: reflash a dead controller (that needs the maker's own tool for that exact chip), mark scattered bad memory cells (the drive's controller remaps them), or make worn memory good again.

After a recovery, or when nothing could be recovered, **Fix this drive** opens one screen, ordered by safety: **A** checks only (one **Check everything** button reads the drive and says which fix applies), **B** fixes that keep your files (the shortcut virus, a damaged boot sector or lost partition table, offline/read-only/no-letter, file-system repair), and **C**, the last resort, which erases a flash disk or memory card, sets it up fresh (exFAT, or FAT32 up to 32 GB) and tests that it stores data correctly. It does not bring files back, and it is the only part of YoRecover that writes to a drive, so it is built to be hard to use by mistake:

- Only removable USB drives and memory cards up to 1 TB. Never the system disk, Disk 0, or a drive whose identity changed since you chose it (it is listed again and compared just before anything is erased).
- A checkbox ("I have saved the files I need, or I have given up on recovering them") and typing `ERASE`. The word is checked again in the app's main process, not only on the screen.
- The erasing is done by the operating system's own storage tools (PowerShell storage commands on Windows, `wipefs`, `parted` and `mkfs` on Linux). YoRecover never writes raw sectors. The Windows script repeats the system-disk and size checks itself.
- **Check the drive** reads about 160 spread-out spots (read-only) and says whether the drive answers, how fast, and whether it looks wiped.
- After setting up, a **write-and-read test** writes unique blocks, empties the computer's cache by taking the disk offline and online (Windows) or remounting (Linux), and reads them back. The quick test uses a small amount of data. The thorough test (a full format on Windows, and the whole free space on both) catches worn flash disks and fake-capacity ones that silently wrap around. A drive that fails is reported as failing, not as ready.

## Checking and proving what you recovered

- **Integrity check.** Rows on screen are checked in the background. Formats that carry their own checksums are verified exactly (PNG chunks, every file inside a ZIP/DOCX/XLSX/PPTX, 7-Zip headers, Ogg pages). Pictures must also open and display, and JPEGs with blanked-out stretches are flagged. Each file shows *Checked: intact* or *Checked: damaged*; files that cannot be checked automatically say nothing rather than guess.
- **Previews.** Thumbnails for pictures, and playback for common video and audio, all inside the browser.
- **SHA-256 fingerprints.** Every saved file gets a fingerprint in `recovery_report.csv`, next to its original path, condition and integrity result. `recovery_summary.txt` describes the whole recovery. "Fingerprint disk copy" hashes the disk copy itself, so you can prove later that it was not altered.
- **Stays responsive.** Content searches and fingerprinting run in a Web Worker, and fall back to the page if a browser has no module workers.

## Deploy: GitHub, then Netlify

```bash
cd YoRecover
git init
git add .
git commit -m "YoRecover web app"
git branch -M main
git remote add origin https://github.com/<your-account>/<your-repo>.git
git push -u origin main
```

In Netlify choose **Add new site, Import an existing project**, pick the repository, and keep the settings it reads from `netlify.toml` (publish folder `public`, build command `node scripts/stamp.mjs`). Deploy.

The build command matters: it gives every release its own offline cache, so people who installed the app get the update. If you ever deploy by dragging the `public` folder into Netlify instead, run `node scripts/stamp.mjs` first.

`public/_headers` sets a strict content-security policy (no third-party scripts, fonts or requests) and cache rules. Netlify applies it automatically.

## Run and test locally

```bash
npm start            # http://localhost:8080 (applies the same headers as Netlify)
npm test             # engine, formats, NTFS, ext4, advisor, integrity checks, ZIP writer and offline-cache checks (Node 18+, no dependencies)
(cd native/yoimage && go test ./...)   # the imager (Go 1.21+)
node --test desktop/test/desktop.test.js   # the desktop app's drive and file-writing code
(cd desktop && npm install && npm run e2e)   # runs the real desktop app on a loop device (Linux, root, xvfb)
cd python && python3 -m unittest test_yorecover test_fatfs   # the Python reference engine
pip install playwright && playwright install chromium && npm run e2e   # full browser test
```

The test disk images in `testdata/` were made with real formatting tools (`mkfs.vfat` + mtools, `mkfs.exfat`), then damaged the way real disks get damaged. The JavaScript engine is checked against hashes produced by the Python engine, so the two implementations keep each other honest.

## Project layout

```
public/            the app (this folder is what gets deployed)
  index.html, css/, fonts/, icons/, manifest.webmanifest, sw.js, _headers
  js/app.js        user interface
  js/sinks.js      save to folder, ZIP or single file
  js/zip.js        streaming ZIP writer (ZIP64 supported)
  js/worker.js     runs the heavy jobs off the main thread
  js/engine/       no dependencies, also runs in Node:
    carve.js         content search for 17 file families
    fatfs.js         FAT12/16/32 and exFAT reader, volume discovery
    ntfs.js          NTFS reader: file table, deleted files, Recycle Bin
    ext4.js          ext2/3/4 reader: extents, block maps, inline data, deleted files via the journal
    validate.js      integrity checks (the CRCs the formats carry)
    sha256.js        streaming SHA-256
    tasks.js         the jobs the worker runs (also used directly in tests)
    mapfile.js       reads YoImage / ddrescue maps
    advisor.js       the Recovery Advisor
scripts/           serve.mjs (dev server), stamp.mjs (deploy-time cache version)
test/              engine, formats and ZIP tests (Node) and the browser test (Playwright)
testdata/          small disk images and expected hashes
native/yoimage/   YoImage, the careful disk imager (Go)
desktop/           the Windows/Linux desktop app (Electron): reads drives directly, copies failing ones with a bad-sector map
python/            the original command-line tool (also useful for making disk copies), and the fixture builders
```

## Known limits

- The website works on a disk copy, not on the drive itself (a browser restriction). The desktop app reads drives directly.
- AMR voice recordings and RAR archives are tested only against files built from the format specifications (no free encoder exists). Real files from phones and WinRAR are still to be tried.
- Camera RAW from Fuji (RAF) and Panasonic (RW2) is not found yet.
- Saving straight into a folder needs Chrome or Edge on a computer. Other browsers get a ZIP download, built in memory, so very large selections need a computer with Chrome or Edge.
- Chrome refuses to let web apps save directly into some system folders (Documents, Downloads). Make a new folder inside and choose that.
- Folder saves cannot keep original file dates (browsers do not allow it); the ZIP keeps them and the report lists them.
- Fragmented files on a disk whose FAT is destroyed cannot be reassembled by any tool.
- exFAT: lost folders cannot be rediscovered the way they can on FAT. Search by content covers the rest.
- OpenDocument files found by content are saved as `.odf`; rename to `.odt`, `.ods` or `.odp`.
- Not yet tested on physical USB sticks. The desktop app is tested end to end on a Linux loop device (FAT32 and NTFS). Its Windows drive listing and administrator prompt are written to Microsoft's documented behaviour but have never been run on Windows.
- The desktop app's disk copy uses the same multi-pass method as YoImage (healthy parts first, damaged parts approached gradually, trimming, one retry pass, a map, and continuing after a stop). Tested against simulated failing drives, identical to YoImage's results on them, and against real Linux kernel read errors. Not yet tested on a real failing drive or on Windows. For many retries, use YoImage. Scanning a failing drive directly (without copying first) still skips ahead over bad stretches, so copy a failing drive first.

- The assessment is tested on real FAT32/exFAT/NTFS images (intact, first sector destroyed, partition table lost), wiped and random drives, a drive with photos but no folders, and simulated bad drives (nothing readable, hiccups, dropping off, changing reads). The thresholds (for example 5% unreadable places means worn) are guesses until tried on real failing drives.
& on simulated drives (wrap-around and drop-after-real-size fakes, worn drives with scattered bad blocks, whole repair at the real size). Never on a real fake drive.
& with the operating-system tools replaced by recorders (the exact commands, the safety checks in the scripts, every exit code). It has not run on a real drive.
& on an in-memory drive and in the window; the real attrib/PowerShell layer has not run on Windows.
- "Fix without erasing" is tested on real FAT16/FAT32/exFAT/NTFS images damaged the way a crash damages them (files listed again, byte-exact undo, rollback on a failed write). Raw writing to a real drive on Windows has not been tried.
- "Fix this drive" is tested with the operating-system tools replaced by recorders (the command order, the safety refusals, failures at every step, a simulated fake-capacity drive). It has not been run against a real flash disk on Windows. Try it first on a drive you do not mind erasing.

## Licenses

Code: MIT (see `LICENSE`). Fonts: Atkinson Hyperlegible Next and Chakra Petch, both SIL Open Font License (licenses are in `public/fonts/`).

## Roadmap

1. ~~NTFS reader and Recycle Bin recovery~~ (done). Still to do for NTFS: compressed files (LZNT1), the USN journal, shadow copies.
2. ~~Native imager with bad-sector retries and a map~~ (done: YoImage). Still to do: test on real failing hardware and on Windows and Mac; read-only "hardware mode" guidance for drives that click.
3. ~~Recovery Advisor~~ (done). ext2/3/4 reader: done, tested on images made and deleted by the Linux kernel. Still to do: APFS and HFS+ readers, so those disks get file names too.
4. Fragment-aware carving and an on-device AI fragment classifier, adopted only if public benchmarks show it helps.
5. Public benchmark images and results against other recovery tools.
