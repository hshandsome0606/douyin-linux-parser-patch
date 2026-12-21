'use strict'

// dy-parser-preload.js —— 解析下载窗口的安全预加载桥接（contextIsolation: true）

const { contextBridge, ipcRenderer } = require('electron')

function subscribe (channel, cb) {
  if (typeof cb !== 'function') return () => {}
  const handler = (_event, data) => cb(data)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('dyParser', {
  getState: () => ipcRenderer.invoke('dy-parser:get-state'),
  readClipboard: () => ipcRenderer.invoke('dy-parser:read-clipboard'),
  parse: (rawInput, mode) => ipcRenderer.invoke('dy-parser:parse', { rawInput, mode }),
  parseCurrent: () => ipcRenderer.invoke('dy-parser:parse-current'),
  download: (item, targetType) => ipcRenderer.invoke('dy-parser:download', { item, targetType }),
  cancel: () => ipcRenderer.invoke('dy-parser:cancel'),
  openInApp: (canonicalUrl) => ipcRenderer.invoke('dy-parser:open-in-app', canonicalUrl),
  pickDir: () => ipcRenderer.invoke('dy-parser:pick-dir'),
  openDir: () => ipcRenderer.invoke('dy-parser:open-dir'),
  showFile: (filePath) => ipcRenderer.invoke('dy-parser:show-file', filePath),
  onProgress: (cb) => subscribe('dy-parser:progress', cb),
  onTrigger: (cb) => subscribe('dy-parser:trigger', cb)
})
