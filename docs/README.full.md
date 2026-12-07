# dsh-zeroscript-free

> 把 [ZeroScript-Free](https://github.com/sebattfg/ZeroScript-Free) v1.9.2 的**纯静态**能力
> 做成 DeepSeek Harness 插件：60 门 Luau 审计、19 个起步模块、17 篇教学 playbook，
> 加一个自包含的网页面板。
>
> **零 Studio 依赖、零网络、零端口**。断网能用，CI 里也能用。

许可证：**GPL-3.0-or-later**（上游是 GPL-3.0）。详见 [`NOTICE`](NOTICE) 与 [`LICENSE`](LICENSE)。

---

## 它解决什么问题

写 Roblox Luau 时最常见的时间浪费不是"不会写"，而是"写完才发现踩了坑"：客户端信任了
服务端数据、`task.wait` 在 `while` 里裸跑、`Instance` 泄漏没清理、远程调用没做频率限制……
这些都有确定答案，只是没人一条条盯着。

本插件把这些答案变成 **60 条可机检的规则**，让 Agent 在改代码之前先审一遍；同时提供
19 个已经写好的 Luau 构件（令牌桶、请求序号、清理域、有界对象池……）和 17 篇教学
playbook，让"修"也有现成参照。

---

## 安装

```powershell
# 1) 取到本仓库源码，记下它的绝对路径
git clone https://github.com/dsh-zeroscript-free/dsh-zeroscript-free "$env:USERPROFILE\src\dsh-zeroscript-free"
$PLUGIN = "$env:USERPROFILE\src\dsh-zeroscript-free"   # 换成你的实际路径

# 2) 让 DSH 登记为 bundle（二选一）
#    方式 a：在 DSH 里让 Agent 执行
#      plugin_manager{ action: 'install_bundle', target: "link:$PLUGIN" }
#    方式 b：手工写 profile —— 在依赖里加 "dsh-zeroscript-free": "link:$PLUGIN"，
#            在 dsh.profile.bundles 里加同名项，再建目录链接：
cmd /c mklink /D "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-zeroscript-free" "$PLUGIN"

# 3) 生效：新增一个 bundle 通常当场可用；若提示需要重载，重启 DSH
```

完整步骤（含 patch 方式安装、卸载、回滚、vendor 重新同步）见
[`docs/INSTALL.md`](docs/INSTALL.md)。

**依赖**：DeepSeek Harness 桌面版、Node.js ≥ 20、Python 3.x（推荐 3.9+）。
Roblox Studio **不需要**。

---

## 工具清单

| 工具 | 干什么 |
| --- | --- |
| `zs_status` | 自检：Python 在哪、vendor 是哪个版本、加载了多少门审计 |
| `zs_audit_luau` | 跑 60 门审计。`path`（文件/目录）或内联 `code`；可选 `filename`、`context` |
| `zs_modules` | 列/取 19 个起步 Luau 模块 |
| `zs_playbooks` | 列/取 17 篇教学文档 |
| `zs_bridge` | Studio 桥接的 `status` / `start` / `stop`（端口 17613；先附着已有实例，不抢别人的进程） |
| `zs_studio_call` | 经桥接转发一次 Studio MCP `call_tool`（兜底通道，日常用 `dsh-roblox-blender` 的 `roblox_*`） |

在 Agent 里说人话即可：

- "用 zs_status 看看环境"
- "审一下 `C:\proj\src` 里的 Luau，把 high 的先给我"
- "把 BoundedPool 模块的源码给我，我要拿来改"
- "读一下 ui-craftsmanship 这篇 playbook"

---

## 面板

`GET /zeroscript-free`（端口用 DSH 自己的 Web 端口），左侧栏也会出现一个图标。

- 状态条：Python 是否就绪 / vendor 版本 / 审计门数
- 审计区：填路径 → 出 findings 表格（门号 / 级别 / 文件:行 / 问题 / 建议）
- 模块列表：19 个，点击展开源码 + 复制
- playbook 列表：17 篇，点击展开阅读
- 错误条：任何后端失败把 `{code, message, fix}` 原样显示

面板是**单个自包含 HTML**：内联 CSS/JS、不引 CDN、不引外部字体、不需要构建步骤，
所以它也能在宿主降级时正常渲染（Python 没装也能开，只是审计不可用）。

![面板示意](docs/preview.svg)

---

## 已知问题

写这份 README 时**如实记录**的状态（不粉饰）：

| # | 问题 | 现状 |
| --- | --- | --- |
| 1 | 面板路由 `GET /zeroscript-free` 在真实宿主里返回 **404** | 代码已按宿主 `exact` 路由注册并单测通过，但在运行中的 DSH 上仍未派发；6 个 `zs_*` 工具**不受影响**。排查中 |
| 2 | 真实 Roblox Studio 桥接（上游 `bridge.py`，端口 17613）**从未连通验证** | 桥接代码在本包内已实现并有 17 例单测（假 WS 服务），但没有对真实 Studio MCP 跑过端到端 |
| 3 | 上游 Toolkit App（`app.py`，17614）与浏览器扩展**未纳入** | 有意不搬运，见「明确不做」 |

工具本身是可用的：60 门审计、19 个模块、17 篇 playbook 全部走本地 Python，与环境无关。

---

## 明确不做

- **不连 Roblox Studio**，不执行 Luau，不截图。要动 Studio 请装 `dsh-roblox-blender`
  （提供 `roblox_*` 工具）。
- **桥接已接线但未验证**：`zs_bridge` / `zs_studio_call` 可以附着或拉起上游 `bridge.py`（端口 17613，先探测、只回收自己拉起的进程），但只在假 WS 服务上跑过单测，**没有对真实 Studio MCP 做过端到端验证**——见「已知问题」第 2 条。
- **不启动 Toolkit App**（上游 `app.py`，端口 17614）。默认关闭，且未在本包内启用。
- 配置键 `autostart` / `toolkitApp` 仍是**预留名，写了不生效**；`bridgePort` / `bridgeTimeoutMs` 已生效。

一句话分工：**写之前用本插件审，改的时候用 roblox-blender 动。**

---

## 文档

| 文件 | 内容 |
| --- | --- |
| [`docs/DETAIL.md`](docs/DETAIL.md) | 插件详述：能力、工具、依赖、端口、降级、配置项、分工边界 |
| [`docs/INSTALL.md`](docs/INSTALL.md) | 安装 / 验证 / 卸载 / 回滚 / 常见问题 |
| [`CHANGELOG.md`](CHANGELOG.md) | 本包版本变更 |
| [`NOTICE`](NOTICE) | 上游出处、sha256、裁剪清单、修改声明 |
| [`LICENSE`](LICENSE) | GPL-3.0 全文 |

---

## 目录结构

```
dsh-zeroscript-free/
├─ lib/             DSH 适配层：index.js / python.js / kit.js / panel.js / client.js
├─ python/          zs_kit.py —— 插件唯一调用的 CLI 适配层
├─ tools/           sync-vendor.mjs —— 按 VERSION.json 重新同步 vendor
├─ vendor/          上游 v1.9.2 原样代码（GPL-3.0，勿手改）
│  ├─ VERSION.json  tag / asset / sha256 / fileCount / 裁剪清单
│  └─ zeroscript-free/
├─ locale/          zh-CN.json / en.json
├─ docs/            DETAIL.md / INSTALL.md / preview.svg
├─ tests/           kit / tools / panel 三组 node --test
├─ icon.svg
├─ cordis.patch.yml bundle 装载用的 insert 条目
└─ package.json
```

---

## 开发

```powershell
node --test tests/                 # 全部测试
node --test tests/panel.test.mjs   # 只测面板
node tools/sync-vendor.mjs         # 校验/恢复 vendor（已匹配则跳过，--force 强制）
```

`vendor/` 是**只读区**：所有适配都在 `lib/`、`python/`、`tools/`。改了 `vendor/` 会被
`sync-vendor` 覆盖。

---

## 许可与来源

- 本包许可：**GPL-3.0-or-later**，全文见 [`LICENSE`](LICENSE)（与上游同一份文本）。
- 上游：[ZeroScript-Free](https://github.com/sebattfg/ZeroScript-Free) **v1.9.2**，
  asset `ZeroScript-Free-v1.9.2.zip`，
  `sha256 = c8a3da7bdb2123626d4ce7c018a750c234b058263a47dbf4ff5dfd7ed129208a`。
- `vendor/zeroscript-free/` 是上游 **原样** 代码（61 个文件，19 个 `luau_modules`、
  17 篇 `skills` playbook、审计规则与 intelligence data），未做语义修改；出处、裁剪与
  修改声明见 [`NOTICE`](NOTICE)。
- 裁剪掉的仅是不可移植/不该进包的部分：`zeroscript-extension/`（浏览器扩展）、
  `start.bat`、`start_app.bat`、`ZeroScript.vbs`、`MacOS_Start.command`、
  `assets/banner.png`。
- 本包新增的只有 DSH 适配层（`lib/`、`python/zs_kit.py`、`tools/sync-vendor.mjs`）、
  文档与测试，均以同一许可发布。

---

## 致谢

上游 [ZeroScript-Free](https://github.com/sebattfg/ZeroScript-Free)（GPL-3.0）提供了
审计规则、Luau 构件与教学文档的全部本体；本包只做 DSH 侧适配。上游作者与贡献者
不应为本适配层的任何问题负责。
