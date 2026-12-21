'use strict'

const { describe, it, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  extractInputTarget,
  parseVideoIdFromUrl,
  extractRouterDataFromHtml,
  extractUrlList,
  hasOnlyRestrictedPrimeUrls,
  normalizeAwemeDetail,
  normalizeL0Payload,
  toNoWatermarkUrl,
  parseDouyinL1,
  sanitizeFileName,
  uniquePath,
  inferExtFromUrl
} = require('../src/dy-parser-core.js')

const tempDirs = []
after(() => {
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe('extractInputTarget & parseVideoIdFromUrl', () => {
  it('解析抖音分享口令中的短链', () => {
    const text = '4.89 复制打开抖音，看看【测试作者的作品】 https://v.douyin.com/iYabcd12/ 12/21'
    const res = extractInputTarget(text)
    assert.equal(res.kind, 'short')
    assert.equal(res.url, 'https://v.douyin.com/iYabcd12/')
  })

  it('解析 www.douyin.com/video/<id>', () => {
    const res = extractInputTarget('https://www.douyin.com/video/7424432820954598707')
    assert.deepEqual(res.kind, 'id')
    assert.equal(res.awemeId, '7424432820954598707')
    assert.equal(res.isNoteHint, false)
  })

  it('解析 www.douyin.com/note/<id>', () => {
    const res = extractInputTarget('https://www.douyin.com/note/7424432820954598708?foo=1')
    assert.equal(res.kind, 'id')
    assert.equal(res.awemeId, '7424432820954598708')
    assert.equal(res.isNoteHint, true)
  })

  it('解析 iesdouyin 分享页 video 与 note 链接', () => {
    const v = extractInputTarget('https://www.iesdouyin.com/share/video/7424432820954598709/?region=CN')
    assert.equal(v.awemeId, '7424432820954598709')
    assert.equal(v.isNoteHint, false)
    const n = extractInputTarget('https://www.iesdouyin.com/share/note/7424432820954598710/')
    assert.equal(n.awemeId, '7424432820954598710')
    assert.equal(n.isNoteHint, true)
  })

  it('解析 modal_id 查询参数', () => {
    const res = extractInputTarget('https://www.douyin.com/jingxuan?modal_id=7555093909760789812')
    assert.equal(res.kind, 'id')
    assert.equal(res.awemeId, '7555093909760789812')
    const userModal = parseVideoIdFromUrl('https://www.douyin.com/user/MS4wLjAB?modal_id=7555093909760789813')
    assert.equal(userModal.awemeId, '7555093909760789813')
  })

  it('解析裸数字 awemeId 与口令末句标点清理', () => {
    assert.equal(extractInputTarget('7424432820954598707').awemeId, '7424432820954598707')
    const withPunct = extractInputTarget('看这个视频：https://www.douyin.com/video/7424432820954598707。')
    assert.equal(withPunct.awemeId, '7424432820954598707')
  })

  it('拒绝直播间与非抖音链接', () => {
    assert.throws(() => extractInputTarget('https://live.douyin.com/123456789'), /直播间/)
    assert.throws(() => extractInputTarget('https://www.bilibili.com/video/BV1xx411c7mD'), /非抖音/)
    assert.throws(() => extractInputTarget('   '), /请输入/)
  })
})

describe('extractRouterDataFromHtml', () => {
  it('提取普通视频 _ROUTER_DATA', () => {
    const html = `<html><head><link rel="canonical" href="https://www.iesdouyin.com/share/video/7000000000000000001/"></head>
    <body><script>window._ROUTER_DATA = {"loaderData":{"video_(id)/page":{"videoInfoRes":{"item_list":[{"aweme_id":"7000000000000000001","desc":"hello"}]}}}}</script></body></html>`
    const res = extractRouterDataFromHtml(html, '7000000000000000001')
    assert.equal(res.isNoteCanonical, false)
    assert.equal(res.item.aweme_id, '7000000000000000001')
    assert.equal(res.filtered, null)
  })

  it('识别 /note/ canonical 标记', () => {
    const html = `<html><head><link rel='canonical' href='https://www.iesdouyin.com/share/note/7000000000000000002/'></head></html>`
    const res = extractRouterDataFromHtml(html, '7000000000000000002')
    assert.equal(res.isNoteCanonical, true)
    assert.equal(res.item, null)
  })

  it('提取 filter_list 风控/限制原因', () => {
    const html = `<script>window._ROUTER_DATA = {"loaderData":{"video_(id)/page":{"videoInfoRes":{"item_list":[],"filter_list":[{"aweme_id":"7000000000000000003","filter_reason":"login_required","detail_msg":"请登录"}]}}}};</script>`
    const res = extractRouterDataFromHtml(html, '7000000000000000003')
    assert.equal(res.item, null)
    assert.equal(res.filtered.reason, 'login_required')
    assert.equal(res.filtered.message, '请登录')
  })
})

describe('normalizeAwemeDetail & URL helpers', () => {
  it('toNoWatermarkUrl 仅替换 pathname 中的 /playwm/，不破坏 query 签名', () => {
    assert.equal(
      toNoWatermarkUrl('https://aweme.snssdk.com/aweme/v1/playwm/?video_id=abc&ratio=1080p'),
      'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc&ratio=1080p'
    )
    assert.equal(
      toNoWatermarkUrl('https://v26.douyinvod.com/video/playwm/item?token=sig_playwm_keep'),
      'https://v26.douyinvod.com/video/play/item?token=sig_playwm_keep'
    )
  })

  it('collectVideoCandidates 将 web-prime 节点排在普通节点之后', () => {
    const item = {
      aweme_id: '7000000000000000010',
      desc: '节点排序测试',
      video: {
        bit_rate: [
          { bit_rate: 2500000, is_h265: 0, play_addr: { url_list: ['https://v11-web-prime.douyinvod.com/video/tos/a.mp4'] } },
          { bit_rate: 1200000, is_h265: 0, play_addr: { url_list: ['https://v95-cold.douyinvod.com/video/tos/b.mp4'] } }
        ]
      }
    }
    const n = normalizeAwemeDetail(item, 'L0-memory')
    assert.equal(n.videoCandidates[0], 'https://v95-cold.douyinvod.com/video/tos/b.mp4')
    assert.equal(n.videoCandidates[1], 'https://v11-web-prime.douyinvod.com/video/tos/a.mp4')
    assert.equal(hasOnlyRestrictedPrimeUrls(n), false)
    assert.equal(hasOnlyRestrictedPrimeUrls({
      type: 'video',
      videoCandidates: [
        'https://v11-web-prime.douyinvod.com/video/tos/a.mp4',
        'https://v26-web-prime.douyinvod.com/video/tos/b.mp4'
      ]
    }), true)
    assert.equal(hasOnlyRestrictedPrimeUrls({ type: 'images', videoCandidates: ['https://v11-web-prime.douyinvod.com/a.mp4'] }), false)
  })

  it('视频规范化：优先 H.264 近似码率并去水印', () => {
    const item = {
      aweme_id: '7111111111111111111',
      desc: '测试视频',
      prevent_download: true,
      author: { nickname: '作者A', sec_uid: 'sec1', avatar_thumb: { url_list: ['https://p.example/a.webp', 'https://p.example/a.jpeg'] } },
      video: {
        duration: 15000,
        width: 1080,
        height: 1920,
        cover: { url_list: ['https://p.example/c.webp', 'https://p.example/c.jpg'] },
        bit_rate: [
          { bit_rate: 2100000, gear_name: 'adapt_h265_1080', is_h265: 1, play_addr: { url_list: ['https://cdn.example/h265/playwm/?v=1'] } },
          { bit_rate: 1900000, gear_name: 'normal_1080_0', is_h265: 0, play_addr: { url_list: ['https://cdn.example/h264/playwm/?v=1'] } }
        ],
        play_addr: { url_list: ['https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v1'] }
      },
      music: { title: 'BGM', author: '音乐人', play_url: { url_list: ['https://m.example/bgm.mp3'] } }
    }
    const n = normalizeAwemeDetail(item, 'L2-session')
    assert.equal(n.type, 'video')
    assert.equal(n.source, 'L2-session')
    assert.equal(n.allowDownload, false)
    assert.equal(n.cover, 'https://p.example/c.jpg')
    assert.equal(n.author.avatar, 'https://p.example/a.jpeg')
    assert.equal(n.videoUrl, 'https://cdn.example/h264/play/?v=1')
    assert.ok(n.videoCandidates.includes('https://cdn.example/h265/play/?v=1'))
    assert.ok(n.videoCandidates.includes('https://aweme.snssdk.com/aweme/v1/play/?video_id=v1'))
    assert.equal(n.music.url, 'https://m.example/bgm.mp3')
  })

  it('图集规范化：优先非 webp、提取 LivePhoto 与原声', () => {
    const item = {
      aweme_id: '7222222222222222222',
      desc: '测试图集',
      author: { nickname: '作者B', sec_uid: 'sec2' },
      images: [
        {
          url_list: ['https://p.example/1.webp', 'https://p.example/1.png'],
          video: { play_addr: { url_list: ['https://cdn.example/live/playwm/?id=1'] } }
        },
        {
          url_list: ['https://p.example/2.jpeg']
        }
      ],
      video: { play_addr: { uri: 'https://m.example/album-audio.mp3' } }
    }
    const n = normalizeAwemeDetail(item, 'L1-share')
    assert.equal(n.type, 'images')
    assert.equal(n.videoUrl, '')
    assert.equal(n.images.length, 2)
    assert.equal(n.images[0].url, 'https://p.example/1.png')
    assert.equal(n.images[0].livePhotoUrl, 'https://cdn.example/live/play/?id=1')
    assert.equal(n.images[1].url, 'https://p.example/2.jpeg')
    assert.equal(n.music.url, 'https://m.example/album-audio.mp3')
    assert.equal(n.canonicalUrl, 'https://www.douyin.com/note/7222222222222222222')
  })

  it('extractUrlList 兼容数组、{src} 对象与 urlList', () => {
    assert.deepEqual(extractUrlList([{ src: 'https://a.example/1.mp4' }, { url: 'https://a.example/2.mp4' }]), [
      'https://a.example/1.mp4',
      'https://a.example/2.mp4'
    ])
    assert.deepEqual(extractUrlList({ urlList: ['https://b.example/img.jpg'] }), ['https://b.example/img.jpg'])
    assert.deepEqual(extractUrlList('https://c.example/x.mp3'), ['https://c.example/x.mp3'])
  })

  it('camelCase React awemeInfo 规范化与 L0 直取/兜底', () => {
    const reactAweme = {
      awemeId: '7444444444444444444',
      desc: 'PC 内存视频',
      preventDownload: true,
      authorInfo: {
        nickname: '前端博主',
        secUid: 'sec-fe',
        avatarUri: 'https://p.example/avatar.jpg'
      },
      video: {
        duration: 21000,
        width: 1080,
        height: 1920,
        coverUrlList: ['https://p.example/cover.webp', 'https://p.example/cover.jpg'],
        bitRateList: [
          { bitRate: 1800000, gearName: 'normal_1080', isH265: false, playAddr: [{ src: 'https://cdn.example/h264/playwm/?v=9' }] },
          { bitRate: 1900000, gearName: 'adapt_bytevc1', isBytevc1: true, playAddr: [{ src: 'https://cdn.example/h265/playwm/?v=9' }] }
        ],
        playAddr: [{ src: 'https://cdn.example/fallback.mp4' }]
      },
      music: {
        title: '背景曲',
        author: '作曲',
        playUrl: { urlList: ['https://m.example/track.mp3'] }
      }
    }

    const hit = normalizeL0Payload({ awemeData: reactAweme, awemeId: reactAweme.awemeId })
    assert.ok(hit)
    assert.equal(hit.source, 'L0-memory')
    assert.equal(hit.allowDownload, false)
    assert.equal(hit.author.nickname, '前端博主')
    assert.equal(hit.cover, 'https://p.example/cover.jpg')
    assert.equal(hit.videoUrl, 'https://cdn.example/h264/play/?v=9')
    assert.equal(hit.music.url, 'https://m.example/track.mp3')

    const directHit = normalizeL0Payload({
      awemeData: null,
      awemeId: '7555555555555555555',
      directVideoUrl: 'https://v26-web.douyinvod.com/playwm/?v=1'
    })
    assert.ok(directHit)
    assert.equal(directHit.source, 'L0-memory')
    assert.equal(directHit.videoUrl, 'https://v26-web.douyinvod.com/play/?v=1')

    // blob: 无直链时应返回 null，让调用方降级 L1 → L2
    assert.equal(normalizeL0Payload({
      awemeData: null,
      awemeId: '7555555555555555555',
      directVideoUrl: 'blob:https://www.douyin.com/abc-123'
    }), null)
  })
})

describe('sanitizeFileName, uniquePath & inferExtFromUrl', () => {
  it('清理非法文件名并限制长度', () => {
    assert.equal(sanitizeFileName(' a/b:c*d?e"f<g>h|i '), 'a_b_c_d_e_f_g_h_i')
    assert.equal(sanitizeFileName('...', 'fallback'), 'fallback')
    assert.equal(sanitizeFileName('x'.repeat(100), 'fb', 20).length, 20)
  })

  it('uniquePath 在文件与目录重名时自动编号', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-parser-uniq-'))
    tempDirs.push(dir)
    const fp = path.join(dir, 'demo.mp4')
    fs.writeFileSync(fp, '1')
    assert.equal(uniquePath(fp), path.join(dir, 'demo (1).mp4'))

    const sub = path.join(dir, 'album')
    fs.mkdirSync(sub)
    assert.equal(uniquePath(sub), path.join(dir, 'album (1)'))
  })

  it('inferExtFromUrl 正确推断扩展名', () => {
    assert.equal(inferExtFromUrl('https://x.com/a/b.jpeg?q=1', '.jpg'), '.jpg')
    assert.equal(inferExtFromUrl('https://x.com/a/b?format=png', '.jpg'), '.png')
    assert.equal(inferExtFromUrl('https://x.com/a/b', '.mp4'), '.mp4')
  })
})

describe('parseDouyinL1 mock server end-to-end', () => {
  it('完成短链 302 → _ROUTER_DATA SSR → 视频 302 最终直链与 slidesinfo 图集流程', async () => {
    let baseUrl = ''
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, baseUrl)
      if (u.pathname === '/share/video/7333333333333333331') {
        const routerData = {
          loaderData: {
            'video_(id)/page': {
              videoInfoRes: {
                item_list: [{
                  aweme_id: '7333333333333333331',
                  desc: 'E2E 视频',
                  author: { nickname: '测试号' },
                  video: {
                    play_addr: { url_list: [`${baseUrl}/playwm/7333333333333333331`] },
                    cover: { url_list: [`${baseUrl}/cover.jpg`] }
                  }
                }]
              }
            }
          }
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<link rel="canonical" href="https://www.iesdouyin.com/share/video/7333333333333333331/"><script>window._ROUTER_DATA = ${JSON.stringify(routerData)}</script>`)
        return
      }
      if (u.pathname === '/play/7333333333333333331') {
        res.writeHead(302, { Location: `${baseUrl}/cdn/final-video.mp4` })
        res.end()
        return
      }
      if (u.pathname === '/share/video/7333333333333333332') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<link rel="canonical" href="https://www.iesdouyin.com/share/note/7333333333333333332/"><script>window._ROUTER_DATA = {"loaderData":{}}</script>')
        return
      }
      if (u.pathname === '/web/api/v2/aweme/slidesinfo/') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          aweme_details: [{
            aweme_id: '7333333333333333332',
            desc: 'E2E 图集',
            author: { nickname: '图集作者' },
            images: [{ url_list: [`${baseUrl}/img1.jpg`] }],
            music: { title: 'BGM', play_url: { url_list: [`${baseUrl}/bgm.mp3`] } }
          }]
        }))
        return
      }
      if (u.pathname === '/share/video/7333333333333333333') {
        const rd = {
          loaderData: {
            'video_(id)/page': {
              videoInfoRes: {
                item_list: [],
                filter_list: [{ aweme_id: '7333333333333333333', filter_reason: 'risk_control', detail_msg: '需要验证' }]
              }
            }
          }
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<script>window._ROUTER_DATA = ${JSON.stringify(rd)}</script>`)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      // 1) 视频解析 + 302 展开最终直链
      const videoRes = await parseDouyinL1('https://www.douyin.com/video/7333333333333333331', {
        shareBaseUrl: `${baseUrl}/share/video/`,
        slidesApiBaseUrl: `${baseUrl}/web/api/v2/aweme/slidesinfo/`
      })
      assert.equal(videoRes.type, 'video')
      assert.equal(videoRes.videoUrl, `${baseUrl}/cdn/final-video.mp4`)

      // 2) 图集走 slidesinfo
      const noteRes = await parseDouyinL1('https://www.douyin.com/note/7333333333333333332', {
        shareBaseUrl: `${baseUrl}/share/video/`,
        slidesApiBaseUrl: `${baseUrl}/web/api/v2/aweme/slidesinfo/`
      })
      assert.equal(noteRes.type, 'images')
      assert.equal(noteRes.images[0].url, `${baseUrl}/img1.jpg`)
      assert.equal(noteRes.music.url, `${baseUrl}/bgm.mp3`)

      // 3) 被风控/限制时抛出 L1_NEED_L2 并携带 awemeId
      await assert.rejects(
        () => parseDouyinL1('7333333333333333333', {
          shareBaseUrl: `${baseUrl}/share/video/`,
          slidesApiBaseUrl: `${baseUrl}/web/api/v2/aweme/slidesinfo/`
        }),
        (err) => err.code === 'L1_NEED_L2' && err.awemeId === '7333333333333333333'
      )
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
