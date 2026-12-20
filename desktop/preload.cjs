'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (ch, ...a) => ipcRenderer.invoke(ch, ...a).then((r) => {
  if (r && r.__error) throw Object.assign(new Error(r.message), { code: r.code, name: r.name || 'Error' });
  return r;
});

contextBridge.exposeInMainWorld('yorecoverDesktop', {
  platform: process.platform,
  listDrives: () => call('drives:list'),
  listPhones: () => call('phones:list'),
  openDrive: (path, partId) => call('drive:open', path, partId),
  bad: (id) => call('drive:bad', id),
  close: (id) => call('drive:close', id),
  openCopy: (token) => call('copy:open', token),
  copyMap: (token) => call('copy:map', token),
  imageDrive: (id) => call('image:start', id),
  imageCancel: () => call('image:cancel'),
  onImageProgress: (fn) => {
    const h = (_e, p) => fn(p);
    ipcRenderer.on('image:progress', h);
    return () => ipcRenderer.removeListener('image:progress', h);
  },
  repairInfo: (id) => call('repair:info', id),
  repairHealth: (id) => call('repair:health', id),
  repairRun: (id, opts) => call('repair:run', id, opts),
  repairCancel: () => call('repair:cancel'),
  assessRun: (id) => call('assess:run', id),
  assessCancel: () => call('assess:cancel'),
  osDiagnose: (id) => call('os:diagnose', id),
  osFix: (id, issueId) => call('os:fix', id, issueId),
  osFsCheck: (id, fix) => call('os:fscheck', id, fix === true),
  shortcutScan: (id) => call('shortcut:scan', id),
  shortcutFix: (id) => call('shortcut:fix', id),
  fixDiagnose: (id) => call('fix:diagnose', id),
  fixApply: (id, issueId) => call('fix:apply', id, issueId),
  fixUndo: (id, undoId, force) => call('fix:undo', id, undoId, force),
  onRepairProgress: (fn) => {
    const h = (_e, p) => fn(p);
    ipcRenderer.on('repair:progress', h);
    return () => ipcRenderer.removeListener('repair:progress', h);
  },
  pickFolder: (driveId) => call('pick:folder', driveId),
  pickSaveFile: (name, kind, driveId) => call('pick:file', name, kind, driveId),
  writeOpen: (token, parts) => call('write:open', token, parts),
  write: (wid, chunk) => call('write:chunk', wid, chunk),
  writeClose: (wid, mtimeMs) => call('write:close', wid, mtimeMs),
  writeAbort: (wid) => call('write:abort', wid),
});
