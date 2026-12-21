'use strict'

// dy-parser-downloader.js —— 媒体下载引擎与系统桌面通知（复用 dy-bridge-main.js）

const { exec } = require('child_process')
const path = require('path')
const fs = require('fs')

const {
  MOBILE_UA,
  DESKTOP_UA,
  sanitizeFileName,
  uniquePath,
  inferExtFromUrl
} = require('./dy-parser-core.js')

function loadBridge (injected) {
  return injected || require('./dy-bridge-main.js')
}

function shq (s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

function notifyDesktop (title, body) {
  if (process.platform !== 'linux') return
  const parts = [shq(title)]
  if (body) parts.push(shq(body))
  parts.push('--app-name=抖音', '--icon=douyin')
  exec('notify-send ' + parts.join(' '), () => {})
}

function sourceLabel (src) {
  if (src === 'L0-memory') return 'L0 零请求直取'
  if (src === 'L2-session') return 'L2 会话兜底'
  return 'L1 免登录直解'
}

// 根据来源与媒体类型构造下载策略梯度：
// - L1 免登录来源优先用 node-https + 移动端 UA（不携带会话 Cookie）
// - L0 / L2 会话来源优先用 Electron Chromium 网络栈（保留真实 TLS 指纹与会话 Cookie，兼容 web-prime）
function buildDownloadStrategies ({ isVideo = true, source = '', sessionUa = '', cookieHeader = '' } = {}) {
  const desktopUa = sessionUa || DESKTOP_UA
  const electronSession = {
    label: 'electron-session',
    via: 'electron-net/follow',
    headers: {
      'User-Agent': desktopUa,
      Referer: 'https://www.douyin.com/',
      Origin: 'https://www.douyin.com'
    }
  }
  const mobileClean = {
    label: 'mobile-no-referer',
    via: 'node-https',
    headers: { 'User-Agent': MOBILE_UA }
  }
  const desktopNode = {
    label: 'desktop-referer-cookie',
    via: 'node-https',
    headers: {
      'User-Agent': desktopUa,
      Referer: 'https://www.douyin.com/',
      Origin: 'https://www.douyin.com',
      ...(cookieHeader ? { Cookie: cookieHeader } : {})
    }
  }

  if (!isVideo) {
    return [
      { label: 'desktop-no-referer', via: 'node-https', headers: { 'User-Agent': DESKTOP_UA } },
      electronSession
    ]
  }
  if (source === 'L1-share') {
    return [mobileClean, electronSession, desktopNode]
  }
  return [electronSession, mobileClean, desktopNode]
}

function buildBaseName (item) {
  const id = sanitizeFileName(item.awemeId || String(Date.now()), 'douyin', 32)
  const title = sanitizeFileName(item.title || item.author?.nickname || 'douyin', 'douyin', 60)
  return `${title}_${id}`
}

function defaultLog (bridgeLog, ...args) {
  const msg = args.map((a) => {
    if (typeof a === 'string') return a
    try { return JSON.stringify(a) } catch { return String(a) }
  }).join(' ')
  try { bridgeLog(`[dy-parser] ${msg}`) } catch { /* 忽略日志错误 */ }
}

function sendToRenderer (sender, channel, payload) {
  try {
    if (sender && !sender.isDestroyed()) sender.send(channel, payload)
  } catch { /* 窗口可能已关闭 */ }
}

function createDownloader ({ store, session, bridge: injectedBridge, log } = {}) {
  const {
    readDownloadDir,
    sessionCookieHeader,
    netDownloadToFile,
    logLine
  } = loadBridge(injectedBridge)
  const writeLog = typeof log === 'function' ? log : (...args) => defaultLog(logLine, ...args)
  let activeTask = null
  let taskSeq = 0
  const completedPaths = new Set()

  function downloadSingleFileOnce ({ url, savePath, via, headers, onProgress }) {
    return new Promise((resolve) => {
      let handle = null
      const cancel = () => { if (handle) handle.cancel() }
      handle = netDownloadToFile({
        url,
        savePath,
        via,
        headers,
        onProgress: (receivedBytes, totalBytes) => {
          if (typeof onProgress === 'function') onProgress(receivedBytes, totalBytes)
        },
        onDone: (res) => resolve(res)
      })
      if (activeTask) activeTask.currentCancel = cancel
    })
  }

  async function downloadWithLadder ({ urls, savePath, isVideo, source, onProgress }) {
    const candidates = Array.isArray(urls) ? urls.filter(Boolean) : []
    if (candidates.length === 0) {
      return { ok: false, error: '没有可用的下载地址' }
    }

    let sessionUa = ''
    try {
      sessionUa = session && session.defaultSession ? session.defaultSession.getUserAgent() : ''
    } catch { /* 使用默认 UA */ }

    let lastErr = '下载失败'
    for (const url of candidates) {
      if (activeTask && activeTask.cancelled) return { ok: false, error: 'cancelled' }

      const cookieHeader = source === 'L1-share' ? '' : (await sessionCookieHeader(url) || '')
      const strategies = buildDownloadStrategies({ isVideo, source, sessionUa, cookieHeader })

      for (const strat of strategies) {
        if (activeTask && activeTask.cancelled) return { ok: false, error: 'cancelled' }
        writeLog(`download try [${strat.label}|${strat.via}]`, url.slice(0, 120))
        const res = await downloadSingleFileOnce({
          url,
          savePath,
          via: strat.via,
          headers: strat.headers,
          onProgress
        })
        if (res.ok) return res
        if (res.error === 'cancelled' || (activeTask && activeTask.cancelled)) {
          return { ok: false, error: 'cancelled' }
        }
        lastErr = `[${strat.label}] ${res.error || 'unknown error'}`
        writeLog('download strategy failed:', lastErr)
      }
    }
    return { ok: false, error: lastErr }
  }

  async function downloadParsedMedia (sender, { item, targetType = 'video', progressChannel = 'dy-parser:progress', reqId = '', suppressFailureEmit = false }) {
    if (!item || typeof item !== 'object') {
      throw new Error('没有可下载的解析结果')
    }
    if (activeTask && !activeTask.done) {
      throw new Error('当前已有下载任务在进行中，请先等待完成或点击取消')
    }

    const downloadDir = readDownloadDir(store)
    fs.mkdirSync(downloadDir, { recursive: true })

    const taskId = ++taskSeq
    const task = { taskId, cancelled: false, done: false, currentCancel: null }
    activeTask = task

    const emit = (payload) => sendToRenderer(sender, progressChannel, {
      taskId,
      mediaType: targetType,
      ...(reqId ? { reqId } : {}),
      ...payload
    })

    try {
      const baseName = buildBaseName(item)

      if (targetType === 'video') {
        const urls = (Array.isArray(item.videoCandidates) && item.videoCandidates.length > 0)
          ? item.videoCandidates
          : [item.videoUrl].filter(Boolean)
        const savePath = uniquePath(path.join(downloadDir, `${baseName}.mp4`))
        emit({ state: 'downloading', receivedBytes: 0, totalBytes: 0, percent: 0, message: '正在连接视频流…', savePath })

        const res = await downloadWithLadder({
          urls,
          savePath,
          isVideo: true,
          source: item.source,
          onProgress: (receivedBytes, totalBytes) => {
            const percent = totalBytes > 0 ? Math.min(99, Math.floor((receivedBytes / totalBytes) * 100)) : 0
            emit({ state: 'downloading', receivedBytes, totalBytes, percent, message: '正在下载视频…', savePath })
          }
        })

        if (res.ok) {
          completedPaths.add(savePath)
          writeLog('video download completed:', savePath, res.received)
          emit({ state: 'completed', receivedBytes: res.received, totalBytes: res.total, percent: 100, message: '下载完成', savePath })
          return { ok: true, savePath }
        }
        if (res.error === 'cancelled' || task.cancelled) {
          emit({ state: 'cancelled', receivedBytes: 0, totalBytes: 0, percent: 0, message: '已取消下载' })
          return { ok: false, cancelled: true }
        }
        if (!suppressFailureEmit) {
          emit({ state: 'failed', receivedBytes: 0, totalBytes: 0, percent: 0, message: `下载失败：${res.error}` })
        }
        return { ok: false, error: res.error }
      }

      if (targetType === 'audio') {
        const audioUrl = item.music && item.music.url
        if (!audioUrl) throw new Error('该作品没有可下载的独立音频')
        const ext = inferExtFromUrl(audioUrl, '.mp3')
        const savePath = uniquePath(path.join(downloadDir, `${baseName}_bgm${ext}`))
        emit({ state: 'downloading', receivedBytes: 0, totalBytes: 0, percent: 0, message: '正在下载原声…', savePath })

        const res = await downloadWithLadder({
          urls: [audioUrl],
          savePath,
          isVideo: false,
          source: item.source,
          onProgress: (receivedBytes, totalBytes) => {
            const percent = totalBytes > 0 ? Math.min(99, Math.floor((receivedBytes / totalBytes) * 100)) : 0
            emit({ state: 'downloading', receivedBytes, totalBytes, percent, message: '正在下载原声…', savePath })
          }
        })

        if (res.ok) {
          completedPaths.add(savePath)
          writeLog('audio download completed:', savePath, res.received)
          emit({ state: 'completed', receivedBytes: res.received, totalBytes: res.total, percent: 100, message: '原声下载完成', savePath })
          return { ok: true, savePath }
        }
        if (res.error === 'cancelled' || task.cancelled) {
          emit({ state: 'cancelled', receivedBytes: 0, totalBytes: 0, percent: 0, message: '已取消下载' })
          return { ok: false, cancelled: true }
        }
        if (!suppressFailureEmit) {
          emit({ state: 'failed', receivedBytes: 0, totalBytes: 0, percent: 0, message: `原声下载失败：${res.error}` })
        }
        return { ok: false, error: res.error }
      }

      if (targetType === 'images') {
        const imgs = Array.isArray(item.images) ? item.images : []
        if (imgs.length === 0) throw new Error('该作品不包含图集图片')

        const folder = uniquePath(path.join(downloadDir, baseName))
        fs.mkdirSync(folder, { recursive: true })

        const jobs = []
        imgs.forEach((img, idx) => {
          const num = String(idx + 1).padStart(2, '0')
          if (img.url) {
            jobs.push({
              label: `图片 ${num}`,
              urls: [img.url],
              savePath: path.join(folder, `${num}${inferExtFromUrl(img.url, '.jpg')}`),
              isVideo: false
            })
          }
          if (img.livePhotoUrl) {
            jobs.push({
              label: `实况 ${num}`,
              urls: [img.livePhotoUrl],
              savePath: path.join(folder, `${num}_live.mp4`),
              isVideo: true
            })
          }
        })
        if (item.music && item.music.url) {
          jobs.push({
            label: '背景音乐',
            urls: [item.music.url],
            savePath: path.join(folder, `bgm${inferExtFromUrl(item.music.url, '.mp3')}`),
            isVideo: false
          })
        }

        let doneCount = 0
        const failures = []
        for (const job of jobs) {
          if (task.cancelled) {
            emit({ state: 'cancelled', receivedBytes: doneCount, totalBytes: jobs.length, percent: 0, message: '已取消批量下载' })
            return { ok: false, cancelled: true }
          }
          emit({
            state: 'downloading',
            receivedBytes: doneCount,
            totalBytes: jobs.length,
            percent: Math.floor((doneCount / jobs.length) * 100),
            message: `正在下载 ${job.label} (${doneCount + 1}/${jobs.length})…`,
            savePath: folder
          })
          const res = await downloadWithLadder({
            urls: job.urls,
            savePath: job.savePath,
            isVideo: job.isVideo,
            source: item.source,
            onProgress: () => {}
          })
          if (res.ok) {
            doneCount += 1
          } else if (res.error === 'cancelled' || task.cancelled) {
            emit({ state: 'cancelled', receivedBytes: doneCount, totalBytes: jobs.length, percent: 0, message: '已取消批量下载' })
            return { ok: false, cancelled: true }
          } else {
            failures.push(`${job.label}: ${res.error}`)
          }
        }

        if (doneCount > 0) {
          completedPaths.add(folder)
          const msg = failures.length === 0
            ? `图集下载完成（共 ${doneCount} 个文件）`
            : `图集下载完成（成功 ${doneCount}/${jobs.length}，失败 ${failures.length}）`
          writeLog('images download completed:', folder, msg)
          emit({
            state: 'completed',
            receivedBytes: doneCount,
            totalBytes: jobs.length,
            percent: 100,
            message: msg,
            savePath: folder
          })
          return { ok: true, savePath: folder, failures }
        }
        const errMsg = failures.join('; ') || '图集全部文件下载失败'
        writeLog('images download failed:', folder, errMsg)
        if (!suppressFailureEmit) {
          emit({
            state: 'failed',
            receivedBytes: doneCount,
            totalBytes: jobs.length,
            percent: 0,
            message: `图集下载失败：${errMsg}`,
            savePath: folder
          })
        }
        return { ok: false, error: errMsg, savePath: folder, failures }
      }

      throw new Error(`未知下载类型：${targetType}`)
    } finally {
      task.done = true
      if (activeTask === task) activeTask = null
    }
  }

  function cancelDownload () {
    if (!activeTask || activeTask.done) return false
    activeTask.cancelled = true
    if (typeof activeTask.currentCancel === 'function') {
      try { activeTask.currentCancel() } catch { /* 忽略 */ }
    }
    return true
  }

  function hasCompletedPath (filePath) {
    return typeof filePath === 'string' && completedPaths.has(filePath)
  }

  return {
    downloadParsedMedia,
    cancelDownload,
    hasCompletedPath,
    notifyDesktop,
    sourceLabel
  }
}

module.exports = {
  createDownloader,
  buildDownloadStrategies,
  notifyDesktop,
  sourceLabel
}
