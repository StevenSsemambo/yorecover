// Desktop-only helpers. In the browser `D` is null and nothing here runs.
// In the desktop app, window.yorecoverDesktop (desktop/preload.cjs) lists drives and writes files natively;
// the drive's bytes themselves arrive through fetch (see remoteSource in engine/source.js).

export const D = typeof window !== 'undefined' && window.yorecoverDesktop ? window.yorecoverDesktop : null;

const aborted = () => Object.assign(new Error('Cancelled'), { name: 'AbortError' });

// A chunk may be a small view into a big buffer; copy just the view so only those bytes cross to the main process.
const tight = (c) => (c.byteLength === c.buffer.byteLength ? c : c.slice());

/** Saves into a folder chosen in the native dialog. Same interface as FolderSink. */
export class DesktopFolderSink {
  constructor(token, label) { this.token = token; this.label = label; }

  async save(parts, size, mtime, chunks) {
    const { wid, savedAs } = await D.writeOpen(this.token, parts);
    try {
      for await (const c of chunks) await D.write(wid, tight(c));
      await D.writeClose(wid, mtime ? mtime.getTime() : 0);
    } catch (e) {
      try { await D.writeAbort(wid); } catch { /* already gone */ }
      throw e;
    }
    return savedAs;
  }

  async finish(csv, summary) {
    const enc = new TextEncoder();
    for (const [name, text] of [['recovery_report.csv', csv], ['recovery_summary.txt', summary]]) {
      if (typeof text !== 'string') continue;
      const bytes = enc.encode(text);
      await this.save([name], bytes.length, null, (async function* () { yield bytes; })());
    }
  }
}

/** A single output file (ZIP or one recovered file) chosen in the native dialog. Same interface as the web targets. */
export async function desktopTarget(name, kind, driveId) {
  const picked = await D.pickSaveFile(name, kind, driveId);
  if (!picked) throw aborted();
  const { wid } = await D.writeOpen(picked.token, [picked.label]);
  return {
    label: picked.label,
    write: (c) => D.write(wid, tight(c)),
    close: () => D.writeClose(wid, 0),
    abort: () => D.writeAbort(wid),
  };
}

export async function pickDesktopFolder(driveId) {
  const f = await D.pickFolder(driveId);
  if (!f) throw aborted();
  return new DesktopFolderSink(f.token, f.label);
}
