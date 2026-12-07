# dsh-ZeroScript-Free（1.0.0）

> 把 ZeroScript Free 的纯静态部分搬进 DSH：60 门 Luau 静态审计、19 个起步模块、17 本 playbook，全部以原生 `zs_*` 工具提供，且不依赖 Roblox Studio。

## 功能说明

插件包把上游 **ZeroScript-Free v1.9.2** 的静态资产原样 vendor 到 `vendor/zeroscript-free/`（61 个文件，一行未改，sha256 `c8a3da7bdb2123626d4ce7c018a750c234b058263a47dbf4ff5dfd7ed129208a`），再在这层之上注册 **6 个 `zs_*` 工具**：`zs_status` 报告 Python 解释器、vendored 版本与已加载审计门数；`zs_audit_luau` 对 `.luau` 文件或内联代码跑 60 门静态审计，每条结果带门禁 id、优先级、文件、行号与具体修法；`zs_modules` 列出并读取 19 个起步模块（对象池、连接清理、限流、弹簧、rig 映射等）；`zs_playbooks` 浏览 17 本 playbook（UI 手感、战斗反馈、性能优化、反 AI 味规则等）并按 id 取全文；`zs_bridge` 与 `zs_studio_call` 用于可选地转接本机 Studio MCP。裁剪后不含启动器、浏览器扩展与位图，清单写在 `NOTICE`。

## 安装方式

要求 **Node.js ≥ 20** 与 **Python 3**（`zs_audit_luau` 的审计器由 Python 执行，`zs_status` 会报告找到的解释器以及被拒绝的候选）。装法二选一：

1. DSH 插件管理「安装本地路径」指向本目录，重载插件；
2. profile 的 `package.json` 加 `"dsh-zeroscript-free": "link:C:/SSP/E/dsh-zeroscript-free"` 并登记进 `dsh.profile.bundles`。

**注意**：用 bundle 装载时不要再手写 profile patch 条目，否则 `zs_*` 工具会注册两遍。

打包产物 `dsh-zeroscript-free-1.0.0.zip` 随本仓库 Release 附件发布（下载：https://github.com/Century-Ula/dsh-zeroscript-free/releases/tag/v1.0.0），本地位置 `C:/SSP/E/releases/dsh-zeroscript-free-1.0.0.zip`。

## 使用方法

装好后先跑测试套件确认适配层完好（约 13 秒）：

```bash
cd dsh-zeroscript-free
node --test tests/
```

本机实测输出含：

```text
ℹ fail 0
ℹ duration_ms 13109.8824
```

真实用法（在 DSH 会话里）：

1. 先调 `zs_status{}` 确认 `python` 与审计门数；
2. `zs_audit_luau{"path": "src/ShopService.server.luau", "context": "server"}`，或传 `code` 与 `filename` 审计内联片段；
3. 需要复用机器时先 `zs_modules{"action":"list"}`，再 `zs_modules{"action":"get","name":"BoundedPool"}`；
4. 写 Roblox 代码前用 `zs_playbooks{"action":"get","id":"ui-craftsmanship"}` 取对应 playbook 全文。

## 配置项说明

本插件**刻意不声明任何配置键**：`cordis.patch.yml` 里只写 `config: {}`。Python 解释器、vendor 根目录、审计上限都在 `lib/index.js` 里有可用默认值，并在运行时从 `vendor/VERSION.json` 发现，因此 bundle 安装后无需改动任何 YAML 即为正确状态。需要覆盖时只能改 `lib/index.js` 的默认值（不建议），或用环境变量指定 Python，实际选择由 `zs_status` 报告。裁剪与许可信息见 `NOTICE` 与 `LICENSE`。

## 版本与更新记录

- **1.0.0（2026-11-28）**：首版。把 ZeroScript-Free v1.9.2 的纯静态部分（Luau 审计 + 模块库 + 教学文档）适配成 DSH 插件；vendor 61 个文件原样保留且未改一行；新增 DSH 适配层与 6 个 `zs_*` 工具；裁剪 `zeroscript-extension/`、`MacOS_Start.command`、`start.bat`、`start_app.bat`、`ZeroScript.vbs`、`assets/banner.png`。
- 上游自身变更见 `vendor/zeroscript-free/CHANGELOG.md`；完整记录见 `CHANGELOG.md`；旧版说明全文保留在 `docs/README.full.md`。
