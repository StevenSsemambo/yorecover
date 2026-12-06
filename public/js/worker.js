// Web Worker shim: runs engine tasks off the page's main thread.
import { runTask } from './engine/tasks.js';

let ctrl = null;

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'abort') { if (ctrl) ctrl.abort(); return; }
  if (m.type !== 'run') return;
  ctrl = new AbortController();
  try {
    const result = await runTask(m.task, m.payload, (ev) => self.postMessage({ type: 'event', ev }), ctrl.signal);
    self.postMessage({ type: 'done', result });
  } catch (err) {
    self.postMessage({ type: 'error', name: err && err.name, message: err && err.message });
  } finally {
    ctrl = null;
  }
};
