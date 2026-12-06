#!/usr/bin/env python3
"""End-to-end browser test (optional): drives the real app in Chromium.

    pip install playwright && playwright install chromium
    python3 test/e2e.py [--shots DIR]

It starts scripts/serve.mjs, opens disk images from testdata/, checks the file list,
saves files through all three save paths (folder, ZIP stream, ZIP download) and compares
every saved byte with the expected hashes. It also checks previews, a quick-formatted
disk, offline use, the content-security policy, and mobile layout.
"""
import argparse
import gzip
import hashlib
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import zipfile
import zlib

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "testdata")
EXPECTED = json.load(open(os.path.join(DATA, "expected.json"), encoding="utf-8"))
TMP = tempfile.mkdtemp(prefix="fr_e2e_")
failures = []


def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        failures.append(msg)


def gunzip(name, out=None):
    out = out or os.path.join(TMP, name + ".img")
    with gzip.open(os.path.join(DATA, name + ".img.gz"), "rb") as g, open(out, "wb") as f:
        shutil.copyfileobj(g, f)
    return out


def sha(b):
    return hashlib.sha256(b).hexdigest()


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def png_bytes(w=16, h=16):
    def chunk(k, d):
        return struct.pack(">I", len(d)) + k + d + struct.pack(">I", zlib.crc32(k + d) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + bytes((x * 7 + y * 3) & 255 for x in range(w * 3)) for y in range(h))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


STUBS = """
window.showSaveFilePicker = async ({suggestedName}) => {
  const r = await navigator.storage.getDirectory();
  const d = await r.getDirectoryHandle('zipout', {create: true});
  return d.getFileHandle(suggestedName, {create: true});
};
window.showDirectoryPicker = async () => {
  const r = await navigator.storage.getDirectory();
  return r.getDirectoryHandle('folderout', {create: true});
};
"""
NO_PICKERS = "delete window.showSaveFilePicker; delete window.showDirectoryPicker;"

READ_OPFS = """
async (name) => {
  async function walk(dir, prefix, out) {
    for await (const [n, h] of dir.entries()) {
      if (h.kind === 'directory') await walk(h, prefix + n + '/', out);
      else {
        const buf = await (await h.getFile()).arrayBuffer();
        const d = await crypto.subtle.digest('SHA-256', buf);
        out[prefix + n] = [buf.byteLength, [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')];
      }
    }
  }
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(name);
  const out = {};
  await walk(root, '', out);
  return out;
}
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--shots", help="save screenshots here")
    args = ap.parse_args()
    if args.shots:
        os.makedirs(args.shots, exist_ok=True)

    port = free_port()
    server = subprocess.Popen(["node", "scripts/serve.mjs"], cwd=ROOT, env=dict(os.environ, PORT=str(port)),
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(100):
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
            break
        except OSError:
            time.sleep(0.1)
    url = "http://127.0.0.1:%d/" % port

    fat32 = gunzip("fat32")
    exfat = gunzip("exfat")
    carve = gunzip("carve")
    live32 = EXPECTED["fs"]["fat32"]["live"]
    del32 = EXPECTED["fs"]["fat32"]["deleted"]

    # quick-formatted copy of the FAT32 image: new empty FAT + root folder, data left alone
    qf = os.path.join(TMP, "quickformat.img")
    shutil.copy(fat32, qf)
    with open(qf, "r+b") as f:
        bs = f.read(512)
        bps, spc, res, nfats = struct.unpack_from("<H", bs, 11)[0], bs[13], struct.unpack_from("<H", bs, 14)[0], bs[16]
        fatsz, rootc = struct.unpack_from("<I", bs, 36)[0], struct.unpack_from("<I", bs, 44)[0]
        f.seek(res * bps)
        f.write(bytes(nfats * fatsz * bps))
        f.seek((res + nfats * fatsz) * bps + (rootc - 2) * spc * bps)
        f.write(bytes(spc * bps))

    # a disk with no file system and one real PNG inside
    png = png_bytes()
    nofs = os.path.join(TMP, "nofs.img")
    blob = bytearray(600 * 1024)
    blob[4096:4096 + len(png)] = png
    open(nofs, "wb").write(blob)

    shots = args.shots

    def shot(page, name):
        if shots:
            page.screenshot(path=os.path.join(shots, name + ".png"), full_page=True)

    with sync_playwright() as pw:
        browser = pw.chromium.launch()

        def new_page(init=None, width=1280, height=860, offline_ok=False):
            ctx = browser.new_context(viewport={"width": width, "height": height}, accept_downloads=True)
            if init:
                ctx.add_init_script(init)
            page = ctx.new_page()
            msgs = []
            page.on("console", lambda m: msgs.append(m.text) if m.type in ("error", "warning") else None)
            page.on("pageerror", lambda e: msgs.append("pageerror: " + str(e)))
            page.goto(url)
            page.wait_for_selector("#drive-empty")
            return ctx, page, msgs

        def load(page, path):
            page.set_input_files("#file", path)
            page.wait_for_function(
                "() => !document.querySelector('#results').hidden && document.querySelector('#busy').hidden",
                timeout=60000)

        def names(page):
            return page.locator("#rows .namebtn").all_inner_texts()

        # ---- 1. empty state, loading a FAT32 disk ------------------------------------------------------
        print("FAT32 disk opens with names, folders and deleted files")
        ctx, page, msgs = new_page(NO_PICKERS)
        check(page.title() == "FreeRecover", "page title")
        shot(page, "01-empty-desktop")
        load(page, fat32)
        shot(page, "02-fat32-loaded-desktop")
        got = names(page)
        check(len(got) == len(live32) + len(del32), "row count %d == %d" % (len(got), len(live32) + len(del32)))
        for want in ["Long Document Name here.docx", "Ssemambo Okuyiga.pdf", "IMG_0001.JPG", "README.TXT", "Big file.bin", "To be deleted.xlsx"]:
            check(want in got, "found " + want)
        check(page.locator("#tabs .tab[data-f='deleted'] .n").inner_text() == "2", "two deleted files counted")
        check(not page.locator("#savebar").is_hidden(), "save bar visible")
        check(page.locator("#save").is_disabled(), "save disabled until something is selected")
        check(page.locator("#dest-folder-l").is_hidden(), "folder option hidden when the browser lacks it")

        # filter + search
        page.click("#tabs .tab[data-f='photos']")
        check(names(page) == ["IMG_0001.JPG"], "Photos tab shows only the JPG")
        page.click("#tabs .tab[data-f='all']")
        page.fill("#q", "long doc")
        check(names(page) == ["Long Document Name here.docx"], "search by name")
        page.fill("#q", "")

        # ---- 2. save as ZIP download (no picker support) ---------------------------------------------------
        print("ZIP download (browser without save picker)")
        page.check("#select-all")
        check("8 files selected" in page.locator("#sel-text").inner_text(), "8 files selected")
        with page.expect_download(timeout=30000) as dl:
            page.click("#save")
        zpath = os.path.join(TMP, "dl.zip")
        dl.value.save_as(zpath)
        page.wait_for_selector("#sv-done:not([hidden])")
        z = zipfile.ZipFile(zpath)
        check(z.testzip() is None, "downloaded ZIP passes CRC check")
        zn = {i.filename: z.read(i.filename) for i in z.infolist()}
        for path, m in live32.items():
            check(path in zn and sha(zn[path]) == m["sha256"], "zip content exact: " + path)
        check(sha(zn["_deleted/To be deleted.xlsx"]) == del32["To be deleted.xlsx"]["sha256"], "zip: deleted file exact")
        check(any(k.startswith("_deleted/Docs/") and sha(v) == del32["Docs/gone.txt"]["sha256"] for k, v in zn.items()),
              "zip: deleted file inside folder exact")
        check("recovery_report.csv" in zn, "zip contains recovery_report.csv")
        check("8 of 8 files saved" in page.locator("#sv-result").inner_text(), "result says 8 of 8 saved")
        page.click("#sv-done")
        check(msgs == [], "no console errors or CSP violations: %s" % msgs)
        ctx.close()

        # ---- 3. folder + streamed ZIP via the picker APIs ----------------------------------------------------
        print("Folder and streamed ZIP through the file pickers")
        ctx, page, msgs = new_page(STUBS)
        load(page, fat32)
        check(page.locator("#dest-folder-l").is_visible(), "folder option shown")
        page.check("#select-all")
        page.check("input[name='dest'][value='folder']")
        page.click("#save")
        page.wait_for_selector("#sv-done:not([hidden])", timeout=30000)
        out = page.evaluate(READ_OPFS, "folderout")
        for path, m in live32.items():
            check(path in out and out[path][1] == m["sha256"], "folder content exact: " + path)
        check("recovery_report.csv" in out, "folder has recovery_report.csv")
        check("_deleted/To be deleted.xlsx" in out, "folder has deleted file")
        page.click("#sv-done")
        # saving again into the same folder must not overwrite: names get (2)
        page.click("#save")
        page.wait_for_selector("#sv-done:not([hidden])", timeout=30000)
        out2 = page.evaluate(READ_OPFS, "folderout")
        check("README (2).TXT" in out2 and out2["README.TXT"][1] == out["README.TXT"][1], "second save does not overwrite (names get (2))")
        page.click("#sv-done")

        page.check("input[name='dest'][value='zip']")
        page.click("#save")
        page.wait_for_selector("#sv-done:not([hidden])", timeout=30000)
        zips = page.evaluate(READ_OPFS, "zipout")
        zb = page.evaluate("""async () => { const r = await navigator.storage.getDirectory(); const d = await r.getDirectoryHandle('zipout');
            const f = await (await d.getFileHandle('FreeRecover-files.zip')).getFile(); return Array.from(new Uint8Array(await f.arrayBuffer())); }""")
        zp2 = os.path.join(TMP, "streamed.zip")
        open(zp2, "wb").write(bytes(zb))
        z2 = zipfile.ZipFile(zp2)
        payload = sum(m["size"] for m in live32.values()) + sum(m["size"] for m in del32.values())
        check(z2.testzip() is None and len(zb) >= payload, "streamed ZIP is valid and holds all %d payload bytes" % payload)
        check(sha(z2.read("Docs/Long Document Name here.docx")) == live32["Docs/Long Document Name here.docx"]["sha256"], "streamed ZIP content exact")
        check(msgs == [], "no console errors: %s" % msgs)
        page.click("#sv-done")
        ctx.close()

        # ---- 4. exFAT with Unicode names ------------------------------------------------------------------------
        print("exFAT disk with a Luganda-style name")
        ctx, page, msgs = new_page(NO_PICKERS)
        load(page, exfat)
        got = names(page)
        check("Ekitabo ky’Abayizi ŋ ñ.txt" in got, "Unicode file name shown")
        check(len(got) == len(EXPECTED["fs"]["exfat"]["live"]) + 2, "exFAT row count")
        ctx.close()

        # ---- 5. quick-formatted disk ----------------------------------------------------------------------------------
        print("Quick-formatted FAT32 disk")
        ctx, page, msgs = new_page(NO_PICKERS)
        load(page, qf)
        got = names(page)
        check("Long Document Name here.docx" in got and "Ssemambo Okuyiga.pdf" in got, "files inside folders found with names")
        check("README.TXT" not in got, "file that sat in the wiped root is gone")
        dirs = page.locator("#rows .dir").all_inner_texts()
        check(any(d.startswith("_lost/folder_") for d in dirs), "lost folders are labelled _lost/folder_N")
        shot(page, "03-quickformat")
        ctx.close()

        # ---- 6. no file system: carving + image preview -----------------------------------------------------------------
        print("Disk without a file system: found by content")
        ctx, page, msgs = new_page(NO_PICKERS)
        load(page, carve)
        got = names(page)
        check(len(got) == len(EXPECTED["carve"]["files"]), "carved file count %d" % len(got))
        check("jpg_00001.jpg" in got and "docx_00001.docx" in got, "carved names")
        check("No file system was found" in page.locator("#status").inner_text(), "explains that names cannot be recovered")
        shot(page, "04-carved")
        ctx.close()

        ctx, page, msgs = new_page(NO_PICKERS)
        load(page, nofs)
        check(names(page) == ["png_00001.png"], "PNG found inside blank disk")
        page.click("#rows .namebtn")
        page.wait_for_selector("#pv-body img", timeout=10000)
        page.wait_for_function("() => { const i = document.querySelector('#pv-body img'); return i && i.complete && i.naturalWidth > 0; }")
        check(page.evaluate("document.querySelector('#pv-body img').naturalWidth") == 16, "real PNG preview decodes (16 px wide)")
        shot(page, "05-preview")
        page.click("#pv-close")
        check(msgs == [], "no console errors: %s" % msgs)
        ctx.close()

        # ---- 7. offline after the first visit --------------------------------------------------------------------------------
        print("Offline use")
        ctx, page, msgs = new_page(NO_PICKERS)
        page.wait_for_selector("#offline-chip:not([hidden])", timeout=20000)
        check(True, "offline chip shown once the app is cached")
        ctx.set_offline(True)
        page.reload()
        page.wait_for_selector("#drive-empty", timeout=20000)
        check(page.locator("h1").inner_text().startswith("Get files back"), "app loads with no network")
        load(page, exfat)
        check(len(names(page)) > 0, "recovery works with no network")
        fonts_ok = page.evaluate("document.fonts.check('700 1em \"Chakra Petch\"') && document.fonts.check('400 1em \"Atkinson Hyperlegible Next\"')")
        check(fonts_ok, "bundled fonts load offline")
        ctx.close()

        # ---- 8. mobile layout ---------------------------------------------------------------------------------------------------
        print("Mobile layout (390 px wide)")
        ctx, page, msgs = new_page(NO_PICKERS, width=390, height=844)
        shot(page, "06-empty-mobile")
        check(page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), "no sideways scrolling (empty)")
        load(page, fat32)
        shot(page, "07-fat32-mobile")
        check(page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), "no sideways scrolling (results)")
        check(page.locator(".col-mod").first.is_hidden(), "extra columns hidden on small screens")
        ctx.close()

        # ---- 9. dark mode renders too ---------------------------------------------------------------------------------------------
        ctx = browser.new_context(viewport={"width": 1100, "height": 800}, color_scheme="dark")
        page = ctx.new_page()
        page.goto(url)
        page.wait_for_selector("#drive-empty")
        load(page, fat32)
        shot(page, "08-dark")
        ctx.close()
        browser.close()

    server.terminate()
    shutil.rmtree(TMP, ignore_errors=True)
    print()
    if failures:
        print("FAILED: %d check(s)" % len(failures))
        for f in failures:
            print("  -", f)
        sys.exit(1)
    print("All browser checks passed.")


if __name__ == "__main__":
    main()
