// The heavy jobs, written once and used two ways: inside a Web Worker (so the page
// stays responsive) and directly on the page where workers are unavailable. Runs in
// Node too, which is how it is tested.
//   runTask(task, { file, opts }, emit, signal) -> result
// `file` is anything blobSource accepts (a File/Blob), or { remote: url, size } for a drive the desktop app serves. `emit` receives
//   { kind: 'progress', phase, done, total } and { kind: 'found', items: [...] }.

import { blobSource, remoteSource } from './source.js';
import { findFiles } from './carve.js';
import { Sha256 } from './sha256.js';
import { MB, checkAbort, yieldUI } from './util.js';

function throttled(emit, ms = 120) {
  let last = 0, pending = null;
  return {
    progress(p) {
      const now = Date.now();
      if (now - last >= ms || p.done >= p.total) { last = now; emit({ kind: 'progress', ...p }); } else pending = p;
    },
    flush() { if (pending) { emit({ kind: 'progress', ...pending }); pending = null; } },
  };
}

export async function runTask(task, { file, opts = {} }, emit, signal) {
  const src = file.remote ? remoteSource(file.remote, file.size) : blobSource(file);   // remote: a drive read by the desktop app
  const th = throttled(emit);

  if (task === 'carve') {
    let batch = [], lastSend = 0;
    const send = () => { if (batch.length) { emit({ kind: 'found', items: batch }); batch = []; } lastSend = Date.now(); };
    try {
      const items = await findFiles(src, {
        ...opts,
        signal,
        onProgress: (p) => th.progress(p),
        onFound: (it) => { batch.push(it); if (batch.length >= 100 || Date.now() - lastSend > 150) send(); },
      });
      return { count: items.length };
    } finally {
      send();
      th.flush();
    }
  }

  if (task === 'hash') {
    const h = new Sha256();
    const CH = 8 * MB;
    for (let pos = 0; pos < src.size; pos += CH) {
      checkAbort(signal);
      h.update(await src.read(pos, Math.min(CH, src.size - pos)));
      th.progress({ phase: 'hash', done: Math.min(pos + CH, src.size), total: src.size });
      await yieldUI();
    }
    th.flush();
    return { sha256: h.hex(), size: src.size };
  }

  throw new Error('Unknown task: ' + task);
}
