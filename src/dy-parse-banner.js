'use strict'

// dy-parse-banner.js —— 1:1 复刻抖音 PC 原生下载横幅（模块 879464 / 样式 138358）的「解析横幅」
// 严格对齐原生尺寸、位置、CSS 变量与交互（仅把「下载」文案替换为「解析」）：
//   - 位置：position: fixed; top: 60px; right: 30px; z-index: 99999;（全屏时挂到 fullscreenElement）
//   - 尺寸：360px × 54px; border-radius: 4px; padding: 0 13px 0 24px
//   - 主题：复用 --color-bg-b2 / --shadow-1 / --color-text-t0 / --color-text-t1 / --color-text-t2 / --color-bg-b3
//   - 零 React DOM 侵入、零 innerHTML、零额外 npm 依赖

function buildParseBannerScript () {
  return `(() => {
  if (window.__dyParseBannerInstalled) return
  window.__dyParseBannerInstalled = true

  let ipcRenderer = null
  try {
    ipcRenderer = require('electron').ipcRenderer
  } catch {
    return
  }

  const STYLE_ID = 'dy-parse-banner-style'
  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = \`
      @keyframes dy-parse-spin {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }
      .dy-parse-banner {
        width: 360px;
        height: 54px;
        background-color: var(--color-bg-b2, #252632);
        box-shadow: 0 0 24px 0 var(--shadow-1, rgba(0, 0, 0, 0.35));
        z-index: 99999;
        border-radius: 4px;
        justify-content: space-between;
        align-items: center;
        padding-left: 24px;
        padding-right: 13px;
        display: flex;
        position: fixed;
        top: 60px;
        right: 30px;
        overflow: hidden;
        box-sizing: border-box;
        font-family: "PingFang SC", -apple-system, BlinkMacSystemFont, "Noto Sans CJK SC", sans-serif;
      }
      .dy-parse-banner.is-hidden {
        display: none;
      }
      .dy-parse-banner-state {
        flex: 1;
        min-width: 0;
        user-select: none;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-right: 10px;
      }
      .dy-parse-banner-left {
        display: flex;
        align-items: center;
        min-width: 0;
      }
      .dy-parse-banner-icon {
        width: 16px;
        height: 16px;
        flex-shrink: 0;
        display: block;
      }
      .dy-parse-banner-ring-spin {
        animation: dy-parse-spin 1.1s linear infinite;
        transform-origin: center;
      }
      .dy-parse-banner-text {
        color: var(--color-text-t0, #ffffff);
        margin-left: 8px;
        font-family: "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif;
        font-size: 14px;
        font-weight: 600;
        line-height: 20px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .dy-parse-banner-btn {
        height: 28px;
        padding: 0 12px;
        border: none;
        border-radius: 4px;
        background: var(--color-bg-b3, rgba(255, 255, 255, 0.12));
        color: var(--color-text-t1, rgba(255, 255, 255, 0.9));
        font-size: 12px;
        font-weight: 500;
        line-height: 28px;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
        font-family: inherit;
        transition: opacity 0.15s ease, background 0.15s ease;
      }
      .dy-parse-banner-btn:hover {
        opacity: 0.88;
      }
      .dy-parse-banner-btn.is-hidden {
        display: none;
      }
      .dy-parse-banner-close {
        width: 20px;
        height: 20px;
        border: none;
        padding: 0;
        background: transparent;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--color-text-t2, rgba(255, 255, 255, 0.5));
      }
      .dy-parse-banner-close:hover {
        color: var(--color-text-t1, rgba(255, 255, 255, 0.9));
      }
    \`
    document.head.appendChild(style)
  }

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const RING_RADIUS = 6
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS
  const AUTO_HIDE_MS = 5000
  const MAX_RETRY = 3

  function svgEl (tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag)
    if (attrs) {
      for (const k of Object.keys(attrs)) el.setAttribute(k, String(attrs[k]))
    }
    return el
  }

  function createProgressIcon () {
    const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'dy-parse-banner-icon' })
    const orbit = svgEl('circle', {
      cx: 8,
      cy: 8,
      r: RING_RADIUS,
      fill: 'none',
      stroke: 'var(--color-bg-b3, rgba(255, 255, 255, 0.12))',
      'stroke-width': 2
    })
    const arc = svgEl('circle', {
      cx: 8,
      cy: 8,
      r: RING_RADIUS,
      fill: 'none',
      stroke: 'var(--color-text-t1, rgba(255, 255, 255, 0.9))',
      'stroke-width': 2,
      'stroke-linecap': 'round',
      'stroke-dasharray': RING_CIRCUMFERENCE.toFixed(2),
      'stroke-dashoffset': (RING_CIRCUMFERENCE * 0.72).toFixed(2),
      transform: 'rotate(-90 8 8)'
    })
    svg.appendChild(orbit)
    svg.appendChild(arc)
    return { svg, arc }
  }

  function createDoneIcon () {
    const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'dy-parse-banner-icon' })
    svg.appendChild(svgEl('circle', {
      cx: 8,
      cy: 8,
      r: 6.5,
      fill: 'none',
      stroke: 'var(--color-text-t0, #ffffff)',
      'stroke-width': 1.5
    }))
    svg.appendChild(svgEl('path', {
      d: 'M5.2 8.2L7.1 10.1L10.9 6.1',
      fill: 'none',
      stroke: 'var(--color-text-t0, #ffffff)',
      'stroke-width': 1.5,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    }))
    return svg
  }

  function createFailIcon () {
    const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'dy-parse-banner-icon' })
    svg.appendChild(svgEl('circle', {
      cx: 8,
      cy: 8,
      r: 6.5,
      fill: 'none',
      stroke: 'var(--color-text-t0, #ffffff)',
      'stroke-width': 1.5
    }))
    svg.appendChild(svgEl('path', {
      d: 'M8 4.8V8.8',
      fill: 'none',
      stroke: 'var(--color-text-t0, #ffffff)',
      'stroke-width': 1.5,
      'stroke-linecap': 'round'
    }))
    svg.appendChild(svgEl('circle', {
      cx: 8,
      cy: 11.1,
      r: 0.9,
      fill: 'var(--color-text-t0, #ffffff)'
    }))
    return svg
  }

  function createCloseIcon () {
    const svg = svgEl('svg', { viewBox: '0 0 20 20', width: 20, height: 20 })
    svg.appendChild(svgEl('path', {
      d: 'M5.7 5.7a.75.75 0 0 1 1.06 0L10 8.94l3.24-3.24a.75.75 0 1 1 1.06 1.06L11.06 10l3.24 3.24a.75.75 0 1 1-1.06 1.06L10 11.06l-3.24 3.24a.75.75 0 0 1-1.06-1.06L8.94 10 5.7 6.76a.75.75 0 0 1 0-1.06Z',
      fill: 'currentColor'
    }))
    return svg
  }

  function getMountTarget () {
    return document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.msFullscreenElement ||
      document.mozFullScreenElement ||
      document.body
  }

  const root = document.createElement('div')
  root.id = 'dy-parse-banner-root'
  root.className = 'dy-parse-banner is-hidden'

  const stateRow = document.createElement('div')
  stateRow.className = 'dy-parse-banner-state'

  const left = document.createElement('div')
  left.className = 'dy-parse-banner-left'

  const iconSlot = document.createElement('div')
  const progressIcon = createProgressIcon()
  const doneIcon = createDoneIcon()
  const failIcon = createFailIcon()
  iconSlot.appendChild(progressIcon.svg)

  const textEl = document.createElement('div')
  textEl.className = 'dy-parse-banner-text'
  textEl.textContent = '解析中 …'

  left.appendChild(iconSlot)
  left.appendChild(textEl)

  const actionBtn = document.createElement('button')
  actionBtn.type = 'button'
  actionBtn.className = 'dy-parse-banner-btn'
  actionBtn.textContent = '取消解析'

  stateRow.appendChild(left)
  stateRow.appendChild(actionBtn)

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'dy-parse-banner-close'
  closeBtn.title = '关闭'
  closeBtn.appendChild(createCloseIcon())

  root.appendChild(stateRow)
  root.appendChild(closeBtn)

  let currentState = 'idle'
  let currentReqId = ''
  let lastSavePath = ''
  let retryCount = 0
  let hideTimer = null
  let retrySeq = 0

  function ensureMounted () {
    const target = getMountTarget()
    if (target && root.parentNode !== target) {
      target.appendChild(root)
    }
  }

  function clearHideTimer () {
    if (hideTimer) {
      clearTimeout(hideTimer)
      hideTimer = null
    }
  }

  function scheduleHide () {
    clearHideTimer()
    hideTimer = setTimeout(() => {
      hideBanner()
    }, AUTO_HIDE_MS)
  }

  function hideBanner () {
    clearHideTimer()
    currentState = 'idle'
    root.classList.add('is-hidden')
  }

  function setIcon (node) {
    if (iconSlot.firstChild !== node) {
      iconSlot.textContent = ''
      iconSlot.appendChild(node)
    }
  }

  function renderBanner (p) {
    ensureMounted()
    root.classList.remove('is-hidden')
    const state = p.state || 'parsing'
    currentState = state

    if (state === 'parsing' || state === 'downloading') {
      clearHideTimer()
      setIcon(progressIcon.svg)
      const pct = Math.max(0, Math.min(100, Number(p.percent) || 0))
      const total = Number(p.totalBytes) || 0
      const received = Number(p.receivedBytes) || 0
      if (state === 'parsing' || (total <= 0 && received <= 0)) {
        progressIcon.svg.classList.add('dy-parse-banner-ring-spin')
        progressIcon.arc.setAttribute('stroke-dashoffset', (RING_CIRCUMFERENCE * 0.72).toFixed(2))
        textEl.textContent = '解析中 …'
      } else if (p.mediaType === 'images' && total > 0) {
        progressIcon.svg.classList.remove('dy-parse-banner-ring-spin')
        const ratio = Math.max(0, Math.min(1, received / total))
        progressIcon.arc.setAttribute('stroke-dashoffset', (RING_CIRCUMFERENCE * (1 - ratio)).toFixed(2))
        textEl.textContent = '解析中 ' + received + '/' + total
      } else if (total > 0) {
        progressIcon.svg.classList.remove('dy-parse-banner-ring-spin')
        progressIcon.arc.setAttribute('stroke-dashoffset', (RING_CIRCUMFERENCE * (1 - pct / 100)).toFixed(2))
        const mb = (total / 1048576).toFixed(1)
        textEl.textContent = '解析中 ' + mb + 'MB/' + pct + '%'
      } else {
        progressIcon.svg.classList.add('dy-parse-banner-ring-spin')
        progressIcon.arc.setAttribute('stroke-dashoffset', (RING_CIRCUMFERENCE * 0.72).toFixed(2))
        textEl.textContent = '解析中 ' + (received / 1048576).toFixed(1) + 'MB'
      }
      root.title = p.message || ''
      actionBtn.classList.remove('is-hidden')
      actionBtn.textContent = '取消解析'
      return
    }

    progressIcon.svg.classList.remove('dy-parse-banner-ring-spin')

    if (state === 'completed') {
      lastSavePath = p.savePath || lastSavePath
      setIcon(doneIcon)
      textEl.textContent = '解析完成'
      root.title = p.savePath || p.message || '解析完成'
      actionBtn.classList.remove('is-hidden')
      actionBtn.textContent = '打开目录'
      scheduleHide()
      return
    }

    if (state === 'failed') {
      setIcon(failIcon)
      textEl.textContent = '解析失败'
      root.title = p.message || '解析失败'
      if (retryCount >= MAX_RETRY) {
        actionBtn.classList.add('is-hidden')
      } else {
        actionBtn.classList.remove('is-hidden')
        actionBtn.textContent = '重新解析'
      }
      scheduleHide()
      return
    }

    if (state === 'cancelled') {
      hideBanner()
    }
  }

  root.addEventListener('mouseenter', () => {
    clearHideTimer()
  })

  root.addEventListener('mouseleave', () => {
    if (currentState === 'completed' || currentState === 'failed') {
      scheduleHide()
    }
  })

  actionBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (currentState === 'parsing' || currentState === 'downloading') {
      ipcRenderer.invoke('dy-parser:cancel').catch(() => {})
      hideBanner()
      return
    }
    if (currentState === 'completed') {
      if (lastSavePath) {
        ipcRenderer.invoke('dy-parser:show-file', lastSavePath).catch(() => {})
      } else {
        ipcRenderer.invoke('dy-parser:open-dir').catch(() => {})
      }
      hideBanner()
      return
    }
    if (currentState === 'failed' && retryCount < MAX_RETRY) {
      retryCount += 1
      const reqId = 'retry_' + Date.now() + '_' + (++retrySeq)
      currentReqId = reqId
      renderBanner({ state: 'parsing', message: '正在重新解析…' })
      ipcRenderer.invoke('dy-parser:quick-download', { reqId, isRetry: true }).catch(() => {})
    }
  })

  closeBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (currentState === 'parsing' || currentState === 'downloading') {
      ipcRenderer.invoke('dy-parser:cancel').catch(() => {})
    }
    hideBanner()
  })

  document.addEventListener('fullscreenchange', () => {
    if (!root.classList.contains('is-hidden')) ensureMounted()
  })

  ipcRenderer.on('dy-parser:quick-progress', (_event, p) => {
    if (!p) return
    if (p.reqId && p.reqId !== currentReqId && p.state === 'parsing') {
      // 新的非重试任务重置重试计数
      if (!String(p.reqId).startsWith('retry_')) retryCount = 0
      currentReqId = p.reqId
    }
    renderBanner(p)
  })
})()`
}

module.exports = { buildParseBannerScript }
