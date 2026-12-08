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
  pickFolder: (driveId) => call('pick:folder', driveId),
  pickSaveFile: (name, kind, driveId) => call('pick:file', name, kind, driveId),
  writeOpen: (token, parts) => call('write:open', token, parts),
  write: (wid, chunk) => call('write:chunk', wid, chunk),
  writeClose: (wid, mtimeMs) => call('write:close', wid, mtimeMs),
  writeAbort: (wid) => call('write:abort', wid),
});
