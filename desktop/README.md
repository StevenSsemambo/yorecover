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
Unreadable sectors are filled with zeros and counted, so one bad spot does not stop the recovery.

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
npm test              # unit tests (drive lists, sector-aligned reads, bad sectors, safe writer)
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
