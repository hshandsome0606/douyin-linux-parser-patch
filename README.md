# douyin-linux-parser-patch

面向 `com.douyin.otohime`（抖音 for Linux v8.7.1，Electron 39.2.7）的**纯 Electron 原生、零依赖链接解析与无水印下载补丁**。

- **零外部依赖、纯本地运行**：无需 Python、Go、Docker 或任何第三方 npm 包，仅使用 Electron 与 Node.js 内置模块，兼容 `amd64` / `arm64` / `loong64` 三架构。请求仅在本机直连抖音官方域名，无任何第三方中转服务。
- **分享浮窗一键解析（零 React DOM 侵入）**：悬停「分享」弹出的底部操作栏中，纯 CSS 将「复制链接」收窄显示为 **`复制`**，并在右侧并排挂载 **`解析`** 按钮（不改写 React `TextNode`、不向兄弟节点之间插元素、不劫持 `fetch`/`XHR`）。
- **1:1 原生风格「解析横幅」**：右上角固定浮层（`360×54px`），复用抖音原生 CSS 变量自动适配深浅主题，支持圆形进度环、`取消解析`、`打开目录`、`重新解析`（最多 3 次）及 5 秒自动隐藏（悬停暂停）。
- **三级低风险解析引擎（`L0 → L1 → L2`）**：
  - **L0 零请求直取**：优先被动读取页面内存中已加载的 `awemeInfo` / 播放流（自动跳过稳定返回 403 的纯 `web-prime` 节点），对账号几乎零风险。
  - **L1 免登录直解**：L0 未命中或直链受限时自动降级，展开短链后请求公开分享页提取 `_ROUTER_DATA`（图集走 `slidesinfo`），不带登录 Cookie。
  - **L2 带冷却会话兜底**：仅当 L0 与 L1 都拿不到时，复用客户端 `defaultSession` 打开静音隐藏窗口，挂载 CDP 拦截响应体；内置**单并发锁 + 8 秒冷却保护**。
- **安全可回滚**：首次安装自动备份原始 `dy.js` / `dy-tray.js` 至 `.dy-parser-backup/`，保留原始 CRLF 换行符，通过语法校验后才完成；卸载时字节级还原。

## 目录结构

```text
├── LICENSE
├── package.json
├── src/
│   ├── dy-parser-core.js       # 纯 Node.js L0/L1 解析核心（兼容 snake_case/camelCase，识别 web-prime）
│   ├── dy-parser-downloader.js # 媒体下载策略梯度（electron-net / node-https）、进度与桌面通知
│   ├── dy-parser-session.js    # L0→L1→L2 调度（含 L0-403 自动降级 L1）与 L2 冷却锁
│   ├── dy-share-btn.js         # 分享浮窗 React 安全版「复制 | 解析」内联按钮
│   ├── dy-parse-banner.js      # 右上角 1:1 复刻原生样式的「解析横幅」（进度/取消/打开目录/重试）
│   ├── dy-parser.js            # Electron 主进程薄协调层（窗口、IPC、快捷键、注入）
│   ├── dy-parser-preload.js    # 安全 contextBridge 预加载脚本
│   └── dy-parser-ui.html       # 自包含暗色解析下载界面（严格 CSP、防 XSS）
├── scripts/
│   ├── patch-lib.js            # 幂等补丁安装 / 卸载 / 状态检测核心库（root 安装统一 0:0 / 0644）
│   ├── install.sh              # 一键安装脚本（需要写 /opt 时自动弹 pkexec）
│   ├── uninstall.sh            # 一键卸载还原脚本
│   └── cli-parse.js            # 免安装补丁的终端 L1 解析测试工具
└── test/
    ├── parser-core.test.js          # 解析核心与 mock HTTP 端到端测试
    ├── parser-orchestration.test.js # L2 冷却锁、下载策略、L0-403→L1 降级与 suppressFailureEmit 测试
    └── patch-lib.test.js            # 沙盒/合成夹具安装、幂等、CRLF 保留、字节级卸载与注入脚本校验
```

## 1. 获取与运行测试

```bash
git clone https://github.com/hshandsome0606/douyin-linux-parser-patch.git
cd douyin-linux-parser-patch
npm test
```

## 2. 免安装补丁：命令行快速试用（L1）

```bash
# 仅解析并打印 JSON 元数据与直链
node scripts/cli-parse.js "https://v.douyin.com/xxxxx/"

# 解析并直接下载到 ~/Downloads（或指定目录）
node scripts/cli-parse.js "4.89 复制打开抖音... https://v.douyin.com/xxxxx/" --download ~/下载
```

> 注：如果某条作品在命令行提示 `L1_NEED_L2`，说明触发了风控或需要登录态，安装补丁后在客户端内会自动切换 L2 会话兜底。

## 3. 安装补丁到 Linux 抖音

> 安装脚本会向 `/opt/apps/com.douyin.otohime/files/resources/app/` 写入 8 个独立补丁文件，并备份/注入 `dy.js`、`dy-tray.js`；写 `/opt` 时会弹出一次系统原生 `pkexec` 密码框。

```bash
bash scripts/install.sh
```

查看当前补丁状态：

```bash
node scripts/patch-lib.js status
```

安装完成后，**完全退出并重新启动抖音客户端**。

## 4. 在 Linux 抖音内如何使用

1. **分享浮窗一键解析 + 原生风格横幅（推荐）**：悬停视频右侧「分享」弹出浮窗后，原 `复制链接` 按钮会自动收窄为 **`复制`**，右侧并排出现同风格圆角按钮 **`解析`**：
   - 点击 **`解析`** 后，**右上角弹出与原生下载卡 1:1 同位同样式的「解析横幅」**（`360×54px`，自动适配深/浅主题）：
     - 进行中：圆形 SVG 进度环、`解析中 5.4MB/42%`（图集为 `解析中 3/9`）与 **`取消解析`**；
     - 完成后：**`解析完成`** 与 **`打开目录`**（5 秒后自动隐藏，鼠标悬停暂停倒计时）；
     - 失败时：**`解析失败`** 与 **`重新解析`**（最多重试 3 次，悬停可看具体原因）；
   - 主窗口可见时不再弹重复的系统通知，仅在最小化/隐藏到托盘时补发 `notify-send`。
2. **快捷键唤起解析窗口**：在抖音主窗口内按 **`Ctrl + Shift + D`**，弹出独立解析窗口并读取当前正在播放的作品（适合查看封面/分辨率、单独下载原声或粘贴外部链接）。
3. **托盘菜单唤起**：右键系统托盘中的抖音图标：
   - **「链接解析下载（无水印）… (Ctrl+Shift+D)」**：打开窗口；若剪贴板里有抖音链接，会自动填入并开始解析。
   - **「解析下载当前播放视频」**：直接提取主窗口当前视频进行解析。
4. **支持输入**：整段抖音分享口令、`v.douyin.com` 短链、`/video/<id>`、`/note/<id>`、精选页 `?modal_id=<id>` 或纯数字作品 ID。
5. **下载目录**：与抖音客户端自带的「下载路径」设置完全共用，可在解析窗口底部或托盘菜单随时更改或打开。

## 5. 卸载还原 / 软件升级后重装

```bash
# 一键卸载并字节级还原原始 dy.js / dy-tray.js
bash scripts/uninstall.sh
```

以后 `com.douyin.otohime` 发布新版本（`.deb` 覆盖 `/opt/apps/com.douyin.otohime/`）后，重新执行一次 `bash scripts/install.sh` 即可恢复。

## 6. 排查日志

所有解析与下载过程日志均写入客户端既有日志文件：

```bash
tail -n 80 ~/.config/douyin/dy-download.log
```

## 给上游维护者（`kota-rina3/hokeshi`）的集成说明

本补丁严格遵循宿主 `com.douyin.otohime` 的现有设计风格与最小侵入原则：

- **宿主零删改**：仅在 `dy.js` 添加 3 处标记块（引入模块、`win.__dyParser = initParser(...)`、`destroyParserWindow()`），在 `dy-tray.js` 添加 1 处菜单项标记块；**未修改或删除宿主任何原有行**，也不引入 `dy-tray.js` → `dy-parser.js` 反向依赖。
- **代码规范与复用**：全部模块采用 CommonJS、StandardJS（2 空格无分号）、扁平 `dy-*.js` 命名，直接复用 `dy-bridge-main.js` 的 `readDownloadDir` / `writeDownloadDir` / `sessionCookieHeader` / `netDownloadToFile` / `logLine`。
- **架构兼容与可维护性**：零第三方 npm 依赖、零原生二进制插件，直接兼容 `amd64` / `arm64` / `loong64` 三架构打包。
- **可独立运行**：若上游考虑到合规或维护成本不便直接内置，本项目也可作为独立的社区补丁仓库长期维护。

## 合规与免责声明

本项目仅供个人学习交流、技术研究及合法合规的本地备份使用。请严格遵守抖音平台服务协议及所在地区的著作权法律法规，切勿用于商业用途、批量爬取、未经授权的二次分发或任何违规场景。因使用本项目产生的任何责任由使用者自行承担。

## License

[MIT](./LICENSE)
