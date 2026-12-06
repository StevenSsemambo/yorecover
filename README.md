# FreeRecover

Free, open-source file recovery for flash disks and memory cards, as an installable web app (PWA).
Built so nobody has to pay just to get their own files back.

- **Nothing is uploaded.** Everything runs in the browser, on the person's own device.
- **Works offline** after the first visit, and can be installed like an app.
- **Read-only.** It never writes to the disk copy it recovers from.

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
| Partition table destroyed | Found by scanning for the volume |
| Boot sector destroyed | Recovered through the backup boot sector (FAT32, exFAT) |
| FAT table wiped | Files stored in one piece; fragmented ones are flagged "Check that it opens" |
| Quick-formatted (root folder wiped) | Files inside sub-folders with their names, under `_lost/` |
| File system gone completely | Photos (JPG, PNG, GIF), PDFs, Word/Excel/PowerPoint and ZIP files found by content, with generated names |

File systems: FAT12, FAT16, FAT32 and exFAT. Overwritten data cannot be recovered by any software.

## Deploy: GitHub, then Netlify

```bash
cd FreeRecover
git init
git add .
git commit -m "FreeRecover web app"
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
npm test             # engine, ZIP writer and offline-cache checks (Node 18+, no dependencies)
cd python && python3 -m unittest test_freerecover test_fatfs   # the Python reference engine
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
  js/engine/       carving and FAT/exFAT reader, no dependencies, also runs in Node
scripts/           serve.mjs (dev server), stamp.mjs (deploy-time cache version)
test/              engine and ZIP tests (Node) and the browser test (Playwright)
testdata/          small disk images and expected hashes
python/            the original command-line tool (also useful for making disk copies)
```

## Known limits

- The app works on a disk copy, not on the drive itself (a browser restriction).
- Saving straight into a folder needs Chrome or Edge on a computer. Other browsers get a ZIP download, built in memory, so very large selections need a computer with Chrome or Edge.
- Chrome refuses to let web apps save directly into some system folders (Documents, Downloads). Make a new folder inside and choose that.
- Folder saves cannot keep original file dates (browsers do not allow it); the ZIP keeps them and the report lists them.
- Fragmented files on a disk whose FAT is destroyed cannot be reassembled by any tool.
- exFAT: lost folders cannot be rediscovered the way they can on FAT. Search by content covers the rest.
- OpenDocument files found by content are saved as `.odf`; rename to `.odt`, `.ods` or `.odp`.
- Not yet tested on physical drives, only on disk images.

## Licenses

Code: MIT (see `LICENSE`). Fonts: Atkinson Hyperlegible Next and Chakra Petch, both SIL Open Font License (licenses are in `public/fonts/`).
