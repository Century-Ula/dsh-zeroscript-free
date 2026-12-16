# 变更日志

本文件记录 **本 DSH 插件包**（`dsh-zeroscript-free`）的变更。
上游 ZeroScript-Free 自身的变更请见 `vendor/zeroscript-free/CHANGELOG.md`。

格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.0.3] — 2026-12-16

- 发布维护：升级版本并补充发布日志与可分发发布包；静态审计功能与上游 vendor 逻辑不变。
- English: Release maintenance: version bump, release notes and a complete distributable archive; static-audit behavior and vendored upstream logic unchanged.

## [1.0.0] — 2026-11-28

首版。把 **ZeroScript-Free v1.9.2** 的纯静态部分（Luau 审计 + 模块库 + 教学文档）
适配成 DSH 插件。

### 基于上游

- 上游 tag：`v1.9.2`，asset `ZeroScript-Free-v1.9.2.zip`
- sha256：`c8a3da7bdb2123626d4ce7c018a750c234b058263a47dbf4ff5dfd7ed129208a`
- 原样 vendor 61 个文件到 `vendor/zeroscript-free/`，未修改任何一行
- 裁剪清单（仅启动器/浏览器扩展/位图，见 `NOTICE`）：`zeroscript-extension/`、
  `MacOS_Start.command`、`start.bat`、`start_app.bat`、`ZeroScript.vbs`、`assets/banner.png`

### 新增（DSH 适配层）

- **工具**：`zs_status`、`zs_audit_luau`、`zs_modules`、`zs_playbooks`。
  - `zs_audit_luau` 支持 `path`（文件或目录）或内联 `code`，可选 `filename` 与
    `context ∈ server|client|shared|unknown|auto`；目录审计受 `maxFiles` 约束并在
    截断时明确标注。
  - `zs_modules` / `zs_playbooks` 提供 `list` / `get`，读的是 vendor 里的原始文件。
- **Python 桥**：`python/zs_kit.py` 作为唯一 CLI 入口（`gates` / `audit` / `modules` /
  `skills` / `presets` / `version` / `python`），在 stdout 上输出单行 JSON；
  `lib/kit.js` 启动、限时、解析，`lib/python.js` 负责解释器探测（拒绝 Windows Store
  的假 `python.exe`，并在 `zs_status.python.attempts` 留下证据）。
- **网页面板**：`GET /zeroscript-free`，完全自包含 HTML（内联 CSS/JS、零 CDN、零构建步骤）。
  含状态条、审计区（路径输入 → findings 表格：门号 / 级别 / 文件:行 / 问题 / 建议）、
  19 个模块可展开源码 + 复制、17 篇 playbook 可展开阅读、错误条原样显示
  `{code, message, fix}`。
  - 后端输入一律视为不可信：资源名走白名单 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`
    且解析后必须落在 vendor 目录内；带 `..` 的审计路径直接 `400 PATH_TRAVERSAL`。
  - 所有后端调用 try/catch；`api.status()` 抛错或缺 `api` 时页面仍返回 200 并显示降级原因。
- **客户端半边**：`lib/client.js` 在侧栏（`sidebar.panellist`）与主区（`main`）各占一个座位，
  主区用 iframe 嵌 `/zeroscript-free` 并保留"在新窗口打开"兜底；任何 slot 缺失都静默跳过，
  不抛错。
- **安装形态**：标准 DSH bundle（`dsh.bundle.patch` → `cordis.patch.yml`），
  `cordis.patch.yml` 故意不声明配置键，装完不改即可用。
- **多语言**：`locale/zh-CN.json`、`locale/en.json`（结构一致）。
- **素材**：`icon.svg`、`docs/preview.svg`（面板示意图）。
- **文档**：`docs/DETAIL.md`、`docs/INSTALL.md`、`README.md`、`README.en.md`、`NOTICE`、
  `LICENSE`（GPL-3.0 全文，与 vendor 逐字节一致）。
- **vendor 同步**：`tools/sync-vendor.mjs`，以 `vendor/VERSION.json` 为唯一事实来源，
  校验 sha256 后解压，支持 `--force` / `--zip` / `--url` / `--cache` / `--tag` / `--sha256` / `--quiet`。
- **测试**：`tests/kit.test.mjs`、`tests/tools.test.mjs`、`tests/panel.test.mjs`
  （`node --test tests/`）。

### 明确不做（预留未接线）

- **Studio 桥接**：上游 `bridge.py` 的 WebSocket 通道（默认端口 **17613**）本包不启动、
  不监听。`zs_status.bridge` 恒为 `null`，并在源码注释里标明"留给后续桥接卡"，
  以免把 `null` 误读为"桥接存在但空闲"。
- **Toolkit App**：上游 `app.py`（默认端口 **17614**）默认关闭，且未在本包内启用。
- **配置键 `bridgePort` / `autostart` / `toolkitApp`**：仅作为预留名记录在文档里，
  当前代码不读取、不生效。
- **skill presets**：`zs_playbooks` 的 `presets` 动作只透传上游数据，未做适配层封装，
  面板不展示。

### 已知限制

- 目录审计默认只看前 120 个文件（`maxFiles`，可调到 500）；结果会带
  `filesTruncated` / `fileLimit` / `eligibleFiles` 与 `note`。
- 单文件审计上限 512 KB（上游 `MAX_CODE_BYTES`）。
- 需要一个可用的 Python 3；找不到时插件仍能装载，只是审计不可用（`PYTHON_MISSING`）。
- 面板的审计输入框只接收**已存在于本机**的路径（存在性由 Python 侧校验），
  不支持上传源码；要审未落盘的代码请用 `zs_audit_luau` 的 `code` 参数。

> `[1.0.0]` 是**本插件包**的版本，与上游版本（v1.9.2）互不代表。上游版本见
> `vendor/VERSION.json` 的 `tag` 字段。
