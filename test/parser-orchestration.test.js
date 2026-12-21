'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const { createL2Guard, executeQuickDownload } = require('../src/dy-parser-session.js')
const { createDownloader, buildDownloadStrategies } = require('../src/dy-parser-downloader.js')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')

describe('createL2Guard', () => {
  it('强制执行单并发锁与冷却期，并在释放后正确恢复', () => {
    let t = 10000
    const guard = createL2Guard({ cooldownMs: 8000, now: () => t })

    const rel1 = guard.acquire()
    assert.equal(guard.state().inFlight, true)
    assert.throws(() => guard.acquire(), /已有会话解析任务/)

    rel1()
    assert.equal(guard.state().inFlight, false)

    // 冷却期内拒绝
    t += 3000
    assert.throws(() => guard.acquire(), /频率保护/)

    // 冷却期满放行
    t += 5000
    const rel2 = guard.acquire()
    rel2()
    assert.equal(guard.state().inFlight, false)
  })
})

describe('buildDownloadStrategies', () => {
  it('L1 免登录来源优先 mobile-no-referer，L0/L2 优先 electron-session', () => {
    const l1 = buildDownloadStrategies({ isVideo: true, source: 'L1-share' })
    assert.equal(l1[0].label, 'mobile-no-referer')
    assert.equal(l1[0].via, 'node-https')

    const l0 = buildDownloadStrategies({ isVideo: true, source: 'L0-memory', sessionUa: 'CustomUA' })
    assert.equal(l0[0].label, 'electron-session')
    assert.equal(l0[0].via, 'electron-net/follow')
    assert.equal(l0[0].headers['User-Agent'], 'CustomUA')
    assert.equal(l0[0].headers.Origin, 'https://www.douyin.com')
  })
})

describe('executeQuickDownload orchestration', () => {
  const sampleId = '7000000000000000010'
  const nonPrimeL0 = {
    awemeId: sampleId,
    directVideoUrl: 'https://v95-cold.douyinvod.com/video/tos/demo.mp4',
    pageUrl: `https://www.douyin.com/video/${sampleId}`
  }
  const primeOnlyL0 = {
    awemeId: sampleId,
    directVideoUrl: 'https://v11-web-prime.douyinvod.com/video/tos/demo.mp4',
    pageUrl: `https://www.douyin.com/video/${sampleId}`
  }

  it('L0 非 web-prime 命中且下载成功时，不调用 L1 或 L2', async () => {
    let l1Calls = 0
    let l2Calls = 0
    const res = await executeQuickDownload({
      l0Payload: nonPrimeL0,
      parseL1Fn: async () => { l1Calls += 1; throw new Error('should not run') },
      parseL2Fn: async () => { l2Calls += 1; throw new Error('should not run') },
      downloadFn: async (item) => {
        assert.equal(item.source, 'L0-memory')
        return { ok: true, savePath: '/tmp/a.mp4' }
      }
    })
    assert.equal(res.ok, true)
    assert.equal(res.item.source, 'L0-memory')
    assert.equal(l1Calls, 0)
    assert.equal(l2Calls, 0)
  })

  it('L0 仅含 web-prime URL 时直接跳过 L0 下载并直切 L1', async () => {
    let l1Calls = 0
    let l2Calls = 0
    const attempts = []
    const res = await executeQuickDownload({
      l0Payload: primeOnlyL0,
      parseL1Fn: async (id) => {
        l1Calls += 1
        assert.equal(id, sampleId)
        return { awemeId: id, type: 'video', source: 'L1-share', videoUrl: 'https://v95-cold.douyinvod.com/ok.mp4', videoCandidates: ['https://v95-cold.douyinvod.com/ok.mp4'] }
      },
      parseL2Fn: async () => { l2Calls += 1; throw new Error('should not run') },
      downloadFn: async (item, opts) => {
        attempts.push({ source: item.source, suppressFailureEmit: opts.suppressFailureEmit })
        return { ok: true, savePath: '/tmp/l1-fast.mp4' }
      }
    })
    assert.equal(res.ok, true)
    assert.equal(res.savePath, '/tmp/l1-fast.mp4')
    assert.deepEqual(attempts, [{ source: 'L1-share', suppressFailureEmit: false }])
    assert.equal(l1Calls, 1)
    assert.equal(l2Calls, 0)
  })

  it('L0 非 web-prime 下载返回 403 时，抑制中间失败事件并降级到免 Cookie 的 L1', async () => {
    let l1Calls = 0
    let l2Calls = 0
    const stages = []
    const attempts = []

    const res = await executeQuickDownload({
      l0Payload: nonPrimeL0,
      onStage: (s) => stages.push(s),
      parseL1Fn: async (id) => {
        l1Calls += 1
        assert.equal(id, sampleId)
        return { awemeId: id, type: 'video', source: 'L1-share', videoUrl: 'https://v95-cold.douyinvod.com/ok.mp4', videoCandidates: ['https://v95-cold.douyinvod.com/ok.mp4'] }
      },
      parseL2Fn: async () => { l2Calls += 1; throw new Error('should not run') },
      downloadFn: async (item, opts) => {
        attempts.push({ source: item.source, suppressFailureEmit: opts.suppressFailureEmit })
        if (item.source === 'L0-memory') return { ok: false, error: 'http 403' }
        return { ok: true, savePath: '/tmp/l1.mp4' }
      }
    })

    assert.equal(res.ok, true)
    assert.equal(res.savePath, '/tmp/l1.mp4')
    assert.equal(res.item.source, 'L1-share')
    assert.deepEqual(attempts, [
      { source: 'L0-memory', suppressFailureEmit: true },
      { source: 'L1-share', suppressFailureEmit: false }
    ])
    assert.equal(l1Calls, 1)
    assert.equal(l2Calls, 0)
    assert.ok(stages.some((s) => s.includes('L1')))
  })

  it('L0 未命中且 L1 抛出 L1_NEED_L2 时，降级到 L2', async () => {
    let l2Calls = 0
    const res = await executeQuickDownload({
      l0Payload: { awemeData: null, awemeId: sampleId, directVideoUrl: 'blob:https://www.douyin.com/1' },
      parseL1Fn: async (id) => {
        const err = new Error('need login')
        err.code = 'L1_NEED_L2'
        err.awemeId = id
        throw err
      },
      parseL2Fn: async (id) => {
        l2Calls += 1
        return { awemeId: id, type: 'video', source: 'L2-session', videoUrl: 'https://cdn.example/l2.mp4', videoCandidates: ['https://cdn.example/l2.mp4'] }
      },
      downloadFn: async (item) => ({ ok: true, savePath: `/tmp/${item.source}.mp4` })
    })
    assert.equal(res.ok, true)
    assert.equal(res.item.source, 'L2-session')
    assert.equal(l2Calls, 1)
  })
})

describe('createDownloader suppressFailureEmit', () => {
  it('suppressFailureEmit=true 时不发 failed 事件，false 时发 1 条且带 mediaType', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-dl-test-'))
    try {
      const mockBridge = {
        readDownloadDir: () => tmpDir,
        sessionCookieHeader: async () => '',
        logLine: () => {},
        netDownloadToFile: ({ onDone }) => {
          setImmediate(() => onDone({ ok: false, error: 'http 403', received: 0, total: 0 }))
          return { cancel () {} }
        }
      }
      const dl = createDownloader({ store: {}, session: null, bridge: mockBridge, log: () => {} })
      const item = {
        awemeId: '7000000000000000010',
        type: 'video',
        source: 'L1-share',
        title: '测试',
        videoUrl: 'https://cdn.example/v.mp4',
        videoCandidates: ['https://cdn.example/v.mp4']
      }

      const events1 = []
      const sender1 = { isDestroyed: () => false, send: (_ch, p) => events1.push(p) }
      const r1 = await dl.downloadParsedMedia(sender1, { item, targetType: 'video', progressChannel: 'dy-parser:quick-progress', reqId: 'r1', suppressFailureEmit: true })
      assert.equal(r1.ok, false)
      assert.equal(events1.filter((e) => e.state === 'failed').length, 0)
      assert.ok(events1.every((e) => e.mediaType === 'video'))

      const events2 = []
      const sender2 = { isDestroyed: () => false, send: (_ch, p) => events2.push(p) }
      const r2 = await dl.downloadParsedMedia(sender2, { item, targetType: 'video', progressChannel: 'dy-parser:quick-progress', reqId: 'r2', suppressFailureEmit: false })
      assert.equal(r2.ok, false)
      assert.equal(events2.filter((e) => e.state === 'failed').length, 1)
      assert.ok(events2.every((e) => e.mediaType === 'video'))
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
