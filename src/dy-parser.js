'use strict'

// dy-parser.js —— Electron 主进程薄协调层（窗口管理、IPC 注册、按钮注入、快捷键）
// 具体解析编排见 dy-parser-session.js；下载与通知见 dy-parser-downloader.js。

const { BrowserWindow, ipcMain, clipboard, dialog, shell, session } = require('electron')
const path = require('path')
const fs = require('fs')

const { buildShareBtnScript } = require('./dy-share-btn.js')
const { buildParseBannerScript } = require('./dy-parse-banner.js')
const { createDownloader } = require('./dy-parser-downloader.js')
const {
  extractCurrentPageTarget,
  parseInput,
  executeQuickDownload
} = require('./dy-parser-session.js')
const {
  readDownloadDir,
  writeDownloadDir,
  downloadLogPath,
  logLine
} = require('./dy-bridge-main.js')

let mainWinRef = null
let storeRef = null
let downloader = null
let parserWin = null
let initialized = false
let lastQuickL0 = null

function pLog (...args) {
  const msg = args.map((a) => {
    if (typeof a === 'string') return a
    try { return JSON.stringify(a) } catch { return String(a) }
  }).join(' ')
  try { logLine(`[dy-parser] ${msg}`) } catch { /* 忽略日志错误 */ }
}

function sendToRenderer (sender, channel, payload) {
  try {
    if (sender && !sender.isDestroyed()) sender.send(channel, payload)
  } catch { /* 窗口可能已关闭 */ }
}

function createParserWindow () {
  const win = new BrowserWindow({
    width: 560,
    height: 680,
    minWidth: 480,
    minHeight: 520,
    title: '抖音链接解析下载（无水印）',
    backgroundColor: '#161823',
    autoHideMenuBar: true,
    show: false,
    icon: path.join(__dirname, 'douyin.png'),
    webPreferences: {
      preload: path.join(__dirname, 'dy-parser-preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webSecurity: true
    }
  })

  win.setMenuBarVisibility(false)
  win.loadFile(path.join(__dirname, 'dy-parser-ui.html')).catch((err) => {
    pLog('load parser UI failed:', err && err.message)
  })
  win.on('closed', () => {
    if (parserWin === win) parserWin = null
  })
  return win
}

function openParserWindow (options = {}) {
  const trigger = options.autoCurrent ? 'current' : (options.autoClipboard ? 'clipboard' : '')
  if (parserWin && !parserWin.isDestroyed()) {
    if (parserWin.isMinimized()) parserWin.restore()
    parserWin.show()
    parserWin.focus()
    if (trigger) sendToRenderer(parserWin.webContents, 'dy-parser:trigger', trigger)
    return parserWin
  }

  parserWin = createParserWindow()
  parserWin.once('ready-to-show', () => {
    if (!parserWin || parserWin.isDestroyed()) return
    parserWin.show()
    parserWin.focus()
  })
  if (trigger) {
    parserWin.webContents.once('did-finish-load', () => {
      if (!parserWin || parserWin.isDestroyed()) return
      sendToRenderer(parserWin.webContents, 'dy-parser:trigger', trigger)
    })
  }
  return parserWin
}

function destroyParserWindow () {
  if (downloader) downloader.cancelDownload()
  if (parserWin && !parserWin.isDestroyed()) {
    parserWin.destroy()
    parserWin = null
  }
}

function registerIpcHandlers () {
  const handle = (ch, fn) => {
    ipcMain.removeHandler(ch)
    ipcMain.handle(ch, fn)
  }

  handle('dy-parser:get-state', () => ({
    downloadDir: readDownloadDir(storeRef),
    logPath: downloadLogPath()
  }))

  handle('dy-parser:read-clipboard', () => clipboard.readText() || '')

  handle('dy-parser:parse', async (_event, payload = {}) => {
    return await parseInput(payload.rawInput, { mode: payload.mode || 'auto', log: pLog })
  })

  handle('dy-parser:parse-current', async () => {
    const target = await extractCurrentPageTarget(mainWinRef)
    const item = await parseInput(target.awemeId, { mode: 'auto', log: pLog })
    return { target, item }
  })

  handle('dy-parser:download', async (event, payload = {}) => {
    return await downloader.downloadParsedMedia(event.sender, payload)
  })

  handle('dy-parser:quick-download', async (event, payload = {}) => {
    const reqId = String(payload.reqId || '')
    const sendProg = (p) => sendToRenderer(event.sender, 'dy-parser:quick-progress', { reqId, ...p })
    const shouldToastOs = () => !mainWinRef || mainWinRef.isDestroyed() || !mainWinRef.isVisible() || mainWinRef.isMinimized()
    try {
      let l0Payload = payload.l0
      if (payload.isRetry) {
        if (!lastQuickL0) {
          throw new Error('没有可重试的解析记录，请在视频分享浮窗重新点击解析')
        }
        l0Payload = lastQuickL0
      } else if (l0Payload) {
        lastQuickL0 = l0Payload
      }
      sendProg({ state: 'parsing', percent: 0, message: '正在解析当前作品…' })
      const res = await executeQuickDownload({
        l0Payload,
        mainWin: mainWinRef,
        log: pLog,
        onStage: (msg) => sendProg({ state: 'parsing', percent: 0, message: msg }),
        downloadFn: (item, opts = {}) => downloader.downloadParsedMedia(event.sender, {
          item,
          targetType: item.type === 'images' ? 'images' : 'video',
          progressChannel: 'dy-parser:quick-progress',
          reqId,
          suppressFailureEmit: !!opts.suppressFailureEmit
        })
      })
      const usedItem = res.item
      // 主窗口可见时已由右上角原生风格横幅提示，仅在窗口隐藏/最小化时补发系统通知
      if (shouldToastOs()) {
        if (res.ok && res.savePath) {
          downloader.notifyDesktop(
            '抖音无水印下载完成',
            `${path.basename(res.savePath)}\n来源：${downloader.sourceLabel(usedItem?.source)}`
          )
        } else if (!res.cancelled && res.error) {
          downloader.notifyDesktop('抖音解析下载失败', res.error)
        }
      }
      return { ok: !!res.ok, cancelled: !!res.cancelled, savePath: res.savePath || '', error: res.error || '', source: usedItem?.source || '' }
    } catch (err) {
      const msg = (err && err.message) || String(err)
      pLog('quick-download failed:', msg)
      sendProg({ state: 'failed', percent: 0, message: msg })
      if (shouldToastOs()) downloader.notifyDesktop('抖音解析下载失败', msg)
      return { ok: false, error: msg }
    }
  })

  handle('dy-parser:cancel', () => downloader.cancelDownload())

  handle('dy-parser:open-in-app', (_event, canonicalUrl) => {
    if (typeof canonicalUrl !== 'string' || !/^https:\/\/www\.douyin\.com\//i.test(canonicalUrl)) {
      return false
    }
    if (mainWinRef && !mainWinRef.isDestroyed()) {
      if (mainWinRef.isMinimized()) mainWinRef.restore()
      mainWinRef.show()
      mainWinRef.focus()
      mainWinRef.loadURL(canonicalUrl)
      return true
    }
    return false
  })

  handle('dy-parser:pick-dir', async () => {
    const owner = (parserWin && !parserWin.isDestroyed()) ? parserWin : undefined
    const opts = {
      title: '选择抖音解析下载目录',
      buttonLabel: '选择此目录',
      defaultPath: readDownloadDir(storeRef),
      properties: ['openDirectory', 'createDirectory']
    }
    const res = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts)
    if (!res || res.canceled || !res.filePaths || !res.filePaths[0]) {
      return { ok: false, canceled: true, downloadDir: readDownloadDir(storeRef) }
    }
    const writeRes = writeDownloadDir(storeRef, res.filePaths[0])
    return { ok: writeRes.ok, error: writeRes.error || '', downloadDir: readDownloadDir(storeRef) }
  })

  handle('dy-parser:open-dir', async () => {
    const dir = readDownloadDir(storeRef)
    try { fs.mkdirSync(dir, { recursive: true }) } catch { /* 交给 openPath */ }
    await shell.openPath(dir)
    return true
  })

  handle('dy-parser:show-file', (_event, filePath) => {
    if (!downloader.hasCompletedPath(filePath)) return false
    if (!fs.existsSync(filePath)) return false
    try {
      if (fs.statSync(filePath).isDirectory()) shell.openPath(filePath)
      else shell.showItemInFolder(filePath)
      return true
    } catch {
      return false
    }
  })
}

function injectUiEnhancements (wc) {
  if (!wc || wc.isDestroyed()) return
  wc.executeJavaScript(buildShareBtnScript()).catch((err) => {
    pLog('injectShareButton failed:', err && err.message)
  })
  wc.executeJavaScript(buildParseBannerScript()).catch((err) => {
    pLog('injectParseBanner failed:', err && err.message)
  })
}

function initParser ({ win, store }) {
  mainWinRef = win
  storeRef = store
  downloader = createDownloader({ store, session, log: pLog })

  if (!initialized) {
    initialized = true
    registerIpcHandlers()
    pLog('parser module initialized')
  }

  if (win && !win.isDestroyed()) {
    win.webContents.on('did-finish-load', () => injectUiEnhancements(win.webContents))
    if (!win.webContents.isLoading()) injectUiEnhancements(win.webContents)
    win.webContents.on('before-input-event', (event, input) => {
      if (
        input.type === 'keyDown' &&
        input.control &&
        input.shift &&
        !input.alt &&
        String(input.key || '').toLowerCase() === 'd'
      ) {
        event.preventDefault()
        openParserWindow({ autoCurrent: true })
      }
    })
  }

  return { openParserWindow, destroyParserWindow }
}

module.exports = {
  initParser,
  openParserWindow,
  destroyParserWindow
}
