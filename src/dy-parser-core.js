'use strict'

// dy-parser-core.js —— 纯 Node.js 抖音链接解析核心（零 Electron / 零第三方依赖）
// 兼容 Node 18+ 与 Electron 内置 Node 运行时（CommonJS）。

const http = require('http')
const https = require('https')
const zlib = require('zlib')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

const DEFAULT_SHARE_BASE = 'https://www.iesdouyin.com/share/video/'
const DEFAULT_SLIDES_API = 'https://www.iesdouyin.com/web/api/v2/aweme/slidesinfo/'
const MAX_REDIRECT_HOPS = 5
const DEFAULT_TIMEOUT_MS = 12000

const DOUYIN_SHORT_HOSTS = new Set(['v.douyin.com'])
const DOUYIN_WEB_HOSTS = new Set(['www.douyin.com', 'douyin.com', 'www.iesdouyin.com', 'iesdouyin.com', 'm.douyin.com'])

function isDigitsId (s) {
  return typeof s === 'string' && /^\d{15,22}$/.test(s)
}

function parseVideoIdFromUrl (urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) {
    return { awemeId: '', isNoteHint: false }
  }
  let u
  try {
    u = new URL(urlStr.trim())
  } catch {
    return { awemeId: '', isNoteHint: false }
  }

  const pathname = u.pathname || ''
  const isNoteHint = /\/(note|slides)\//i.test(pathname) || u.searchParams.get('type') === 'note'

  // 1) ?modal_id=<id>（如精选页、用户主页弹窗、搜索结果页）
  const modalId = u.searchParams.get('modal_id') || ''
  if (isDigitsId(modalId)) {
    return { awemeId: modalId, isNoteHint }
  }

  // 2) ?item_ids=<id> 或 ?vid=<id>
  for (const key of ['item_ids', 'vid', 'aweme_id']) {
    const val = u.searchParams.get(key) || ''
    if (isDigitsId(val)) {
      return { awemeId: val, isNoteHint }
    }
  }

  // 3) /video/<id>、/note/<id>、/share/video/<id>、/share/note/<id>、/share/slides/<id>
  const match = pathname.match(/\/(?:share\/)?(video|note|slides)\/(\d{15,22})(?:[/?#]|$)/i)
  if (match) {
    return {
      awemeId: match[2],
      isNoteHint: match[1].toLowerCase() !== 'video'
    }
  }

  // 4) 路径尾段兜底（必须是 15-22 位数字）
  const segs = pathname.split('/').filter(Boolean)
  if (segs.length > 0 && isDigitsId(segs[segs.length - 1])) {
    return { awemeId: segs[segs.length - 1], isNoteHint }
  }

  return { awemeId: '', isNoteHint }
}

function cleanMatchedUrl (raw) {
  return String(raw || '').replace(/[),.;!?，。；！？、'"”’）\]}]+$/, '')
}

function extractInputTarget (rawInput) {
  const text = String(rawInput || '').trim()
  if (!text) {
    throw new Error('请输入抖音分享链接、口令文本或作品 ID')
  }

  // 裸数字 awemeId
  if (isDigitsId(text)) {
    return { kind: 'id', awemeId: text, isNoteHint: false, url: `https://www.douyin.com/video/${text}` }
  }

  const urls = text.match(/https?:\/\/[^\s"'<>]+/gi) || []
  if (urls.length === 0) {
    // 口令中可能只包含独立的长数字 ID
    const idMatch = text.match(/\b(\d{15,22})\b/)
    if (idMatch) {
      return { kind: 'id', awemeId: idMatch[1], isNoteHint: false, url: `https://www.douyin.com/video/${idMatch[1]}` }
    }
    throw new Error('未在输入文本中找到有效的抖音链接或作品 ID')
  }

  let sawLive = false
  let sawNonDouyin = null
  for (const rawUrl of urls) {
    const cleaned = cleanMatchedUrl(rawUrl)
    let u
    try {
      u = new URL(cleaned)
    } catch {
      continue
    }
    const host = u.hostname.toLowerCase()

    if (host === 'live.douyin.com' || host.endsWith('.live.douyin.com')) {
      sawLive = true
      continue
    }

    if (DOUYIN_SHORT_HOSTS.has(host)) {
      return { kind: 'short', url: u.href }
    }

    if (DOUYIN_WEB_HOSTS.has(host) || host.endsWith('.douyin.com') || host.endsWith('.iesdouyin.com')) {
      const parsed = parseVideoIdFromUrl(u.href)
      if (parsed.awemeId) {
        return {
          kind: 'id',
          awemeId: parsed.awemeId,
          isNoteHint: parsed.isNoteHint,
          url: u.href
        }
      }
      throw new Error(`识别到抖音域名，但未能从中提取作品 ID：${u.href}`)
    }

    if (!sawNonDouyin) sawNonDouyin = host
  }

  if (sawLive) {
    throw new Error('直播间暂不支持作为点播视频解析下载')
  }
  throw new Error(`不支持的非抖音链接域名：${sawNonDouyin || text}`)
}

function decompressBuffer (buf, contentEncoding) {
  const enc = String(contentEncoding || '').toLowerCase().trim()
  if (!enc || !buf.length) return buf
  try {
    if (enc.includes('br') && typeof zlib.brotliDecompressSync === 'function') {
      return zlib.brotliDecompressSync(buf)
    }
    if (enc.includes('gzip')) {
      return zlib.gunzipSync(buf)
    }
    if (enc.includes('deflate')) {
      try {
        return zlib.inflateSync(buf)
      } catch {
        return zlib.inflateRawSync(buf)
      }
    }
  } catch {
    return buf
  }
  return buf
}

function httpGet (urlStr, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS
  const followRedirects = !!opts.followRedirects
  const maxHops = Number(opts.maxHops) > 0 ? Number(opts.maxHops) : MAX_REDIRECT_HOPS
  const headers = {
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...(opts.headers || {})
  }

  const doOnce = (target, hops) => new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(target)
    } catch (err) {
      return reject(new Error(`无效 URL: ${target}`))
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return reject(new Error(`不支持的协议: ${u.protocol}`))
    }

    const lib = u.protocol === 'http:' ? http : https
    let settled = false
    const finishReject = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }
    const finishResolve = (val) => {
      if (settled) return
      settled = true
      resolve(val)
    }

    const req = lib.request({
      method: 'GET',
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      headers
    }, (res) => {
      const status = res.statusCode || 0
      const location = res.headers && res.headers.location ? String(res.headers.location) : ''
      if (followRedirects && status >= 300 && status < 400 && location) {
        res.resume()
        if (hops >= maxHops) {
          return finishReject(new Error(`重定向次数超过上限 (${maxHops})`))
        }
        let nextUrl
        try {
          nextUrl = new URL(location, target).href
        } catch {
          return finishReject(new Error(`无效的重定向地址: ${location}`))
        }
        return doOnce(nextUrl, hops + 1).then(finishResolve, finishReject)
      }

      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        const decoded = decompressBuffer(raw, res.headers && res.headers['content-encoding'])
        finishResolve({
          status,
          headers: res.headers || {},
          body: decoded.toString('utf8'),
          rawBody: decoded,
          finalUrl: target
        })
      })
      res.on('error', finishReject)
    })

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms): ${target}`))
    })
    req.on('error', finishReject)
    req.end()
  })

  return doOnce(urlStr, 0)
}

async function resolveShortLink (shortUrl, opts = {}) {
  const maxHops = Number(opts.maxHops) > 0 ? Number(opts.maxHops) : MAX_REDIRECT_HOPS
  const headers = {
    'User-Agent': opts.userAgent || MOBILE_UA,
    ...(opts.headers || {})
  }
  const getFn = typeof opts.httpGet === 'function' ? opts.httpGet : httpGet

  let current = shortUrl
  for (let hop = 0; hop < maxHops; hop++) {
    const res = await getFn(current, {
      timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS,
      followRedirects: false,
      headers
    })
    const location = res.headers && res.headers.location ? String(res.headers.location) : ''
    if (res.status < 300 || res.status >= 400 || !location) {
      // 某些情况下短链可能直接 200 返回包含跳转的 HTML
      const parsedCurrent = parseVideoIdFromUrl(current)
      if (parsedCurrent.awemeId) {
        return { awemeId: parsedCurrent.awemeId, isNoteHint: parsedCurrent.isNoteHint, expandedUrl: current }
      }
      throw new Error(`短链未返回有效跳转 (HTTP ${res.status}): ${current}`)
    }

    let nextUrl
    try {
      nextUrl = new URL(location, current).href
    } catch {
      throw new Error(`短链返回了无效跳转地址: ${location}`)
    }

    let host = ''
    try {
      host = new URL(nextUrl).hostname.toLowerCase()
    } catch {
      host = ''
    }

    if (host === 'live.douyin.com' || host.endsWith('.live.douyin.com')) {
      throw new Error('该短链指向抖音直播间，暂不支持作为点播视频解析下载')
    }
    if (host === 'ixigua.com' || host.endsWith('.ixigua.com')) {
      throw new Error('该短链跳转到西瓜视频，当前原型仅支持抖音视频/图集')
    }

    const parsed = parseVideoIdFromUrl(nextUrl)
    if (parsed.awemeId) {
      return { awemeId: parsed.awemeId, isNoteHint: parsed.isNoteHint, expandedUrl: nextUrl }
    }
    current = nextUrl
  }

  throw new Error(`短链跳转超过 ${maxHops} 次仍未提取到作品 ID`)
}

function extractCanonicalHref (html) {
  const str = String(html || '')
  const linkTags = str.match(/<link\b[^>]*>/gi) || []
  for (const tag of linkTags) {
    if (!/\brel\s*=\s*["']?canonical["']?/i.test(tag)) continue
    const hrefMatch = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
    if (hrefMatch) return hrefMatch[1] || hrefMatch[2] || hrefMatch[3] || ''
  }
  return ''
}

function extractRouterDataFromHtml (html, awemeId = '') {
  const str = String(html || '')
  const canonical = extractCanonicalHref(str)
  const isNoteCanonical = /\/(note|slides)\//i.test(canonical)

  const match = str.match(/window\._ROUTER_DATA\s*=\s*([\s\S]*?)<\/script>/i)
  if (!match) {
    return { canonical, isNoteCanonical, item: null, filtered: null, routerData: null }
  }

  const rawJson = match[1].trim().replace(/;\s*$/, '')
  let routerData
  try {
    routerData = JSON.parse(rawJson)
  } catch {
    return { canonical, isNoteCanonical, item: null, filtered: null, routerData: null }
  }

  let item = null
  let filtered = null
  const loaderData = routerData && typeof routerData.loaderData === 'object' ? routerData.loaderData : null
  if (loaderData) {
    for (const key of Object.keys(loaderData)) {
      const page = loaderData[key]
      if (!page || typeof page !== 'object' || !page.videoInfoRes) continue
      const res = page.videoInfoRes
      if (Array.isArray(res.item_list) && res.item_list.length > 0 && res.item_list[0]) {
        item = res.item_list[0]
        break
      }
      if (Array.isArray(res.filter_list) && res.filter_list.length > 0) {
        const hit = (awemeId && res.filter_list.find((f) => String(f && f.aweme_id) === String(awemeId))) || res.filter_list[0]
        filtered = {
          awemeId: hit && hit.aweme_id ? String(hit.aweme_id) : String(awemeId || ''),
          reason: (hit && (hit.filter_reason || hit.reason)) || 'filtered',
          message: (hit && (hit.detail_msg || hit.message)) || '作品被限制访问，可能需要登录会话'
        }
      }
    }
  }

  return { canonical, isNoteCanonical, item, filtered, routerData }
}

function isHttpUrl (s) {
  return typeof s === 'string' && /^https?:\/\//i.test(s.trim())
}

function extractUrlList (node) {
  if (!node) return []
  const out = []
  const pushItem = (v) => {
    if (!v) return
    if (typeof v === 'string') {
      const s = v.trim()
      if (isHttpUrl(s)) out.push(s)
      return
    }
    if (typeof v === 'object') {
      if (typeof v.src === 'string' && isHttpUrl(v.src)) out.push(v.src.trim())
      else if (typeof v.url === 'string' && isHttpUrl(v.url)) out.push(v.url.trim())
    }
  }
  if (typeof node === 'string') {
    pushItem(node)
  } else if (Array.isArray(node)) {
    for (const item of node) pushItem(item)
  } else if (typeof node === 'object') {
    if (Array.isArray(node.url_list)) {
      for (const item of node.url_list) pushItem(item)
    }
    if (Array.isArray(node.urlList)) {
      for (const item of node.urlList) pushItem(item)
    }
    if (out.length === 0) pushItem(node)
  }
  return out
}

function pickBestUrl (urlList, { avoidWebp = false } = {}) {
  const valid = extractUrlList(urlList)
  if (valid.length === 0) return ''
  if (avoidWebp) {
    const nonWebp = valid.find((u) => !/\.webp(?:[?#]|$)/i.test(u) && !/format=webp/i.test(u))
    if (nonWebp) return nonWebp
  }
  return valid[0]
}

function isRestrictedPrimeUrl (rawUrl) {
  return /web-prime\.douyinvod\.com/i.test(String(rawUrl || ''))
}

function hasOnlyRestrictedPrimeUrls (item) {
  if (!item || item.type !== 'video') return false
  const list = Array.isArray(item.videoCandidates) && item.videoCandidates.length > 0
    ? item.videoCandidates
    : (item.videoUrl ? [item.videoUrl] : [])
  return list.length > 0 && list.every(isRestrictedPrimeUrl)
}

function toNoWatermarkUrl (rawUrl) {
  const s = String(rawUrl || '').trim()
  if (!isHttpUrl(s)) return ''
  try {
    const u = new URL(s)
    // 仅替换 pathname 中的 /playwm/，绝不改动 query 参数中的签名/token
    u.pathname = u.pathname.replace(/\/playwm(\/|$)/g, '/play$1')
    return u.href
  } catch {
    return s
  }
}

function dedupeUrls (list) {
  const out = []
  const seen = new Set()
  for (const raw of list) {
    const u = String(raw || '').trim()
    if (!isHttpUrl(u) || seen.has(u)) continue
    seen.add(u)
    out.push(u)
  }
  return out
}

function isH264Stream (entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.is_h265 === 1 || entry.isH265 === 1 || entry.isH265 === true) return false
  if (entry.is_bytevc1 === 1 || entry.isBytevc1 === 1 || entry.isBytevc1 === true) return false
  const gear = String(entry.gear_name || entry.gearName || '')
  if (/bytevc1|h265|hevc/i.test(gear)) return false
  const codec = entry.codec_type || entry.codecType || ''
  if (typeof codec === 'string' && /bytevc1|h265|hevc/i.test(codec)) return false
  const urls = extractUrlList(entry.play_addr || entry.playAddr)
  if (urls.some((u) => /codec=bytevc1|is_h265=1/i.test(String(u)))) {
    return false
  }
  return true
}

function collectVideoCandidates (video) {
  if (!video || typeof video !== 'object') return []
  const candidates = []

  // bit_rate / bitRateList 列表：按码率降序，优先兼容性最好的 H.264/avc1
  const bitRateList = Array.isArray(video.bit_rate) && video.bit_rate.length > 0
    ? video.bit_rate
    : (Array.isArray(video.bitRateList) ? video.bitRateList : [])
  if (bitRateList.length > 0) {
    const sorted = [...bitRateList]
      .filter((b) => b && extractUrlList(b.play_addr || b.playAddr).length > 0)
      .sort((a, b) => {
        const aH264 = isH264Stream(a) ? 1 : 0
        const bH264 = isH264Stream(b) ? 1 : 0
        const brA = Number(a.bit_rate ?? a.bitRate) || 0
        const brB = Number(b.bit_rate ?? b.bitRate) || 0
        // 两者码率相差不大（<=25%）时优先 H.264，避免 Linux 播放器硬解/兼容性问题
        if (aH264 !== bH264) {
          const maxBr = Math.max(brA, brB, 1)
          if (Math.abs(brA - brB) / maxBr <= 0.25) {
            return bH264 - aH264
          }
        }
        return brB - brA
      })

    for (const entry of sorted) {
      for (const u of extractUrlList(entry.play_addr || entry.playAddr)) {
        candidates.push(toNoWatermarkUrl(u))
      }
    }
  }

  // download_addr 仅作为最后兜底
  for (const field of ['play_addr', 'playAddr', 'play_addr_h264', 'playAddrH264', 'download_addr', 'downloadAddr']) {
    for (const u of extractUrlList(video[field])) {
      candidates.push(toNoWatermarkUrl(u))
    }
  }

  // 去重并将容易 403 的 web-prime 节点排在普通节点之后作为兜底
  const deduped = dedupeUrls(candidates)
  const normalUrls = deduped.filter((u) => !isRestrictedPrimeUrl(u))
  const primeUrls = deduped.filter((u) => isRestrictedPrimeUrl(u))
  return [...normalUrls, ...primeUrls]
}

function normalizeAwemeDetail (item, source = 'L1-share') {
  if (!item || typeof item !== 'object') {
    throw new Error('作品详情数据为空')
  }

  const awemeId = String(item.aweme_id || item.awemeId || item.id || '').trim()
  const desc = String(item.desc || item.title || '').trim()
  const authorObj = (item.author && typeof item.author === 'object')
    ? item.author
    : (item.authorInfo && typeof item.authorInfo === 'object' ? item.authorInfo : {})
  const author = {
    nickname: String(authorObj.nickname || '未知作者').trim(),
    secUid: String(authorObj.sec_uid || authorObj.secUid || '').trim(),
    avatar: pickBestUrl(
      authorObj.avatar_thumb || authorObj.avatarThumb || authorObj.avatar_medium || authorObj.avatarMedium || authorObj.avatarUri,
      { avoidWebp: true }
    )
  }

  // 图集提取
  const rawImages = Array.isArray(item.images) ? item.images : []
  const images = []
  for (const img of rawImages) {
    if (!img || typeof img !== 'object') continue
    const url = pickBestUrl(
      img.url_list || img.urlList || img.download_url_list || img.downloadUrlList,
      { avoidWebp: true }
    )
    if (!url) continue
    const liveRaw = pickBestUrl(img.video?.play_addr || img.video?.playAddr)
    images.push({
      url,
      livePhotoUrl: liveRaw ? toNoWatermarkUrl(liveRaw) : ''
    })
  }

  const isImages = images.length > 0
  const video = item.video && typeof item.video === 'object' ? item.video : {}
  const videoCandidates = isImages ? [] : collectVideoCandidates(video)
  const videoUrl = isImages ? '' : (videoCandidates[0] || '')

  let cover = pickBestUrl(
    video.origin_cover || video.originCover || video.cover || video.coverUrlList || video.dynamic_cover || video.dynamicCover,
    { avoidWebp: true }
  )
  if (!cover && images.length > 0) cover = images[0].url

  // 音乐/原声提取
  let music = null
  const musicObj = item.music && typeof item.music === 'object' ? item.music : null
  const musicUrlFromMusic = pickBestUrl(musicObj?.play_url || musicObj?.playUrl)
  const fallbackAlbumAudio = isImages && isHttpUrl(video.play_addr?.uri || video.playAddr?.uri)
    ? String(video.play_addr?.uri || video.playAddr?.uri).trim()
    : ''
  const musicUrl = musicUrlFromMusic || fallbackAlbumAudio
  if (musicUrl) {
    music = {
      title: String(musicObj?.title || desc || '原声').trim(),
      author: String(musicObj?.author || author.nickname || '').trim(),
      url: musicUrl
    }
  }

  let allowDownload = null
  if (typeof item.prevent_download === 'boolean') {
    allowDownload = !item.prevent_download
  } else if (typeof item.preventDownload === 'boolean') {
    allowDownload = !item.preventDownload
  } else if (item.download && typeof item.download.prevent === 'boolean') {
    allowDownload = !item.download.prevent
  } else if (typeof item.status?.allow_share === 'boolean' && item.status?.allow_download !== undefined) {
    allowDownload = !!item.status.allow_download
  } else if (item.video_control && typeof item.video_control.allow_download === 'boolean') {
    allowDownload = item.video_control.allow_download
  } else if (item.videoControl && typeof item.videoControl.allowDownload === 'boolean') {
    allowDownload = item.videoControl.allowDownload
  }

  const duration = Number(video.duration) || Number(item.duration) || 0
  const width = Number(video.width) || 0
  const height = Number(video.height) || 0
  const canonicalUrl = awemeId
    ? `https://www.douyin.com/${isImages ? 'note' : 'video'}/${awemeId}`
    : ''

  return {
    awemeId,
    type: isImages ? 'images' : 'video',
    source,
    title: desc,
    author,
    cover,
    duration,
    width,
    height,
    allowDownload,
    canonicalUrl,
    videoUrl,
    videoCandidates,
    images,
    music
  }
}

// L0 零额外 API 请求：直接规范化页面内存中已加载的 awemeInfo 或非 blob 的直链视频地址
function normalizeL0Payload (payload) {
  if (!payload || typeof payload !== 'object') return null
  const fallbackId = String(payload.awemeId || '').trim()
  const awemeData = payload.awemeData && typeof payload.awemeData === 'object' ? payload.awemeData : null

  if (awemeData) {
    try {
      const normalized = normalizeAwemeDetail(awemeData, 'L0-memory')
      if (!normalized.awemeId && fallbackId) normalized.awemeId = fallbackId
      if (!normalized.canonicalUrl && normalized.awemeId) {
        normalized.canonicalUrl = `https://www.douyin.com/${normalized.type === 'images' ? 'note' : 'video'}/${normalized.awemeId}`
      }
      if ((normalized.type === 'video' && normalized.videoUrl) || (normalized.type === 'images' && normalized.images.length > 0)) {
        return normalized
      }
    } catch {
      // 继续尝试 directVideoUrl 兜底
    }
  }

  const direct = String(payload.directVideoUrl || '').trim()
  if (isHttpUrl(direct) && !/^blob:/i.test(direct) && isDigitsId(fallbackId)) {
    const cleanUrl = toNoWatermarkUrl(direct)
    if (cleanUrl) {
      return {
        awemeId: fallbackId,
        type: 'video',
        source: 'L0-memory',
        title: String(payload.title || '').trim(),
        author: { nickname: String(payload.authorName || '未知作者').trim(), secUid: '', avatar: '' },
        cover: '',
        duration: 0,
        width: 0,
        height: 0,
        allowDownload: null,
        canonicalUrl: `https://www.douyin.com/video/${fallbackId}`,
        videoUrl: cleanUrl,
        videoCandidates: [cleanUrl],
        images: [],
        music: null
      }
    }
  }

  return null
}

function randomDigits (len) {
  let out = ''
  for (let i = 0; i < len; i++) out += crypto.randomInt(0, 10)
  return out
}

function randomAlnum (len) {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
  let out = ''
  for (let i = 0; i < len; i++) out += chars[crypto.randomInt(0, chars.length)]
  return out
}

async function resolveFinalPlayUrl (playUrl, opts = {}) {
  if (!isHttpUrl(playUrl)) return playUrl
  const getFn = typeof opts.httpGet === 'function' ? opts.httpGet : httpGet
  try {
    const res = await getFn(playUrl, {
      timeoutMs: opts.timeoutMs || 8000,
      followRedirects: false,
      headers: {
        'User-Agent': opts.userAgent || MOBILE_UA,
        ...(opts.headers || {})
      }
    })
    const location = res.headers && res.headers.location ? String(res.headers.location) : ''
    if (res.status >= 300 && res.status < 400 && location) {
      return new URL(location, playUrl).href
    }
  } catch {
    // 跳转失败时回退原地址，由下载器重试
  }
  return playUrl
}

function createNeedL2Error (message, awemeId, isNoteHint, cause) {
  const err = new Error(message)
  err.code = 'L1_NEED_L2'
  err.awemeId = awemeId || ''
  err.isNoteHint = !!isNoteHint
  if (cause) err.cause = cause
  return err
}

async function parseDouyinL1 (rawInput, opts = {}) {
  const getFn = typeof opts.httpGet === 'function' ? opts.httpGet : httpGet
  const shareBaseUrl = String(opts.shareBaseUrl || DEFAULT_SHARE_BASE)
  const slidesApiBaseUrl = String(opts.slidesApiBaseUrl || DEFAULT_SLIDES_API)
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS

  const target = extractInputTarget(rawInput)
  let awemeId = ''
  let isNoteHint = false
  let expandedUrl = target.url || ''

  if (target.kind === 'short') {
    const expanded = await resolveShortLink(target.url, { timeoutMs, httpGet: getFn })
    awemeId = expanded.awemeId
    isNoteHint = expanded.isNoteHint
    expandedUrl = expanded.expandedUrl
  } else {
    awemeId = target.awemeId
    isNoteHint = !!target.isNoteHint
  }

  let shareRes
  try {
    shareRes = await getFn(`${shareBaseUrl}${awemeId}`, {
      timeoutMs,
      followRedirects: true,
      headers: { 'User-Agent': MOBILE_UA }
    })
  } catch (err) {
    throw createNeedL2Error(`L1 分享页请求失败：${err.message}`, awemeId, isNoteHint, err)
  }

  if (shareRes.status < 200 || shareRes.status >= 300) {
    throw createNeedL2Error(`L1 分享页返回 HTTP ${shareRes.status}`, awemeId, isNoteHint)
  }

  const parsedHtml = extractRouterDataFromHtml(shareRes.body, awemeId)
  const trySlides = parsedHtml.isNoteCanonical || isNoteHint
  let rawItem = null

  if (trySlides) {
    const webId = `75${randomDigits(15)}`
    const aBogus = randomAlnum(64)
    const slidesUrl = `${slidesApiBaseUrl}?reflow_source=reflow_page&web_id=${webId}&device_id=${webId}&aweme_ids=%5B${awemeId}%5D&request_source=200&a_bogus=${aBogus}`
    try {
      const slidesRes = await getFn(slidesUrl, {
        timeoutMs,
        followRedirects: true,
        headers: { 'User-Agent': MOBILE_UA }
      })
      if (slidesRes.status >= 200 && slidesRes.status < 300 && slidesRes.body) {
        const json = JSON.parse(slidesRes.body)
        if (Array.isArray(json.aweme_details) && json.aweme_details[0]) {
          rawItem = json.aweme_details[0]
        }
      }
    } catch {
      // slidesinfo 失败则继续回退 _ROUTER_DATA
    }
  }

  if (!rawItem && parsedHtml.item) {
    rawItem = parsedHtml.item
  }

  if (!rawItem) {
    if (parsedHtml.filtered) {
      throw createNeedL2Error(
        `L1 作品被限制 (${parsedHtml.filtered.reason})：${parsedHtml.filtered.message}`,
        awemeId,
        trySlides
      )
    }
    throw createNeedL2Error('L1 分享页未提取到作品数据（可能触发风控或需登录会话）', awemeId, trySlides)
  }

  const normalized = normalizeAwemeDetail(rawItem, 'L1-share')
  if (!normalized.awemeId) normalized.awemeId = awemeId
  if (!normalized.canonicalUrl) {
    normalized.canonicalUrl = `https://www.douyin.com/${normalized.type === 'images' ? 'note' : 'video'}/${awemeId}`
  }

  if (normalized.type === 'video' && !normalized.videoUrl) {
    throw createNeedL2Error('L1 未解析出可用的无水印视频地址', awemeId, trySlides)
  }
  if (normalized.type === 'images' && normalized.images.length === 0) {
    throw createNeedL2Error('L1 未解析出可用的图集图片地址', awemeId, trySlides)
  }

  if (normalized.type === 'video' && normalized.videoUrl && !opts.skipPlayRedirect) {
    const finalUrl = await resolveFinalPlayUrl(normalized.videoUrl, { timeoutMs: Math.min(timeoutMs, 8000), httpGet: getFn })
    if (finalUrl && finalUrl !== normalized.videoUrl) {
      normalized.videoUrl = finalUrl
      normalized.videoCandidates = dedupeUrls([finalUrl, ...normalized.videoCandidates])
    }
  }

  normalized.expandedUrl = expandedUrl
  return normalized
}

function sanitizeFileName (name, fallback = 'douyin_media', maxLen = 80) {
  let out = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  out = out.replace(/^\.+/, '').replace(/[. ]+$/, '')
  if (out.length > maxLen) {
    out = out.slice(0, maxLen).replace(/[. ]+$/, '')
  }
  return out || fallback
}

function uniquePath (targetPath) {
  const dir = path.dirname(targetPath)
  const ext = path.extname(targetPath)
  const base = path.basename(targetPath, ext)
  let candidate = targetPath
  let n = 1
  while (true) {
    try {
      fs.accessSync(candidate)
      candidate = path.join(dir, `${base} (${n})${ext}`)
      n += 1
    } catch {
      return candidate
    }
  }
}

function inferExtFromUrl (urlStr, fallback = '.mp4') {
  try {
    const u = new URL(String(urlStr || ''))
    const ext = path.extname(u.pathname || '').toLowerCase()
    if (['.mp4', '.mov', '.webm', '.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp3', '.m4a', '.aac', '.wav'].includes(ext)) {
      return ext === '.jpeg' ? '.jpg' : ext
    }
    const fmt = (u.searchParams.get('format') || '').toLowerCase()
    if (fmt === 'jpeg' || fmt === 'jpg') return '.jpg'
    if (fmt === 'png') return '.png'
    if (fmt === 'webp') return '.webp'
    if (fmt === 'mp3') return '.mp3'
    if (fmt === 'm4a') return '.m4a'
  } catch {
    // 忽略非法 URL
  }
  return fallback
}

module.exports = {
  MOBILE_UA,
  DESKTOP_UA,
  extractInputTarget,
  parseVideoIdFromUrl,
  httpGet,
  resolveShortLink,
  extractRouterDataFromHtml,
  extractUrlList,
  pickBestUrl,
  isRestrictedPrimeUrl,
  hasOnlyRestrictedPrimeUrls,
  toNoWatermarkUrl,
  normalizeAwemeDetail,
  normalizeL0Payload,
  resolveFinalPlayUrl,
  parseDouyinL1,
  sanitizeFileName,
  uniquePath,
  inferExtFromUrl
}
