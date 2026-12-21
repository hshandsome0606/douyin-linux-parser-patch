'use strict'

const { describe, it, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { execFileSync } = require('node:child_process')

const {
  DEFAULT_TARGET,
  BACKUP_DIR_NAME,
  PATCH_FILES,
  HOST_FILES,
  MARKER_START,
  installPatch,
  uninstallPatch,
  getPatchStatus
} = require('../scripts/patch-lib.js')
const { buildShareBtnScript } = require('../src/dy-share-btn.js')
const { buildParseBannerScript } = require('../src/dy-parse-banner.js')

const ELECTRON_BIN = '/opt/apps/com.douyin.otohime/files/douyin'
const tempDirs = []

after(() => {
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

function writeSyntheticCrlfFixtures (dir) {
  const dyFixture = [
    "const { app } = require('electron')",
    "const { createTray, destroyTray } = require('./dy-tray.js')",
    "const { registerBridge, ensureBridgeInstalled } = require('./dy-bridge-main.js')",
    'function createWindow () {',
    '  const win = {}',
    '  const store = {}',
    '  createTray({ app, win, store })',
    '}',
    "app.on('window-all-closed', () => {",
    '  destroyTray()',
    '  app.quit()',
    '})',
    ''
  ].join('\r\n')

  const trayFixture = [
    "const { readDownloadDir } = require('./dy-bridge-main.js');",
    'function createTray ({ win }) {',
    '  const dir = readDownloadDir()',
    '  return [',
    '    {',
    "      label: '下载路径（' + dir + '）',",
    '      submenu: []',
    '    }',
    '  ]',
    '}',
    'module.exports = { createTray }',
    ''
  ].join('\r\n')

  fs.writeFileSync(path.join(dir, 'dy.js'), dyFixture, 'utf8')
  fs.writeFileSync(path.join(dir, 'dy-tray.js'), trayFixture, 'utf8')
}

function makeSandboxAppCopy () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-patch-sandbox-'))
  tempDirs.push(dir)

  // Priority 1: clean original backup from an already-patched local installation
  const backupDir = path.join(DEFAULT_TARGET, BACKUP_DIR_NAME)
  if (HOST_FILES.every((f) => fs.existsSync(path.join(backupDir, f)))) {
    for (const f of HOST_FILES) {
      fs.copyFileSync(path.join(backupDir, f), path.join(dir, f))
    }
    return dir
  }

  // Priority 2: unpatched local installation
  if (HOST_FILES.every((f) => fs.existsSync(path.join(DEFAULT_TARGET, f)))) {
    const dyText = fs.readFileSync(path.join(DEFAULT_TARGET, 'dy.js'), 'utf8')
    const trayText = fs.readFileSync(path.join(DEFAULT_TARGET, 'dy-tray.js'), 'utf8')
    if (!dyText.includes(MARKER_START) && !trayText.includes(MARKER_START)) {
      for (const f of HOST_FILES) {
        fs.copyFileSync(path.join(DEFAULT_TARGET, f), path.join(dir, f))
      }
      return dir
    }
  }

  // Priority 3: portable synthetic CRLF fixtures (CI / machines without com.douyin.otohime)
  writeSyntheticCrlfFixtures(dir)
  return dir
}

function assertInstallIdempotentUninstall (sandbox) {
  const origBytes = {}
  for (const f of HOST_FILES) {
    origBytes[f] = fs.readFileSync(path.join(sandbox, f))
  }

  // 1) Initial state: not installed
  assert.equal(getPatchStatus(sandbox).installed, false)

  // 2) Install
  const r1 = installPatch(sandbox)
  assert.equal(r1.ok, true)
  assert.equal(r1.createdFreshBackup, true)

  const st1 = getPatchStatus(sandbox)
  assert.equal(st1.installed, true)
  assert.equal(st1.hasBackup, true)

  // Preserve CRLF line endings
  for (const f of HOST_FILES) {
    const origHasCrlf = origBytes[f].toString('utf8').includes('\r\n')
    const patchedText = fs.readFileSync(path.join(sandbox, f), 'utf8')
    if (origHasCrlf) {
      assert.ok(patchedText.includes('\r\n'), `${f} 应保留 CRLF`)
      assert.equal(/\r?\n/.test(patchedText.replace(/\r\n/g, '')), false, `${f} 不应混入裸 LF`)
    }
  }

  // Optional syntax check under Electron bundled Node runtime
  if (fs.existsSync(ELECTRON_BIN)) {
    for (const f of [...HOST_FILES, ...PATCH_FILES.filter((n) => n.endsWith('.js'))]) {
      execFileSync(ELECTRON_BIN, ['--check', path.join(sandbox, f)], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: 'pipe'
      })
    }
  }

  // 3) Idempotent reinstall: marker counts remain identical and dy-tray.js has no reverse require
  const countMarkers = (fp) => (fs.readFileSync(fp, 'utf8').match(new RegExp(MARKER_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length
  const dyCount1 = countMarkers(path.join(sandbox, 'dy.js'))
  const trayCount1 = countMarkers(path.join(sandbox, 'dy-tray.js'))
  assert.equal(dyCount1, 3)
  assert.equal(trayCount1, 1)
  assert.equal(fs.readFileSync(path.join(sandbox, 'dy-tray.js'), 'utf8').includes("require('./dy-parser.js')"), false)

  const r2 = installPatch(sandbox)
  assert.equal(r2.ok, true)
  assert.equal(r2.createdFreshBackup, false)
  assert.equal(countMarkers(path.join(sandbox, 'dy.js')), dyCount1)
  assert.equal(countMarkers(path.join(sandbox, 'dy-tray.js')), trayCount1)

  // 4) Uninstall and assert byte-for-byte restoration
  const ur = uninstallPatch(sandbox)
  assert.equal(ur.ok, true)
  assert.equal(ur.restoredFromBackup, true)

  for (const f of HOST_FILES) {
    const afterBytes = fs.readFileSync(path.join(sandbox, f))
    assert.ok(origBytes[f].equals(afterBytes), `${f} 卸载后应与原文件字节级一致`)
  }
  for (const f of PATCH_FILES) {
    assert.equal(fs.existsSync(path.join(sandbox, f)), false, `${f} 卸载后应被删除`)
  }
  assert.equal(getPatchStatus(sandbox).installed, false)
}

describe('patch-lib sandbox install / idempotency / uninstall', () => {
  it('安装、保留 CRLF、幂等重复安装、Electron 语法检查、卸载后字节级还原', () => {
    const sandbox = makeSandboxAppCopy()
    assertInstallIdempotentUninstall(sandbox)
  })

  it('在合成 CRLF 宿主夹具上同样可完整安装、幂等重装并字节级还原（可移植性校验）', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dy-patch-fixture-'))
    tempDirs.push(sandbox)
    writeSyntheticCrlfFixtures(sandbox)
    assertInstallIdempotentUninstall(sandbox)
  })

  it('buildShareBtnScript 输出合法 JS 且不改动 React TextNode 或插入兄弟节点', () => {
    const code = buildShareBtnScript()
    assert.doesNotThrow(() => new vm.Script(code, { filename: 'dy-share-btn-injected.js' }))
    assert.ok(code.includes('dy-parser:quick-download'))
    assert.ok(!/window\.fetch\s*=/.test(code))
    assert.ok(!/XMLHttpRequest\.prototype/.test(code))
    assert.ok(!/\.nodeValue\s*=/.test(code))
    assert.ok(!code.includes('insertAdjacentElement'))
    assert.ok(code.includes('data-dy-copy-label'))
    assert.ok(code.includes('if (!matched'))
  })

  it('buildParseBannerScript 输出合法 JS 且对齐原生 CSS 变量与文案', () => {
    const code = buildParseBannerScript()
    assert.doesNotThrow(() => new vm.Script(code, { filename: 'dy-parse-banner-injected.js' }))
    assert.ok(!code.includes('innerHTML'))
    for (const token of ['--color-bg-b2', '--color-text-t0', '--color-text-t1', '--color-bg-b3']) {
      assert.ok(code.includes(token), `缺少原生 CSS 变量 ${token}`)
    }
    for (const label of ['解析中', '取消解析', '解析完成', '打开目录', '解析失败', '重新解析']) {
      assert.ok(code.includes(label), `缺少文案 ${label}`)
    }
    assert.ok(code.includes('AUTO_HIDE_MS = 5000'))
    assert.ok(code.includes('MAX_RETRY = 3'))
  })
})
