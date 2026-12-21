'use strict'

// dy-parser-session.js —— L0 / L1 / L2 解析调度、L2 冷却锁与当前页探测
// 将 createL2Guard 与 executeQuickDownload 保持为纯依赖注入函数，方便离线单测。

const {
  extractInputTarget,
  parseVideoIdFromUrl,
  resolveShortLink,
  normalizeAwemeDetail,
  normalizeL0Payload,
  hasOnlyRestrictedPrimeUrls,
  parseDouyinL1
} = require('./dy-parser-core.js')

const DEFAULT_L2_COOLDOWN_MS = 8000

// L2 单并发 + 冷却保护器（零 Electron 依赖，可直接单测）
function createL2Guard ({ cooldownMs = DEFAULT_L2_COOLDOWN_MS, now = Date.now } = {}) {
  let inFlight = false
  let lastAt = 0

  function acquire () {
    if (inFlight) {
      throw new Error('已有会话解析任务正在进行，请稍候')
    }
    const elapsed = now() - lastAt
    if (lastAt > 0 && elapsed < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - elapsed) / 1000)
      throw new Error(`触发频率保护：请等待 ${waitSec} 秒后再使用会话解析（保护账号安全）`)
    }
    inFlight = true
    let released = false
    return function release () {
      if (released) return
      released = true
      inFlight = false
      lastAt = now()
    }
  }

  function reset () {
    inFlight = false
    lastAt = 0
  }

  function state () {
    return { inFlight, lastAt }
  }

  return { acquire, reset, state }
}

const defaultL2Guard = createL2Guard({ cooldownMs: DEFAULT_L2_COOLDOWN_MS })

// 从主窗口当前页面提取正在播放/展示的作品 ID
async function extractCurrentPageTarget (mainWin) {
  if (!mainWin || mainWin.isDestroyed()) {
    throw new Error('主窗口不可用')
  }
  const pageUrl = mainWin.webContents.getURL() || ''
  const fromUrl = parseVideoIdFromUrl(pageUrl)
  if (fromUrl.awemeId) {
    return { awemeId: fromUrl.awemeId, isNoteHint: fromUrl.isNoteHint, pageUrl }
  }

  const probeScript = `(() => {
    const isId = (v) => typeof v === 'string' && /^\\d{15,22}$/.test(v)
    const videos = Array.from(document.querySelectorAll('video'))
    const pickScore = (v) => {
      const r = v.getBoundingClientRect()
      const vw = Math.max(window.innerWidth, 1)
      const vh = Math.max(window.innerHeight, 1)
      const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0))
      const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0))
      const area = ix * iy
      if (area <= 0) return -1
      return ((!v.paused && v.readyState >= 2) ? 1e9 : 0) + area
    }
    videos.sort((a, b) => pickScore(b) - pickScore(a))
    const ordered = videos.filter((v) => pickScore(v) > 0)

    const extractFromHref = (href) => {
      if (!href) return ''
      const m = String(href).match(/\\/(?:video|note)\\/(\\d{15,22})/) || String(href).match(/[?&]modal_id=(\\d{15,22})/)
      return m ? m[1] : ''
    }

    const extractFromObj = (obj, seen = new Set(), depth = 0) => {
      if (!obj || typeof obj !== 'object' || depth > 4 || seen.has(obj)) return ''
      seen.add(obj)
      for (const key of ['awemeId', 'aweme_id']) {
        const val = obj[key]
        if (typeof val === 'number' && isId(String(val))) return String(val)
        if (isId(val)) return val
      }
      for (const nested of ['awemeInfo', 'awemeDetail', 'data', 'videoInfo']) {
        if (obj[nested] && typeof obj[nested] === 'object') {
          const hit = extractFromObj(obj[nested], seen, depth + 1)
          if (hit) return hit
        }
      }
      return ''
    }

    for (const v of ordered) {
      let el = v
      for (let i = 0; i < 15 && el; i++) {
        const vidAttr = el.getAttribute && (el.getAttribute('data-e2e-vid') || el.getAttribute('data-aweme-id'))
        if (isId(vidAttr)) return vidAttr
        if (el.querySelectorAll) {
          const links = el.querySelectorAll('a[href*="/video/"], a[href*="/note/"], a[href*="modal_id="]')
          if (links.length === 1) {
            const fromLink = extractFromHref(links[0].getAttribute('href'))
            if (fromLink) return fromLink
          }
        }
        const keys = Object.keys(el)
        const propsKey = keys.find((k) => k.startsWith('__reactProps$'))
        if (propsKey) {
          const hit = extractFromObj(el[propsKey])
          if (hit) return hit
        }
        const fiberKey = keys.find((k) => k.startsWith('__reactFiber$'))
        if (fiberKey) {
          let fiber = el[fiberKey]
          for (let f = 0; f < 8 && fiber; f++) {
            const hit = extractFromObj(fiber.memoizedProps)
            if (hit) return hit
            fiber = fiber.return
          }
        }
        el = el.parentElement
      }
    }

    const activeLink = document.querySelector('[data-e2e="feed-active-video"] [data-e2e-vid]')
    if (activeLink) {
      const id = activeLink.getAttribute('data-e2e-vid')
      if (isId(id)) return id
    }
    return ''
  })()`

  let detectedId = ''
  try {
    detectedId = await mainWin.webContents.executeJavaScript(probeScript)
  } catch { /* 忽略探测异常 */ }

  if (!detectedId) {
    throw new Error('未能从当前页面识别到正在播放的作品 ID，请先打开视频详情页或复制分享链接粘贴解析')
  }
  return { awemeId: String(detectedId), isNoteHint: false, pageUrl }
}

// L2 会话兜底：仅在需要时 require Electron 的 BrowserWindow（保持模块可离线单测）
function parseDouyinL2 (awemeId, { isNoteHint = false, timeoutMs = 15000, guard = defaultL2Guard, log = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const cleanId = String(awemeId || '').trim()
    if (!/^\d{15,22}$/.test(cleanId)) {
      return reject(new Error('L2 解析需要有效的作品 ID'))
    }

    let release
    try {
      release = guard.acquire()
    } catch (err) {
      return reject(err)
    }

    const { BrowserWindow } = require('electron')
    const targetUrl = `https://www.douyin.com/${isNoteHint ? 'note' : 'video'}/${cleanId}`
    log('L2 session fallback start:', targetUrl)

    const hiddenWin = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      skipTaskbar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        autoplayPolicy: 'document-user-activation-required'
      }
    })
    hiddenWin.webContents.setAudioMuted(true)

    let settled = false
    let overallTimer = null
    let fallbackProbeTimer = null
    const trackedReqIds = new Set()

    const cleanup = () => {
      release()
      if (overallTimer) { clearTimeout(overallTimer); overallTimer = null }
      if (fallbackProbeTimer) { clearTimeout(fallbackProbeTimer); fallbackProbeTimer = null }
      try {
        if (!hiddenWin.isDestroyed() && hiddenWin.webContents.debugger.isAttached()) {
          hiddenWin.webContents.debugger.detach()
        }
      } catch { /* 忽略 detach 异常 */ }
      try {
        if (!hiddenWin.isDestroyed()) hiddenWin.destroy()
      } catch { /* 忽略 destroy 异常 */ }
    }

    const finishOk = (detail) => {
      if (settled) return
      settled = true
      try {
        const normalized = normalizeAwemeDetail(detail, 'L2-session')
        if (!normalized.awemeId) normalized.awemeId = cleanId
        if (!normalized.canonicalUrl) normalized.canonicalUrl = targetUrl
        if (normalized.type === 'video' && !normalized.videoUrl) {
          throw new Error('L2 会话响应中未找到可用视频直链')
        }
        if (normalized.type === 'images' && normalized.images.length === 0) {
          throw new Error('L2 会话响应中未找到可用图集地址')
        }
        log('L2 session fallback success:', normalized.awemeId, normalized.type)
        cleanup()
        resolve(normalized)
      } catch (err) {
        cleanup()
        reject(err)
      }
    }

    const finishErr = (err) => {
      if (settled) return
      settled = true
      log('L2 session fallback failed:', err && err.message)
      cleanup()
      reject(err instanceof Error ? err : new Error(String(err)))
    }

    overallTimer = setTimeout(() => {
      finishErr(new Error(`L2 会话解析超时 (${Math.round(timeoutMs / 1000)}s)，请确认客户端内可正常打开该作品或已登录`))
    }, timeoutMs)

    const dbg = hiddenWin.webContents.debugger
    try {
      dbg.attach('1.3')
      dbg.sendCommand('Network.enable').catch((err) => {
        log('Network.enable failed:', err && err.message)
      })
    } catch (err) {
      return finishErr(new Error(`L2 CDP 挂载失败：${err.message}`))
    }

    dbg.on('message', async (_event, method, params) => {
      if (settled) return
      if (method === 'Network.responseReceived') {
        const url = params?.response?.url || ''
        const status = params?.response?.status || 0
        if (
          status === 200 &&
          (
            /\/aweme\/v1\/web\/aweme\/detail\//i.test(url) ||
            /\/web\/api\/v2\/aweme\/(iteminfo|slidesinfo)/i.test(url)
          )
        ) {
          trackedReqIds.add(params.requestId)
        }
      } else if (method === 'Network.loadingFinished' && trackedReqIds.has(params.requestId)) {
        trackedReqIds.delete(params.requestId)
        try {
          const bodyRes = await dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId })
          const rawText = bodyRes.base64Encoded
            ? Buffer.from(bodyRes.body, 'base64').toString('utf8')
            : String(bodyRes.body || '')
          const json = JSON.parse(rawText)
          const detail = json.aweme_detail || (Array.isArray(json.aweme_details) && json.aweme_details[0]) || (Array.isArray(json.item_list) && json.item_list[0])
          if (detail) finishOk(detail)
        } catch (err) {
          log('L2 Network.getResponseBody parse error:', err && err.message)
        }
      }
    })

    hiddenWin.webContents.on('did-finish-load', () => {
      if (settled || fallbackProbeTimer) return
      fallbackProbeTimer = setTimeout(async () => {
        if (settled || hiddenWin.isDestroyed()) return
        try {
          const data = await hiddenWin.webContents.executeJavaScript(`(() => {
            try {
              const el = document.getElementById('RENDER_DATA')
              if (el && el.textContent) {
                const parsed = JSON.parse(decodeURIComponent(el.textContent))
                const stack = [parsed]
                while (stack.length) {
                  const cur = stack.pop()
                  if (!cur || typeof cur !== 'object') continue
                  if (cur.aweme && cur.aweme.detail && cur.aweme.detail.aweme_id) return cur.aweme.detail
                  if (cur.awemeDetail && cur.awemeDetail.aweme_id) return cur.awemeDetail
                  if (cur.aweme_id && (cur.video || cur.images)) return cur
                  for (const k of Object.keys(cur)) stack.push(cur[k])
                }
              }
            } catch {}
            try {
              const rd = window._ROUTER_DATA
              if (rd && rd.loaderData) {
                for (const k of Object.keys(rd.loaderData)) {
                  const item = rd.loaderData[k]?.videoInfoRes?.item_list?.[0]
                  if (item) return item
                }
              }
            } catch {}
            return null
          })()`)
          if (data) finishOk(data)
        } catch { /* 等待 CDP 或超时 */ }
      }, 2000)
    })

    hiddenWin.webContents.on('did-fail-load', (_e, errorCode, errorDesc, _url, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return
      finishErr(new Error(`L2 页面加载失败 (${errorCode})：${errorDesc}`))
    })

    hiddenWin.loadURL(targetUrl).catch((err) => {
      finishErr(new Error(`L2 loadURL 失败：${err.message}`))
    })
  })
}

async function parseInput (rawInput, { mode = 'auto', parseL1Fn = parseDouyinL1, parseL2Fn = parseDouyinL2, log = () => {} } = {}) {
  const input = String(rawInput || '').trim()
  if (!input) throw new Error('请输入抖音分享链接、口令或作品 ID')

  if (mode === 'l2') {
    const target = extractInputTarget(input)
    let awemeId = target.awemeId || ''
    let isNoteHint = !!target.isNoteHint
    if (target.kind === 'short') {
      const expanded = await resolveShortLink(target.url)
      awemeId = expanded.awemeId
      isNoteHint = expanded.isNoteHint
    }
    return await parseL2Fn(awemeId, { isNoteHint, log })
  }

  try {
    return await parseL1Fn(input)
  } catch (err) {
    if (err && err.code === 'L1_NEED_L2' && err.awemeId) {
      log('L1 failed, falling back to L2:', err.message, 'awemeId=', err.awemeId)
      try {
        return await parseL2Fn(err.awemeId, { isNoteHint: err.isNoteHint, log })
      } catch (l2Err) {
        throw new Error(`L1 与 L2 均解析失败。\n• L1：${err.message}\n• L2：${l2Err.message}`)
      }
    }
    throw err
  }
}

// 一键快速下载编排（纯依赖注入，便于单元测试）：
// 1. 优先尝试 L0 零额外请求直取并直接下载
// 2. 若 L0 直链下载失败（如 web-prime 403）且拿到了 awemeId，自动降级到免 Cookie 的 L1 再下载
// 3. 若 L0 未命中，按 awemeId 走 L1 → L2（带冷却）解析后下载
async function executeQuickDownload ({
  l0Payload,
  mainWin,
  downloadFn,
  parseL1Fn = parseDouyinL1,
  parseL2Fn = parseDouyinL2,
  extractTargetFn = extractCurrentPageTarget,
  onStage = () => {},
  log = () => {}
}) {
  const l0Item = normalizeL0Payload(l0Payload)
  let fallbackId = (l0Payload && typeof l0Payload.awemeId === 'string' && /^\d{15,22}$/.test(l0Payload.awemeId))
    ? l0Payload.awemeId
    : ''
  if (!fallbackId && l0Payload && l0Payload.pageUrl) {
    fallbackId = parseVideoIdFromUrl(l0Payload.pageUrl).awemeId
  }

  if (l0Item) {
    if (!fallbackId && l0Item.awemeId && /^\d{15,22}$/.test(l0Item.awemeId)) {
      fallbackId = l0Item.awemeId
    }
    // 实测 PC 端纯 web-prime 节点对直接 GET 稳定返回 403，有 awemeId 时直接走免登录 L1，省去无效 403 尝试
    if (hasOnlyRestrictedPrimeUrls(l0Item) && fallbackId) {
      log('L0 only yielded web-prime URLs, skipping 403 attempts and switching directly to L1:', fallbackId)
      const l1Item = await parseInput(fallbackId, { mode: 'auto', parseL1Fn, parseL2Fn, log })
      const res2 = await downloadFn(l1Item, { suppressFailureEmit: false })
      return { ...res2, item: l1Item }
    }
    log('L0 memory hit (zero API requests):', l0Item.awemeId, l0Item.type)
    const res = await downloadFn(l0Item, { suppressFailureEmit: !!fallbackId })
    if (res && (res.ok || res.cancelled)) {
      return { ...res, item: l0Item }
    }
    if (!fallbackId) {
      return { ...(res || { ok: false, error: '下载失败' }), item: l0Item }
    }
    log('L0 CDN download failed, falling back to cookie-free L1:', res && res.error, 'awemeId=', fallbackId)
    onStage('L0 直链受限，切换 L1 免登录重试…')
    const l1Item = await parseInput(fallbackId, { mode: 'auto', parseL1Fn, parseL2Fn, log })
    const res2 = await downloadFn(l1Item, { suppressFailureEmit: false })
    return { ...res2, item: l1Item }
  }

  if (!fallbackId) {
    const target = await extractTargetFn(mainWin)
    fallbackId = target.awemeId
  }
  const item = await parseInput(fallbackId, { mode: 'auto', parseL1Fn, parseL2Fn, log })
  const res = await downloadFn(item, { suppressFailureEmit: false })
  return { ...res, item }
}

module.exports = {
  DEFAULT_L2_COOLDOWN_MS,
  createL2Guard,
  extractCurrentPageTarget,
  parseDouyinL2,
  parseInput,
  executeQuickDownload
}
