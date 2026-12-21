'use strict'

// scripts/patch-lib.js —— 对 com.douyin.otohime/files/resources/app 执行幂等、保换行符、可回滚的补丁安装/卸载

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const DEFAULT_TARGET = '/opt/apps/com.douyin.otohime/files/resources/app'
const BACKUP_DIR_NAME = '.dy-parser-backup'
const MARKER_START = '// >>> DY-PARSER-PATCH-START'
const MARKER_END = '// <<< DY-PARSER-PATCH-END'

const PATCH_FILES = [
  'dy-parser-core.js',
  'dy-parser-downloader.js',
  'dy-parser-session.js',
  'dy-share-btn.js',
  'dy-parse-banner.js',
  'dy-parser.js',
  'dy-parser-preload.js',
  'dy-parser-ui.html'
]

const HOST_FILES = ['dy.js', 'dy-tray.js']

function detectEol (content) {
  return /\r\n/.test(content) ? '\r\n' : '\n'
}

function toLf (content) {
  return content.replace(/\r\n/g, '\n')
}

function toEol (content, eol) {
  return eol === '\r\n' ? content.replace(/\r?\n/g, '\r\n') : toLf(content)
}

function stripMarkedBlocks (content) {
  const eol = detectEol(content)
  const lf = toLf(content)
  const re = new RegExp(`^.*${MARKER_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${MARKER_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*(?:\\n|$)`, 'gm')
  return toEol(lf.replace(re, ''), eol)
}

function wrapBlock (indent, lines) {
  return [
    `${indent}${MARKER_START}`,
    ...lines.map((l) => (l ? `${indent}${l}` : '')),
    `${indent}${MARKER_END}`
  ].join('\n')
}

function insertAfterLine (lf, anchorSubstring, blockLines, fileLabel) {
  const lines = lf.split('\n')
  const idx = lines.findIndex((l) => l.includes(anchorSubstring))
  if (idx < 0) {
    throw new Error(`在 ${fileLabel} 中未找到锚点：${anchorSubstring}`)
  }
  const indentMatch = lines[idx].match(/^(\s*)/)
  const indent = indentMatch ? indentMatch[1] : ''
  const block = wrapBlock(indent, blockLines)
  lines.splice(idx + 1, 0, block)
  return lines.join('\n')
}

function insertBeforeObjectWithLine (lf, anchorSubstring, blockLines, fileLabel) {
  const lines = lf.split('\n')
  const idx = lines.findIndex((l) => l.includes(anchorSubstring))
  if (idx < 0) {
    throw new Error(`在 ${fileLabel} 中未找到锚点：${anchorSubstring}`)
  }
  // 向上回溯找到该菜单对象起始的 `{` 行
  let objStart = idx
  for (let i = idx; i >= 0; i--) {
    if (/^\s*\{\s*$/.test(lines[i])) {
      objStart = i
      break
    }
  }
  const indentMatch = lines[objStart].match(/^(\s*)/)
  const indent = indentMatch ? indentMatch[1] : ''
  const block = wrapBlock(indent, blockLines)
  lines.splice(objStart, 0, block)
  return lines.join('\n')
}

function insertBeforeLine (lf, anchorSubstring, blockLines, fileLabel) {
  const lines = lf.split('\n')
  const idx = lines.findIndex((l) => l.includes(anchorSubstring))
  if (idx < 0) {
    throw new Error(`在 ${fileLabel} 中未找到锚点：${anchorSubstring}`)
  }
  const indentMatch = lines[idx].match(/^(\s*)/)
  const indent = indentMatch ? indentMatch[1] : ''
  const block = wrapBlock(indent, blockLines)
  lines.splice(idx, 0, block)
  return lines.join('\n')
}

function patchDyJs (rawContent) {
  const eol = detectEol(rawContent)
  let lf = toLf(stripMarkedBlocks(rawContent))

  lf = insertAfterLine(
    lf,
    "const { registerBridge, ensureBridgeInstalled } = require('./dy-bridge-main.js')",
    ["const { initParser, destroyParserWindow } = require('./dy-parser.js')"],
    'dy.js'
  )

  // 在 createTray 之前初始化解析模块并显式挂载到 win，避免 dy-tray.js 反向 require('./dy-parser.js')
  lf = insertBeforeLine(
    lf,
    'createTray({ app, win, store })',
    ['win.__dyParser = initParser({ app, win, store })'],
    'dy.js'
  )

  // 在 window-all-closed 中的 destroyTray() 之前插入 destroyParserWindow()
  const lines = lf.split('\n')
  const dtIdx = lines.findIndex((l) => /\bdestroyTray\(\)/.test(l))
  if (dtIdx < 0) {
    throw new Error('在 dy.js 中未找到锚点：destroyTray()')
  }
  const indent = (lines[dtIdx].match(/^(\s*)/) || ['', ''])[1]
  lines.splice(dtIdx, 0, wrapBlock(indent, ['destroyParserWindow()']))
  lf = lines.join('\n')

  return toEol(lf, eol)
}

function patchDyTrayJs (rawContent) {
  const eol = detectEol(rawContent)
  let lf = toLf(stripMarkedBlocks(rawContent))

  lf = insertBeforeObjectWithLine(
    lf,
    "label: '下载路径（'",
    [
      '{',
      "    label: '链接解析下载（无水印）… (Ctrl+Shift+D)',",
      '    click: () => win && win.__dyParser && win.__dyParser.openParserWindow({ autoClipboard: true })',
      '},',
      '{',
      "    label: '解析下载当前播放视频',",
      '    click: () => win && win.__dyParser && win.__dyParser.openParserWindow({ autoCurrent: true })',
      '},'
    ],
    'dy-tray.js'
  )

  return toEol(lf, eol)
}

function checkJsSyntax (filePath) {
  execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' })
}

function restoreFromBackup (targetAppDir) {
  const backupDir = path.join(targetAppDir, BACKUP_DIR_NAME)
  if (!fs.existsSync(backupDir)) return false
  for (const name of HOST_FILES) {
    const bak = path.join(backupDir, name)
    if (fs.existsSync(bak)) {
      fs.copyFileSync(bak, path.join(targetAppDir, name))
    }
  }
  return true
}

function installPatch (targetAppDir = DEFAULT_TARGET, srcDir = path.resolve(__dirname, '..', 'src')) {
  if (!fs.existsSync(targetAppDir)) {
    throw new Error(`目标目录不存在：${targetAppDir}`)
  }
  for (const f of HOST_FILES) {
    if (!fs.existsSync(path.join(targetAppDir, f))) {
      throw new Error(`目标目录缺少 ${f}，请确认是否为 com.douyin.otohime/files/resources/app`)
    }
  }
  for (const f of PATCH_FILES) {
    if (!fs.existsSync(path.join(srcDir, f))) {
      throw new Error(`源文件缺失：${path.join(srcDir, f)}`)
    }
  }

  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  const backupDir = path.join(targetAppDir, BACKUP_DIR_NAME)
  fs.mkdirSync(backupDir, { recursive: true })
  fs.chmodSync(backupDir, 0o755)
  if (isRoot) fs.chownSync(backupDir, 0, 0)
  const createdFreshBackup = !fs.existsSync(path.join(backupDir, 'dy.js'))

  // 仅在首次安装时备份原始文件，确保重复安装不会覆盖原始干净副本
  for (const name of HOST_FILES) {
    const bak = path.join(backupDir, name)
    if (!fs.existsSync(bak)) {
      fs.copyFileSync(path.join(targetAppDir, name), bak)
      fs.chmodSync(bak, 0o644)
      if (isRoot) fs.chownSync(bak, 0, 0)
    }
  }

  try {
    // 拷贝新增模块文件并统一属主/权限（匹配 /opt 系统包规范）
    for (const name of PATCH_FILES) {
      const dst = path.join(targetAppDir, name)
      fs.copyFileSync(path.join(srcDir, name), dst)
      fs.chmodSync(dst, 0o644)
      if (isRoot) fs.chownSync(dst, 0, 0)
    }

    // 读取备份或当前宿主文件并应用补丁（保证幂等）
    const dyPath = path.join(targetAppDir, 'dy.js')
    const trayPath = path.join(targetAppDir, 'dy-tray.js')
    const dyRaw = fs.readFileSync(path.join(backupDir, 'dy.js'), 'utf8')
    const trayRaw = fs.readFileSync(path.join(backupDir, 'dy-tray.js'), 'utf8')

    fs.writeFileSync(dyPath, patchDyJs(dyRaw), 'utf8')
    fs.writeFileSync(trayPath, patchDyTrayJs(trayRaw), 'utf8')

    // 语法校验：失败则自动回滚
    for (const f of [...HOST_FILES, ...PATCH_FILES.filter((n) => n.endsWith('.js'))]) {
      checkJsSyntax(path.join(targetAppDir, f))
    }

    return { ok: true, targetAppDir, backupDir, createdFreshBackup }
  } catch (err) {
    // 回滚
    restoreFromBackup(targetAppDir)
    for (const name of PATCH_FILES) {
      try { fs.unlinkSync(path.join(targetAppDir, name)) } catch { /* 忽略 */ }
    }
    if (createdFreshBackup) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }) } catch { /* 忽略 */ }
    }
    throw new Error(`补丁安装失败，已自动回滚：${err.message}`)
  }
}

function uninstallPatch (targetAppDir = DEFAULT_TARGET) {
  if (!fs.existsSync(targetAppDir)) {
    throw new Error(`目标目录不存在：${targetAppDir}`)
  }
  const backupDir = path.join(targetAppDir, BACKUP_DIR_NAME)
  const restoredFromBackup = restoreFromBackup(targetAppDir)

  if (!restoredFromBackup) {
    for (const name of HOST_FILES) {
      const fp = path.join(targetAppDir, name)
      if (!fs.existsSync(fp)) continue
      const raw = fs.readFileSync(fp, 'utf8')
      if (raw.includes(MARKER_START)) {
        fs.writeFileSync(fp, stripMarkedBlocks(raw), 'utf8')
      }
    }
  }

  for (const name of PATCH_FILES) {
    const fp = path.join(targetAppDir, name)
    if (fs.existsSync(fp)) fs.unlinkSync(fp)
  }

  if (fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true })
  }

  return { ok: true, targetAppDir, restoredFromBackup }
}

function getPatchStatus (targetAppDir = DEFAULT_TARGET) {
  const backupDir = path.join(targetAppDir, BACKUP_DIR_NAME)
  const hasBackup = fs.existsSync(path.join(backupDir, 'dy.js')) && fs.existsSync(path.join(backupDir, 'dy-tray.js'))
  const installedFiles = PATCH_FILES.filter((f) => fs.existsSync(path.join(targetAppDir, f)))
  let dyPatched = false
  let trayPatched = false
  try { dyPatched = fs.readFileSync(path.join(targetAppDir, 'dy.js'), 'utf8').includes(MARKER_START) } catch { /* 忽略 */ }
  try { trayPatched = fs.readFileSync(path.join(targetAppDir, 'dy-tray.js'), 'utf8').includes(MARKER_START) } catch { /* 忽略 */ }
  return {
    targetAppDir,
    installed: dyPatched && trayPatched && installedFiles.length === PATCH_FILES.length,
    dyPatched,
    trayPatched,
    hasBackup,
    installedFiles,
    missingFiles: PATCH_FILES.filter((f) => !installedFiles.includes(f))
  }
}

if (require.main === module) {
  const [, , cmd, targetArg] = process.argv
  const target = targetArg || DEFAULT_TARGET
  try {
    if (cmd === 'install') {
      const res = installPatch(target)
      console.log(`✔ 补丁已安装到：${res.targetAppDir}`)
      console.log(`  原始备份位于：${res.backupDir}`)
    } else if (cmd === 'uninstall') {
      const res = uninstallPatch(target)
      console.log(`✔ 补丁已从以下目录卸载：${res.targetAppDir}（从备份还原：${res.restoredFromBackup ? '是' : '否，已按标记清理'}）`)
    } else if (cmd === 'status') {
      const st = getPatchStatus(target)
      console.log(JSON.stringify(st, null, 2))
    } else {
      console.error('用法：node scripts/patch-lib.js <install|uninstall|status> [targetAppDir]')
      process.exit(1)
    }
  } catch (err) {
    console.error(`✖ ${err.message}`)
    process.exit(1)
  }
}

module.exports = {
  DEFAULT_TARGET,
  BACKUP_DIR_NAME,
  MARKER_START,
  MARKER_END,
  PATCH_FILES,
  HOST_FILES,
  installPatch,
  uninstallPatch,
  getPatchStatus,
  patchDyJs,
  patchDyTrayJs,
  stripMarkedBlocks
}
