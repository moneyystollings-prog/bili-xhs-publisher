# bili-xhs-publisher

> 单源写作、本地预检、Playwright 自动预填与发布 —— 面向 **B 站专栏图文** 与 **小红书图文笔记** 的极速跨平台发布 CLI 与本地 Web UI。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)

---

## 为什么选择 bili-xhs-publisher？（Before / After）

| 维度 | 传统手工 GUI 操作 | `bili-xhs-publisher` 自动化工作流 |
| :--- | :--- | :--- |
| **内容来源** | 在 B 站、小红书创作后台来回复制粘贴、手动改排版 | 单一 Markdown（YAML Frontmatter）或 JSON / Web UI 统一维护 |
| **标题与图片校验** | 填到网页里才发现小红书标题超 20 字、缺图或超大小 | 发前离线 `pre-flight` 预检，按视觉字符（grapheme）精确拦截 |
| **DOM 填充耗时** | 双平台切换标签页、逐项上传图片与话题，耗时数分钟 | Playwright 直连系统 Chrome DOM，**5–10 秒**完成双平台预填与校验 |
| **误发风险** | 手滑点到发布按钮直接发出未核对内容 | **默认 `prefill` 安全预填模式**，必须显式传入 `--publish` 才会点击发布 |
| **运行依赖** | 重型桌面客户端或下载数百 MB 独立浏览器 | 仅依赖 `playwright-core` 与 `yaml`，复用本机 Chrome / Edge |

---

## 3 分钟快速上手（Quickstart）

### 前置条件

- **Node.js `>= 20.0.0`**
- 本机已安装 **Google Chrome**（Windows 也支持 Chromium / Microsoft Edge 回退，或通过 `--chrome-path` 指定路径）

### 1. 安装依赖

```bash
git clone https://github.com/moneyystollings-prog/bili-xhs-publisher.git
cd bili-xhs-publisher
npm install
```

### 2. 登录创作后台并检查状态

首次使用会拉起隔离持久化浏览器目录（`.profiles/chrome`），打开 B 站与小红书创作页供你扫码登录：

```bash
npm run login
# 在弹出的 Chrome 窗口中完成 B 站 / 小红书登录

# 验证双平台登录状态（全部已登录返回退出码 0，未登录返回 2）
npm run check
```

### 3. 离线预检示例文稿

在打开浏览器之前先做格式、视觉字数、配图路径与体积校验：

```bash
node bin/cli.mjs validate examples/sample-post.md
# 或输出机器可读 JSON：
node bin/cli.mjs validate examples/sample-post.md --json
```

### 4. 安全预填（默认模式，不点击发布）

```bash
node bin/cli.mjs publish examples/sample-post.md
```

程序会自动填充标题、正文、话题标签与配图，并在 DOM 中二次校验结果；**不会点击“发布”按钮**，标签页保持打开方便你人工复核。

### 5. 正式发布（显式传入 `--publish`）

```bash
# 仅在确认无误后使用 --publish 触发平台发布按钮
node bin/cli.mjs publish examples/sample-post.md --publish

# 如需发布成功后保留新打开的标签页，追加 --keep-open
node bin/cli.mjs publish examples/sample-post.md --publish --keep-open
```

### 6. 启动本地 Web UI（可选）

```bash
npm run ui
# 默认监听 http://127.0.0.1:3456 ，支持拖拽上传图片、实时校验与预填/发布控制
```

---

## CLI 命令、参数与退出码

执行 `npm link` 后可直接使用全局命令 `bili-xhs`，或通过 `node bin/cli.mjs <command>` 调用：

### 子命令

| 命令 | 说明 |
| :--- | :--- |
| `login` | 启动或复用持久化 Chrome，打开 B 站与小红书创作登录页 |
| `check` | 探测 B 站与小红书当前登录状态 |
| `validate <file>` | 解析并离线预检 Markdown / JSON 文稿（不启动浏览器） |
| `publish <file>` | 预填（默认）或正式发布（`--publish`）文稿到目标平台 |
| `ui` | 启动仅绑定 `127.0.0.1` 的本地 Web UI |

### 选项参数

| 选项 | 说明 |
| :--- | :--- |
| `-p, --platforms <list>` | 指定平台，逗号分隔（如 `bilibili,xiaohongshu`） |
| `--publish` | 实际点击平台“发布”按钮（默认仅执行安全预填 `prefill`） |
| `--auto-trim` | 标题超过平台视觉字数上限时自动截断并发出 warning |
| `--cdp <url>` | 连接到已开启远程调试的外部 Chrome CDP 端点 |
| `--keep-open` | `--publish` 成功后保留新打开的标签页（默认成功发布后自动关闭） |
| `--chrome-path <path>` | 显式指定 Chrome / Edge 可执行文件路径（用于 `login` / 自动启动） |
| `--timeout <ms>` | 单阶段操作超时时间（毫秒） |
| `--port <number>` | Web UI 监听端口（绑定 `127.0.0.1`，默认 `3456`） |
| `--json` | 输出机器可读 JSON 结果 |
| `-h, --help` | 显示帮助信息 |

### 退出码（Exit Codes）

| 退出码 | 含义 |
| :--- | :--- |
| `0` | 成功（`validate` 通过、`check` 全平台已登录、`publish` 全平台为 `PREFILLED` 或 `PUBLISHED`） |
| `1` | 参数错误、预检失败或执行异常（`FAILED`，失败时自动截图保存至 `debug/`） |
| `2` | 需要人工介入（`AUTH_REQUIRED` 未登录/登录过期，或 `CAPTCHA_REQUIRED` 触发验证码；对应标签页保持打开） |

---

## Markdown Frontmatter 规范与平台校验护栏

参考示例文件 [`examples/sample-post.md`](./examples/sample-post.md)。解析器同时支持 `.md`（YAML Frontmatter）与 `.json`（`body` 或 `content` 字段）。

### Frontmatter 字段说明

| 字段名 | 兼容别名 | 类型 | 默认值 / 说明 |
| :--- | :--- | :--- | :--- |
| `title` | — | `string` | 通用标题（当未设置平台专属标题时回退使用） |
| `bili_title` | `biliTitle` | `string` | B 站专栏专属标题，优先于 `title` |
| `xhs_title` | `xhsTitle` | `string` | 小红书笔记专属标题，优先于 `title` |
| `tags` | — | `string[] \| string` | 通用标签（自动去除前导 `#` 并保序去重） |
| `bili_tags` | `biliTags` | `string[] \| string` | B 站专属标签，覆盖 `tags` |
| `xhs_tags` | `xhsTags` | `string[] \| string` | 小红书专属标签，覆盖 `tags` |
| `images` | — | `string[] \| string` | 配图路径（支持相对文稿目录的路径或绝对路径） |
| `bili_image_position` | `biliImagePosition` | `'top' \| 'bottom'` | B 站正文配图插入位置，默认 `'bottom'` |
| `platforms` | — | `string[] \| string` | 目标发布平台，默认 `['bilibili', 'xiaohongshu']` |

> **正文处理说明**：Markdown 正文会通过 `normalizeBodyToPlainText` 清理标题 `#`、粗体、行内代码与链接语法，保留段落结构并输入至平台富文本编辑器；若在本地校验，正文不能为空。

### 平台校验护栏（Pre-flight Guardrails）

标题长度基于 `Intl.Segmenter` 的 **视觉字符（grapheme cluster）** 计算，Emoji 与代理对均计为 `1` 个字符，避免截断损坏字符：

| 平台 | 标题长度上限 | 配图数量限制 | 支持格式 | 单图体积上限 |
| :--- | :--- | :--- | :--- | :--- |
| **B 站专栏 (`bilibili`)** | `<= 30` 视觉字符 | `0` 张及以上（可选） | `.jpg`, `.jpeg`, `.png`, `.webp` | `<= 20 MB` |
| **小红书图文 (`xiaohongshu`)** | `<= 20` 视觉字符 | `1–18` 张（必填） | `.jpg`, `.jpeg`, `.png`, `.webp` | `<= 32 MB` |

当不传 `--auto-trim` 且标题超限时，`validate` 与 `publish` 会直接以退出码 `1` 拦截；传入 `--auto-trim` 后将按视觉字符安全截断并附带警告继续。

---

## 外部 Chrome `--cdp` 调试连接模式

默认模式下，工具会在 `.profiles/chrome` 中维护独立持久化浏览器（默认尝试端口 `9333` 并将会话信息写入 `.profiles/chrome-session.json`）。

如果你希望先手动启动调试浏览器、手动检查环境或与现有浏览器窗口配合，可以使用内置 PowerShell 脚本（Windows）：

```powershell
# 默认在 9222 端口启动调试浏览器，使用独立目录 .profiles\chrome-debug
.\scripts\launch-chrome-debug.ps1

# 或自定义端口与浏览器路径
.\scripts\launch-chrome-debug.ps1 -Port 9222 -ChromePath "C:\Program Files\Google\Chrome\Application\chrome.exe"
```

随后在 CLI 命令中通过 `--cdp` 挂载（或在 Web UI 填写 CDP URL）：

```bash
node bin/cli.mjs check --cdp http://127.0.0.1:9222
node bin/cli.mjs publish examples/sample-post.md --cdp http://127.0.0.1:9222
```

> 在 `--cdp` 模式下，工具仅连接而不自行派生或关闭你的 Chrome 进程；断连后浏览器窗口与登录态继续保留。

---

## 安全与合规声明（Security & Compliance）

1. **绝不窃取或解密本地 Cookie**：不读取系统默认浏览器的 SQLite Cookie 数据库，不提取或解密任何用户凭证，完全依赖隔离持久化 `--user-data-dir` 或用户显式开启的 `--cdp` 会话。
2. **绝不绕过登录或验证码**：不提供任何打码、滑块破解或反检测绕过逻辑；一旦检测到登录跳转、弹窗或人机验证（如极验 / 安全验证），立即终止自动操作、保留页面供人工处理并返回状态 `AUTH_REQUIRED` / `CAPTCHA_REQUIRED`（退出码 `2`）。
3. **默认预填、安全防误触**：`publish <file>` 与 Web UI 默认模式均为 `prefill`，仅做内容填充与 DOM 校验；只有显式指定 `--publish` 或在 Web UI 中主动切换发布模式才会点击发布。
4. **本地 Web UI 安全加固**：
   - 严格绑定 `127.0.0.1`，拒绝非本机 `Host` / `Origin` 请求（防 DNS Rebinding 与跨站请求）。
   - 每次启动生成 32 字节随机 hex CSRF Token（`X-Session-Token`）并通过 `timingSafeEqual` 校验。
   - 设置 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与严格 CSP。
   - 上传限制 `35 MB` 与严格图片扩展名 / MIME 白名单，临时文件在 `finally` 中自动清理。
5. **最小依赖**：运行时仅包含 `playwright-core` 与 `yaml`，无遥测、无隐藏后台服务；`.profiles/`、`debug/`、`tmp/` 均已在 `.gitignore` 中排除。

---

## 架构概览与离线 E2E 测试

### 模块架构

```mermaid
flowchart TD
    CLI["bin/cli.mjs\n(login / check / validate / publish / ui)"] --> Parser["src/core/post-parser.mjs\nYAML Frontmatter / JSON 解析与正文清洗"]
    UI["src/ui/server.mjs + index.html\n127.0.0.1 本地 Web UI (CSRF + Host 校验)"] --> Parser
    Parser --> Validator["src/core/validator.mjs\n双平台护栏预检 (grapheme / 配图 / 体积)"]
    Validator --> Runner["src/core/runner.mjs\n多平台编排、异常隔离与标签页管理"]
    Runner --> Browser["src/core/browser.mjs\n持久化 Chrome 管理与 --cdp 挂载"]
    Runner --> Bili["src/adapters/bilibili.mjs\nB 站专栏适配器"]
    Runner --> Xhs["src/adapters/xiaohongshu.mjs\n小红书图文适配器"]
    Bili --> Common["src/adapters/common.mjs\n鉴权/验证码检测、DOM 输入校验与失败截图"]
    Xhs --> Common
```

### 运行离线 Mock E2E 测试套件

项目内置了完整的离线测试集（基于 `test/fixtures/mock-sites.mjs` 提供的本地 HTTP 模拟创作中心，无需联网或真实账号即可回归验证全链路行为）：

```bash
npm test
```

测试覆盖范围（5 个测试文件，共 48 项用例）：
- `test/parser-validator.test.mjs`：BOM/CRLF 处理、Markdown 清洗、JSON 解析、grapheme 视觉字数与 `--auto-trim`、图片校验护栏。
- `test/browser.test.mjs`：系统 Chrome 查找、CDP 存活探测、会话复用与 `profileDir` 校验、早退快速失败。
- `test/adapters-mock.e2e.test.mjs`：B 站与小红书双平台 `prefill` / `publish` 端到端链路、主文档/iframe 回退、`AUTH_REQUIRED` / `CAPTCHA_REQUIRED` 拦截、部分失败隔离与截图留证。
- `test/cli-ui.test.mjs`：CLI 子命令参数/退出码契约、Web UI CSRF/Host/Origin 防护、上传校验与临时文件清理。
- `test/security.test.mjs`：`.gitignore` 敏感目录约束、示例文稿脱敏校验与最小依赖检查。

---

## License

[MIT](./LICENSE)
