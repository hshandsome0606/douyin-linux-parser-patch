#!/usr/bin/env node
'use strict'

// scripts/cli-parse.js —— 免安装补丁的命令行 L1 快速解析与下载测试工具
// 用法：node scripts/cli-parse.js "<抖音分享链接或口令>" [--download [输出目录]]

const fs = require('fs')
const path = require('path')
const http = require('http')
const https = require('https')
const os = require('os')

const {
  MOBILE_UA,
  parseDouyinL1,
  sanitizeFileName,
  uniquePath,
  inferExtFromUrl
} = require('../src/dy-parser-core.js')

function downloadFile (urlStr, destPath, maxHops = 5) {
  return new Promise((resolve, reject) => {
    const go = (target, hops) => {
      const u = new URL(target)
      const lib = u.protocol === 'http:' ? http : https
      const req = lib.get(target, { headers: { 'User-Agent': MOBILE_UA } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          if (hops >= maxHops) return reject(new Error('重定向次数过多'))
          return go(new URL(res.headers.location, target).href, hops + 1)
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume()
          return reject(new Error(`HTTP ${res.statusCode}`))
        }
        const ct = String(res.headers['content-type'] || '')
        if (/text\/html/i.test(ct)) {
          res.resume()
          return reject(new Error(`服务端返回 HTML 而非媒体文件 (${ct})`))
        }
        const tmp = `${destPath}.part`
        const out = fs.createWriteStream(tmp)
        let got = 0
        res.on('data', (chunk) => { got += chunk.length })
        res.pipe(out)
        out.on('finish', () => {
          out.close(() => {
            fs.renameSync(tmp, destPath)
            resolve({ bytes: got, path: destPath })
          })
        })
        out.on('error', (err) => {
          try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
          reject(err)
        })
      })
      req.setTimeout(30000, () => req.destroy(new Error('下载超时')))
      req.on('error', reject)
    }
    go(urlStr, 0)
  })
}

async function main () {
  const args = process.argv.slice(2)
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log('用法：node scripts/cli-parse.js "<抖音分享链接或口令>" [--download [输出目录]]')
    process.exit(0)
  }

  let input = ''
  let wantDownload = false
  let outDir = path.join(os.homedir(), 'Downloads')

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--download') {
      wantDownload = true
      if (args[i + 1] && !args[i + 1].startsWith('-')) {
        outDir = path.resolve(args[i + 1])
        i += 1
      }
    } else if (!input) {
      input = args[i]
    }
  }

  if (!input) {
    console.error('✖ 请提供抖音分享链接、口令或作品 ID')
    process.exit(1)
  }

  const item = await parseDouyinL1(input)
  console.log(JSON.stringify(item, null, 2))

  if (!wantDownload) return

  fs.mkdirSync(outDir, { recursive: true })
  const baseName = `${sanitizeFileName(item.title || item.author.nickname, 'douyin', 60)}_${item.awemeId}`

  if (item.type === 'video') {
    const target = uniquePath(path.join(outDir, `${baseName}.mp4`))
    console.log(`\n正在下载无水印视频 → ${target}`)
    const res = await downloadFile(item.videoUrl, target)
    console.log(`✔ 下载完成：${res.path} (${(res.bytes / 1048576).toFixed(2)} MB)`)
  } else {
    const folder = uniquePath(path.join(outDir, baseName))
    fs.mkdirSync(folder, { recursive: true })
    console.log(`\n正在下载图集（${item.images.length} 张）→ ${folder}`)
    for (let i = 0; i < item.images.length; i++) {
      const num = String(i + 1).padStart(2, '0')
      const img = item.images[i]
      const fp = path.join(folder, `${num}${inferExtFromUrl(img.url, '.jpg')}`)
      await downloadFile(img.url, fp)
      if (img.livePhotoUrl) {
        await downloadFile(img.livePhotoUrl, path.join(folder, `${num}_live.mp4`))
      }
    }
    if (item.music && item.music.url) {
      await downloadFile(item.music.url, path.join(folder, `bgm${inferExtFromUrl(item.music.url, '.mp3')}`))
    }
    console.log(`✔ 图集下载完成：${folder}`)
  }
}

main().catch((err) => {
  console.error(`✖ ${err.message}`)
  if (err.code === 'L1_NEED_L2') {
    console.error('提示：L1 免登录直解受限，可安装补丁后在 Linux 抖音客户端内自动切换 L2 会话解析。')
  }
  process.exit(1)
})
