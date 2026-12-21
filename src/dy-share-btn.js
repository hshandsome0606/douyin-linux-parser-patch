'use strict'

// dy-share-btn.js —— 分享浮窗内联一键按钮注入脚本（React 安全版）
// 核心约束：
//   1. 不改写 React 托管的任何 TextNode（纯 CSS 视觉将「复制链接」收窄显示为「复制」）
//   2. 不在 React 兄弟节点之间插入元素（将「解析」作为 position:absolute 末尾子节点追加，
//      并在「复制」右侧用 margin-right 预留等宽空隙，保持其他按钮位置与 React 索引完全不变）
//   3. MutationObserver 仅扫描新增子树，不反复遍历整个 document.body
//   4. 不劫持 fetch / XMLHttpRequest

function buildShareBtnScript () {
  return `(() => {
  if (window.__dyShareParseBtnInstalled) return
  window.__dyShareParseBtnInstalled = true

  let ipcRenderer = null
  try {
    ipcRenderer = require('electron').ipcRenderer
  } catch {
    return
  }

  const STYLE_ID = 'dy-share-parse-style'
  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = \`
      .dy-copy-compact {
        width: var(--dy-copy-w) !important;
        min-width: var(--dy-copy-w) !important;
        max-width: var(--dy-copy-w) !important;
        flex: 0 0 var(--dy-copy-w) !important;
        margin-right: var(--dy-copy-mr) !important;
        padding-left: 8px !important;
        padding-right: 8px !important;
        gap: 4px !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        box-sizing: border-box !important;
      }
      [data-dy-copy-label="1"] {
        font-size: 0 !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
      }
      [data-dy-copy-label="1"]::after {
        content: '复制';
        font-size: 14px;
        line-height: 1;
        white-space: nowrap;
      }
      [data-dy-copy-direct="1"] {
        font-size: 0 !important;
      }
      [data-dy-copy-direct="1"]::after {
        content: '复制';
        font-size: 14px;
        line-height: 1;
        margin-left: 4px;
        white-space: nowrap;
      }
      .dy-inline-parse-btn {
        position: absolute;
        z-index: 2;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        padding: 0 8px;
        border: none;
        outline: none;
        cursor: pointer;
        font-size: 14px;
        font-weight: 500;
        line-height: 1;
        white-space: nowrap;
        color: #ffffff;
        background: rgba(255, 255, 255, 0.12);
        transition: background 0.15s ease, color 0.15s ease;
        user-select: none;
        box-sizing: border-box;
        font-family: inherit;
        margin: 0;
      }
      .dy-inline-parse-btn:hover {
        background: #fe2c55 !important;
      }
      .dy-inline-parse-btn[data-state="parsing"],
      .dy-inline-parse-btn[data-state="downloading"] {
        background: rgba(254, 44, 85, 0.30) !important;
        color: #ffd4dd;
      }
      .dy-inline-parse-btn svg {
        width: 15px;
        height: 15px;
        flex-shrink: 0;
        pointer-events: none;
      }
      .dy-inline-parse-btn .dy-parse-label {
        pointer-events: none;
      }
    \`
    document.head.appendChild(style)
  }

  const reqButtons = new Map()
  const resetTimers = new WeakMap()
  let activeReqId = ''
  let reqCounter = 0

  function setBtnState (btn, state, label, titleText = '') {
    if (!btn || !btn.isConnected) return
    btn.dataset.state = state
    const span = btn.querySelector('.dy-parse-label')
    if (span) span.textContent = label
    btn.title = titleText || (state === 'idle' ? '无水印解析并直接下载' : label)
  }

  function scheduleReset (btn, delayMs) {
    const old = resetTimers.get(btn)
    if (old) clearTimeout(old)
    const t = setTimeout(() => {
      resetTimers.delete(btn)
      if (btn && btn.isConnected && btn.dataset.state !== 'parsing' && btn.dataset.state !== 'downloading') {
        setBtnState(btn, 'idle', '解析')
      }
    }, delayMs)
    resetTimers.set(btn, t)
  }

  ipcRenderer.on('dy-parser:quick-progress', (_event, p) => {
    if (!p || !p.reqId) return
    const btn = reqButtons.get(p.reqId)
    if (!btn) return
    // 完整进度/完成/失败/打开目录由右上角 dy-parse-banner.js 承接；浮窗按钮仅保持轻量防抖反馈
    if (p.state === 'parsing' || p.state === 'downloading') {
      setBtnState(btn, 'parsing', '解析中', '进度见右上角横幅（再次点击取消）')
    } else if (p.state === 'completed' || p.state === 'cancelled' || p.state === 'failed') {
      if (activeReqId === p.reqId) activeReqId = ''
      reqButtons.delete(p.reqId)
      setBtnState(btn, 'idle', '解析')
    }
  })

  function sanitizeForIpc (val, depth = 0, seen = new WeakSet()) {
    if (val === null || val === undefined) return val
    const t = typeof val
    if (t === 'string' || t === 'number' || t === 'boolean') return val
    if (t !== 'object') return undefined
    if (depth >= 5 || seen.has(val)) return undefined
    seen.add(val)
    if (Array.isArray(val)) {
      const arr = []
      for (let i = 0; i < Math.min(val.length, 40); i++) {
        const item = sanitizeForIpc(val[i], depth + 1, seen)
        if (item !== undefined) arr.push(item)
      }
      return arr
    }
    const out = {}
    const keys = Object.keys(val)
    for (let i = 0; i < Math.min(keys.length, 50); i++) {
      const k = keys[i]
      if (k.startsWith('__') || k === 'children' || k === '_owner') continue
      const v = sanitizeForIpc(val[k], depth + 1, seen)
      if (v !== undefined) out[k] = v
    }
    return out
  }

  function pickAwemeSnapshot (obj) {
    if (!obj || typeof obj !== 'object') return null
    const rawId = obj.aweme_id ?? obj.awemeId ?? obj.id
    const idStr = rawId !== undefined && rawId !== null ? String(rawId) : ''
    if (!/^\\d{15,22}$/.test(idStr)) return null
    if (!obj.video && !(Array.isArray(obj.images) && obj.images.length > 0)) return null
    return sanitizeForIpc({
      aweme_id: idStr,
      desc: typeof obj.desc === 'string' ? obj.desc : (typeof obj.title === 'string' ? obj.title : ''),
      prevent_download: obj.prevent_download,
      preventDownload: obj.preventDownload,
      download: obj.download,
      video_control: obj.video_control,
      videoControl: obj.videoControl,
      author: obj.author || obj.authorInfo,
      video: obj.video,
      images: obj.images,
      music: obj.music
    }, 0, new WeakSet()) || null
  }

  function findAwemeInObject (root, depth = 0, seen = new WeakSet()) {
    if (!root || typeof root !== 'object' || depth > 4 || seen.has(root)) return null
    seen.add(root)
    const direct = pickAwemeSnapshot(root)
    if (direct) return direct
    for (const k of ['awemeInfo', 'awemeDetail', 'aweme_detail', 'aweme', 'detail', 'data', 'videoInfo', 'item']) {
      const child = root[k]
      if (child && typeof child === 'object') {
        const hit = findAwemeInObject(child, depth + 1, seen)
        if (hit) return hit
      }
    }
    return null
  }

  function extractIdFromHref (href) {
    if (!href) return ''
    const m = String(href).match(/\\/(?:video|note)\\/(\\d{15,22})/) || String(href).match(/[?&]modal_id=(\\d{15,22})/)
    return m ? m[1] : ''
  }

  function findBestActiveVideo () {
    const videos = Array.from(document.querySelectorAll('video'))
    const score = (v) => {
      const r = v.getBoundingClientRect()
      const vw = Math.max(window.innerWidth, 1)
      const vh = Math.max(window.innerHeight, 1)
      const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0))
      const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0))
      const area = ix * iy
      if (area <= 0) return -1
      return ((!v.paused && v.readyState >= 2) ? 1e9 : 0) + area
    }
    videos.sort((a, b) => score(b) - score(a))
    return videos.find((v) => score(v) > 0) || null
  }

  function probeElementChain (startEl) {
    let awemeData = null
    let awemeId = ''
    let el = startEl
    for (let i = 0; i < 15 && el; i++) {
      if (!awemeId && el.getAttribute) {
        const attr = el.getAttribute('data-e2e-vid') || el.getAttribute('data-aweme-id') || ''
        if (/^\\d{15,22}$/.test(attr)) awemeId = attr
      }
      if (!awemeId && el.querySelectorAll) {
        const links = el.querySelectorAll('a[href*="/video/"], a[href*="/note/"], a[href*="modal_id="]')
        if (links.length === 1) {
          const fromLink = extractIdFromHref(links[0].getAttribute('href'))
          if (fromLink) awemeId = fromLink
        }
      }
      const keys = Object.keys(el)
      if (!awemeData) {
        const propsKey = keys.find((k) => k.startsWith('__reactProps$'))
        if (propsKey) awemeData = findAwemeInObject(el[propsKey])
      }
      if (!awemeData) {
        const fiberKey = keys.find((k) => k.startsWith('__reactFiber$'))
        if (fiberKey) {
          let fiber = el[fiberKey]
          for (let f = 0; f < 20 && fiber; f++) {
            const hit = findAwemeInObject(fiber.memoizedProps)
            if (hit) { awemeData = hit; break }
            if (!awemeId && fiber.memoizedProps) {
              const fid = fiber.memoizedProps.awemeId || fiber.memoizedProps.aweme_id
              if (fid && /^\\d{15,22}$/.test(String(fid))) awemeId = String(fid)
            }
            fiber = fiber.return
          }
        }
      }
      if (awemeData && !awemeId && awemeData.aweme_id) awemeId = awemeData.aweme_id
      if (awemeData) break
      el = el.parentElement
    }
    return { awemeData, awemeId }
  }

  function extractL0FromContext (anchorEl) {
    const pageUrl = location.href || ''
    let awemeData = null
    let awemeId = extractIdFromHref(pageUrl)
    let directVideoUrl = ''

    const fromPopover = probeElementChain(anchorEl)
    if (fromPopover.awemeData) awemeData = fromPopover.awemeData
    if (!awemeId && fromPopover.awemeId) awemeId = fromPopover.awemeId

    const activeVideo = findBestActiveVideo()
    if (activeVideo) {
      const src = activeVideo.currentSrc || (activeVideo.querySelector('source') && activeVideo.querySelector('source').src) || ''
      if (/^https?:\\/\\//i.test(src)) directVideoUrl = src
      if (!awemeData || !awemeId) {
        const fromVideo = probeElementChain(activeVideo)
        if (!awemeData && fromVideo.awemeData) awemeData = fromVideo.awemeData
        if (!awemeId && fromVideo.awemeId) awemeId = fromVideo.awemeId
      }
    }

    if (awemeData && !awemeId && awemeData.aweme_id) awemeId = awemeData.aweme_id
    return { awemeData, awemeId, directVideoUrl, pageUrl }
  }

  function syncOverlayRect (copyBtn, parseBtn, copyW, parseW, gap) {
    if (!copyBtn.isConnected || !parseBtn.isConnected) return
    const h = copyBtn.offsetHeight || Math.round(copyBtn.getBoundingClientRect().height)
    parseBtn.style.left = (copyBtn.offsetLeft + copyW + gap) + 'px'
    parseBtn.style.top = copyBtn.offsetTop + 'px'
    parseBtn.style.width = parseW + 'px'
    if (h > 0) parseBtn.style.height = h + 'px'
  }

  function createParseButton (copyBtn) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.dataset.dyParseBtn = '1'
    btn.dataset.state = 'idle'
    btn.className = 'dy-inline-parse-btn'
    btn.title = '无水印解析并直接下载'

    try {
      const cs = window.getComputedStyle(copyBtn)
      if (cs.borderRadius) btn.style.borderRadius = cs.borderRadius
      if (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') {
        btn.style.backgroundColor = cs.backgroundColor
      }
    } catch { /* 忽略样式读取错误 */ }

    const svgNS = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(svgNS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '2')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')

    const p1 = document.createElementNS(svgNS, 'path')
    p1.setAttribute('d', 'M12 3v12')
    const p2 = document.createElementNS(svgNS, 'path')
    p2.setAttribute('d', 'm7 10 5 5 5-5')
    const p3 = document.createElementNS(svgNS, 'path')
    p3.setAttribute('d', 'M5 20h14')
    svg.appendChild(p1)
    svg.appendChild(p2)
    svg.appendChild(p3)

    const label = document.createElement('span')
    label.className = 'dy-parse-label'
    label.textContent = '解析'

    btn.appendChild(svg)
    btn.appendChild(label)

    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()

      if (btn.dataset.state === 'downloading' || btn.dataset.state === 'parsing') {
        ipcRenderer.invoke('dy-parser:cancel').catch(() => {})
        if (activeReqId) {
          reqButtons.delete(activeReqId)
          activeReqId = ''
        }
        setBtnState(btn, 'idle', '已取消')
        scheduleReset(btn, 1500)
        return
      }

      const reqId = 'q_' + Date.now() + '_' + (++reqCounter)
      activeReqId = reqId
      reqButtons.set(reqId, btn)
      setBtnState(btn, 'parsing', '解析中', '进度见右上角横幅（再次点击取消）')

      const l0 = extractL0FromContext(btn)
      ipcRenderer.invoke('dy-parser:quick-download', { reqId, l0 }).then((res) => {
        if (reqButtons.has(reqId)) {
          reqButtons.delete(reqId)
          if (activeReqId === reqId) activeReqId = ''
          setBtnState(btn, 'idle', '解析')
        }
        if (res && !res.ok && !res.cancelled) {
          scheduleReset(btn, 100)
        }
      }).catch(() => {
        reqButtons.delete(reqId)
        if (activeReqId === reqId) activeReqId = ''
        setBtnState(btn, 'idle', '解析')
      })
    }, { capture: true })

    return btn
  }

  function markCopyLabelCssOnly (copyBtn, hitEl) {
    if (hitEl && hitEl !== copyBtn && hitEl.childElementCount === 0) {
      hitEl.dataset.dyCopyLabel = '1'
      return
    }
    copyBtn.dataset.dyCopyDirect = '1'
  }

  function enhanceCopyRow (hitEl) {
    let copyBtn = hitEl
    let matched = false
    for (let up = 0; up < 3 && copyBtn && copyBtn.parentElement; up++) {
      const parent = copyBtn.parentElement
      const r = copyBtn.getBoundingClientRect()
      const pcs = window.getComputedStyle(parent)
      const isFlexRow = pcs.display.includes('flex') && !pcs.flexDirection.startsWith('column')
      if (isFlexRow && parent.children.length >= 2 && r.width >= 80 && r.width <= 380 && r.height >= 24 && r.height <= 64) {
        matched = true
        break
      }
      copyBtn = parent
    }
    // 严格匹配：未命中合法 flex 行容器时直接跳过，避免误改外层浮窗容器
    if (!matched || !copyBtn || !copyBtn.parentElement) return
    const container = copyBtn.parentElement
    if (container.querySelector('[data-dy-parse-btn="1"]')) return

    const origW = Number(copyBtn.dataset.dyOrigW) || Math.round(copyBtn.getBoundingClientRect().width)
    if (origW < 80) return
    copyBtn.dataset.dyOrigW = String(origW)

    const gap = 8
    const copyW = Math.max(56, Math.floor((origW - gap) / 2))
    const parseW = Math.max(56, origW - gap - copyW)

    markCopyLabelCssOnly(copyBtn, hitEl)
    copyBtn.style.setProperty('--dy-copy-w', copyW + 'px')
    copyBtn.style.setProperty('--dy-copy-mr', (parseW + gap) + 'px')
    copyBtn.classList.add('dy-copy-compact')

    const ccs = window.getComputedStyle(container)
    if (ccs.position === 'static') {
      container.style.position = 'relative'
    }

    const parseBtn = createParseButton(copyBtn)
    container.appendChild(parseBtn)
    syncOverlayRect(copyBtn, parseBtn, copyW, parseW, gap)

    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => syncOverlayRect(copyBtn, parseBtn, copyW, parseW, gap))
    }
    if (typeof window.ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        if (!copyBtn.isConnected || !parseBtn.isConnected) {
          ro.disconnect()
          return
        }
        syncOverlayRect(copyBtn, parseBtn, copyW, parseW, gap)
      })
      ro.observe(copyBtn)
      ro.observe(container)
    }
  }

  function scanRoot (root) {
    if (!root || root.nodeType !== 1) return
    if (root.closest && root.closest('[data-dy-parse-btn="1"]')) return
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const hits = []
    let textNode
    while ((textNode = walker.nextNode())) {
      if ((textNode.nodeValue || '').trim() !== '复制链接') continue
      const hostEl = textNode.parentElement
      if (!hostEl || hostEl.closest('[data-dy-parse-btn="1"]')) continue
      hits.push(hostEl)
    }
    for (const hitEl of hits) enhanceCopyRow(hitEl)
  }

  const pendingRoots = new Set()
  let timer = null
  const flushScan = () => {
    timer = null
    const roots = Array.from(pendingRoots)
    pendingRoots.clear()
    for (const root of roots) {
      if (!root.isConnected) continue
      try { scanRoot(root) } catch { /* 忽略偶发 DOM 卸载 */ }
    }
  }

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (!m.addedNodes) continue
      for (const n of m.addedNodes) {
        if (n && n.nodeType === 1 && !n.matches?.('[data-dy-parse-btn="1"]')) {
          pendingRoots.add(n)
        }
      }
    }
    if (pendingRoots.size > 0 && !timer) {
      timer = setTimeout(flushScan, 120)
    }
  })

  try { scanRoot(document.body) } catch { /* 忽略 */ }
  observer.observe(document.body, { childList: true, subtree: true })
})()`
}

module.exports = { buildShareBtnScript }
