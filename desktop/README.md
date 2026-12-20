# YoRecover desktop app

The same app as the website, as a program for Windows and Linux. The difference: it **reads the drive itself**, so there is no
"make a disk copy first" step. It also writes a bad-sector map when it copies a drive, which the app reads to mark damaged files. It never writes to the drive. Everything stays on the computer.

## For people using it

**Windows, installer**: run `YoRecover-Setup-1.0.0.exe`. It installs YoRecover with a Start menu and desktop shortcut, and you can remove it later from Windows Settings, Apps.

**Windows, no install**: run `YoRecover-1.0.0-portable.exe`. Windows asks "Do you want to allow this app to make changes?" Choose Yes: reading a
drive directly needs administrator rights, and nothing is changed on the drive. No install is needed, and it can run from a flash disk
(not the one being recovered).
Windows SmartScreen may say "Windows protected your PC" because the file is not signed with a paid certificate. Choose More info, then Run anyway.

**Linux**: `chmod +x YoRecover-1.0.0-x86_64.AppImage`, then run it with `sudo` (or add your user to the `disk` group).

1. Plug in the flash disk. Do not format it when the computer asks.
2. Open YoRecover and choose the drive. Only USB drives and memory cards are shown at first.
3. Wait for the scan, select files, save them to a folder or a ZIP **on a different drive**. The app refuses to save onto the drive being recovered.

If the drive is failing (the computer hangs on it, files are slow to open), choose **Save a copy of this drive** first, unplug it, then recover from the copy.

**How the copy treats a failing drive.** It works the way data-recovery professionals do (the same method as YoImage, and GNU ddrescue):
1. It copies the healthy parts first, in large blocks. On a read error it jumps ahead instead of grinding on the bad spot.
2. It comes back to what it jumped over, in smaller blocks.
3. For each damaged block it reads sector by sector from both edges inward, then reads the middle, then tries the sectors that still fail once more.

Easy data is taken first, so a drive that dies half-way has already given up as much as possible, and a sector is only recorded as unreadable after it was really tried. **Stopping does not lose anything:** press Stop (or an unplugged drive ends the copy) and the copy so far is kept, with its map. To continue, choose *Save a copy of this drive* again and pick **the same file**. The map is the same text format YoImage and GNU ddrescue use, so any of the three can continue another's copy. Unreadable sectors end up as zeros in the copy, and the app marks the files that sat on them.
On Linux the drive is read without the system cache (otherwise one bad sector makes the seven healthy sectors around it fail too). On Windows the drive is read through the normal Windows cache, like YoImage does; the desktop copy makes one extra try at the sectors that still fail; YoImage's `--retries` option lets you try them more times, and `--direct` is Linux-only there too.

macOS is not covered: make a disk copy with `sudo dd if=/dev/rdiskN of=copy.img bs=1m` and open it on the website.

## Choosing what to recover

The first screen asks what you want to get files back from:

- **A drive or memory card**: every disk is listed with the drive letters on it (C:, D:, E:). Pick one letter to scan only that drive. A flash disk that Windows asks to format is marked. *Scan the whole disk* is for a drive with no letter or a lost partition.
- **The Recycle Bin**: pick the Windows (NTFS) drive the files were deleted from. YoRecover reads the drive's file records and opens on a Recycle Bin tab with the original names and folders, including after the bin was emptied. Files still in the bin can be restored from Windows itself.
- **A phone**: explains what can and cannot be recovered. A phone's own storage cannot be scanned from a computer (it is reached through MTP, which only copies files that exist now, and is encrypted). A phone's memory card works once it is in a card reader.
- **A disk copy file**: an .img made earlier, for example with YoImage.

## For building

```bash
cd desktop
npm install
npm start             # run from source
npm test              # unit tests (drive lists, sector-aligned reads, safe writer, the multi-pass copy; also compares it with the real YoImage when Go is installed)
npm run test:fuse     # the copy against real kernel read errors (Linux, needs fuse3 and `pip install mfusepy`)
npm run e2e           # runs the real app on a loop device (Linux, root, xvfb, playwright)
npm run dist:win      # dist/YoRecover-Setup-<version>.exe and dist/YoRecover-<version>-portable.exe   (works from Linux too)
npm run dist:linux    # dist/YoRecover-<version>-x86_64.AppImage
```

`scripts/prepare.cjs` copies `../public` into `desktop/www`, so the website and the desktop app always share one interface and one engine.
From a Linux machine the exe is built without an icon or built-in admin request (that needs Wine); the app asks Windows for administrator rights by
itself at start-up. The GitHub workflow `.github/workflows/desktop.yml` builds on Windows with the icon, and attaches the files to a Release when you push a tag.

## How it is kept safe

- The window loads only the bundled app (`app://yorecover/`), with a strict content-security policy and no network access.
- The page cannot name a file path. Drives come from the list the app made, and save places are picked in the system dialogs and passed back as tokens.
- Drives are opened read-only, and every read is widened to whole sectors (a raw-disk requirement on Windows).
- Names from the disk are cleaned again before writing; nothing is overwritten and nothing can leave the chosen folder.


## Fix this drive

Under a scanned drive, **Fix this drive** erases and sets up a flash disk or memory card, then tests it (see the main README). In the code: `repair.cjs` decides who may be erased (`checkTarget`), builds the Windows and Linux commands, runs the read-only health check and the write-and-read test, and `main.cjs` exposes it as `repair:info`, `repair:health`, `repair:run` and `repair:cancel`. The window can only name a drive it has already opened; the drive is listed again and compared before anything is erased; the word `ERASE` is checked in the main process. Tests: `test/repair.test.js`.

## Fix without erasing

`fixdrive.cjs` diagnoses and repairs a damaged boot sector or lost partition table in place. The engine (`public/js/engine/bootfix.js`) only reads and plans; `fixwrite.cjs` validates the plan, saves an undo file (in the app data `undo` folder), writes, reads back, and rolls back on any failure. IPC: `fix:diagnose`, `fix:apply`, `fix:undo`; the window sends a problem id, never bytes. Same drive guards as the erase repair. Tests: `test/bootfix.test.js`, `test/fixdrive.test.js`.

`shortcutfix.cjs` is the "files became shortcuts" fix (Windows): logic on an injectable file layer (tested in memory, `test/shortcutfix.test.js`) and a real layer built on `attrib` and PowerShell. IPC: `shortcut:scan`, `shortcut:fix`.

`osfix.cjs`: offline / read-only / no-letter fixes and chkdsk / fsck repair through injectable command runners (`test/osfix.test.js`). IPC: `os:diagnose`, `os:fix`, `os:fscheck`.

`triage.cjs` classifies drive, health and test results as hardware failure (likely / maybe) with plain advice (`test/triage.test.js`). `repair.cjs` also finds fake-capacity drives (`estimateRealSize`) and can set up a limited partition (`limitBytes`); the window only sends `useRealSize`, and `main.cjs` uses the size measured by the last thorough test.

## If the drive list does not appear (Windows)

The list is made by `yodrives.exe` (source in `native/yodrives`), a small program that asks Windows's storage drivers directly, in milliseconds, with a time limit per drive. If it is missing or fails, the app asks PowerShell instead, in one process. Every attempt and how long each step took is written to `drive-list.log` in the app's data folder (the error message shows the exact path). Send that file when reporting a problem. Setting the environment variable `YORECOVER_DRIVELIST=ps` forces the PowerShell way, to compare the two.
CI runs both ways on a real Windows machine and checks the native one against `Get-Disk` and `Get-Partition` (`test/windows_live.cjs`). It has not yet been run with a damaged flash disk plugged in.


`assess.cjs`: the read-only assessment. `gather()` collects evidence (reads with retries, structure and file records, a signature sample) and `decide()` is the pure rule set that turns it into a verdict, confidence, reasons and the options to offer (`test/assess.test.js`). IPC: `assess:run`, `assess:cancel`.

### Assessment time limits
Every stage of **Assess this drive** has a time limit (reading spots 2 min, file records 90 s, data sampling 60 s) and the bar and status line show which stage is running. A drive too slow to finish a stage is reported as such ("very slow, often failing") instead of hanging. A single read that the drive never answers cannot be interrupted from software; Windows will eventually time it out.
