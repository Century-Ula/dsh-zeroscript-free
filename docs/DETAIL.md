# dsh-zeroscript-free 詳述

> 把 [ZeroScript-Free](https://github.com/sebattfg/ZeroScript-Free) v1.9.2 的**纯静态**部分
> 做成 DSH 插件：60 门 Luau 审计、19 个起步模块、17 个教学 playbook，全部以原生
> `zs_*` 工具 + 一个网页面板的形式提供。
>
> **不需要** Roblox Studio、不需要浏览器扩展、不需要登录。Python 只用来跑审计器。

---

## 1. 它是什么 / 不是什么

**是**：一个**离线静态分析器 + 知识库**。给它 Luau 源码，它按 60 条规则报问题；给它模块名，
它返回成品源码；给它 playbook 名，它返回教学正文。

**不是**：它不连 Roblox Studio、不执行 Luau、不截图、不驱动 Studio 的 MCP。需要"真的动
Studio"的活走另一个插件 `dsh-roblox-blender`（见 §7）。

这一点决定了它的价值：**零 Studio 依赖、零网络、零端口**，断网也能跑，CI 里也能跑。

---

## 2. 能力清单

### 2.1 60 门 Luau 静态审计

规则定义在 vendored 的 `vendor/zeroscript-free/zeroscript_kit/luau_rules.py`（文本/结构规则）
与 `luau_semantic.py`（语义规则），由 `luau_audit.py` 合并成 `GATES` 字典：

```python
GATES = {**luau_rules.GATES, **luau_semantic.GATES}   # 60 条
```

- **入口**：`audit_code(code, filename, context)` 审单文件字符串；`audit_directory(root, max_files)` 审目录。
- **结论**：`PASS` / `REVIEW` / `FAIL`（有 high 即 FAIL）。
- **单条 finding**：`{gate, gate_name, path, line, code, message, priority}`，`priority ∈ high|medium|low`。
- **上限**：单文件 512 KB（`MAX_CODE_BYTES`），单次目录 120 文件（可配 `maxFiles`，夹紧到 1–500）。
- **跳过目录**：`.git`、`node_modules`、`__pycache__`、`venv`、`.venv`、`.mypy_cache`、`dist`、`build`。

目录审计被截断时结果里会带 `filesTruncated` / `fileLimit` / `eligibleFiles`，工具输出还会补一句
`note` 明说"只审了前 N 个"——不要把截断当"全项目干净"。

### 2.2 19 个起步 Luau 模块

`vendor/zeroscript-free/luau_modules/*.luau`，都是可直接改写复用的成品件：

```
AttackWindow       BoundedPool        CleanupScope      CriticalSpring
Finite             Formation          HealthBinding     MaterialBinding
ModalTransition    RequestEpoch       RevisionGate      RevisionTrade
RigMap             ScopedRay          StableSelection   StudioProbe
TokenBucket        ViewportFit        WeightedChoice
```

通过 `zs_modules` 或面板读取；面板上点击名字展开源码，可一键复制。

### 2.3 17 个教学 playbook

`vendor/zeroscript-free/skills/*.md`，每个是一篇可执行的教学文档（不是闲聊）：

```
animations-rigging-procedural   building-architecture      camera-movement-physics
combat-vfx-gamefeel             creatures-facial-state-machines
cutscenes-cinematics            economy-progression-loops  game-recreation-1to1
lighting-atmosphere-audio       luau-architecture-networking
maps-biomes-atmosphere          npc-ai-pathfinding         performance-optimization
pets-quests-lobbies             security-datastore-trading ui-craftsmanship
ui-reference-accessibility
```

通过 `zs_playbooks`（`list` / `get` / `presets`）或面板读取。

> **未启用**：上游的 `presets` 预设包（skill bundles）本包只透传，未做适配层封装；
> 面板不展示 presets。

### 2.4 网页面板 `/zeroscript-free`

由 `lib/panel.js` 注册的 host 路由，**完全自包含 HTML**（内联 CSS/JS、零 CDN、零外部字体、
零构建步骤）：

| 区域 | 内容 |
| --- | --- |
| 状态条 | Python 是否就绪、vendor 版本、审计门数、模块/playbook 数量 |
| 审计区 | 路径输入 + 开始审计 → findings 表格（门号 / 级别 / 文件:行 / 问题 / 建议） |
| 模块列表 | 19 个模块，点击展开源码 + 复制按钮 |
| playbook 列表 | 17 篇，点击展开，渲染成可读排版 |
| 错误条 | 任何后端失败都把 `{code, message, fix}` 原样显示 |

同时 `lib/client.js` 在 DSH 侧栏（`sidebar.panellist`）与主区（`main`）各占一个座位，
主区是一层薄壳：直接把 `/zeroscript-free` 用 iframe 嵌进来，并始终保留"在新窗口打开"的兜底链接。

**面板的安全边界**（后端输入一律视为不可信）：

- 资源名只走白名单：`/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`，且解析后必须落在 `vendor/zeroscript-free/` 内；
  带 `..` 或路径分隔符直接 `400 PATH_TRAVERSAL`。
- 审计路径拒绝含 `..` 的输入，且**面板自己从不读取该路径**——只把它交给 Python kit 校验存在性。
- 所有后端字符串进 DOM 前转义；前端渲染走 `textContent` / DOM API，不用 `innerHTML` 拼用户数据
  （playbook 正文是服务端"先转义再套用极少数 inline 标记"产出的，才允许 `innerHTML`）。
- 不使用 `alert` / `confirm` / `prompt`。

### 2.5 桥接通道（**已实现，未对真实 Studio 验证**）

上游 `bridge.py` 用 WebSocket 把 Studio MCP 的调用桥到 **17613**（`ZS_BRIDGE_PORT` 可覆盖）；
`app.py` 是配套的 Toolkit App（17614）。本包对两者的处理不同：

- **桥接：已接线。** `lib/bridge.js` + `lib/ws-client.js`（`node:net` 手写 RFC6455，零依赖）实现
  `probe / start / stop / call_tool`，暴露 `zs_bridge`、`zs_studio_call`，并把实时快照写进
  `zs_status.bridge`（`{port, url, reachable, owned, …}`）。
  - 语义是**先附着、后拉起**：先探测 17613，已有实例直接复用（`owned:false`），**绝不杀外来进程**；
    没跑才 `spawn python bridge.py`，`ctx.effect` 只回收自己拉起的那个 pid。
  - 单次调用超时 8s，`config.bridgeTimeoutMs` 可覆盖；端口可被 `config.bridgePort` 覆盖。
- **Toolkit App：未接线。** `app.py` 作为上游原样代码保留，不监听、不启动，`toolkitApp` 配置无效。

**为什么仍然标"未验证"**：桥接只在 `tests/bridge.test.mjs` 里对**假 WS 服务**跑过 17 例，
从未连过真实的 Roblox Studio MCP（默认 13469）。第一次真机使用请按
`zs_bridge{action:'status'}` → `zs_bridge{action:'start'}` → `zs_studio_call` 的顺序试。

---

## 3. 工具清单

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `zs_status` | 自检：找到哪个 Python 3、vendor 是哪个版本、加载了多少门审计 | 无 |
| `zs_audit_luau` | 跑 60 门审计 | `path`（文件或目录）**或** `code`（内联源码）；可选 `filename`、`context ∈ server/client/shared/unknown/auto` |
| `zs_modules` | 列 / 取起步模块 | `action: list\|get`、`name`（如 `BoundedPool`） |
| `zs_playbooks` | 列 / 取 / 列预设教学文档 | `action: list\|get\|presets`、`id`（如 `ui-craftsmanship`） |
| `zs_bridge` | 桥接控制与快照 | `action: status\|start\|stop` |
| `zs_studio_call` | 经桥接转发一次 Studio MCP `call_tool` | `tool`、`arguments` |

`zs_audit_luau` 的推荐调用姿势：先 `zs_status` 确认 `ok`，再按目录审计；目录过大时按子目录分批。

---

## 4. 依赖

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| DeepSeek Harness | 桌面版，支持插件 bundle | 宿主 |
| Node.js | **≥ 20**（`package.json` `engines`） | DSH 自带运行时亦可 |
| Python | **3.x**，推荐 **3.9+** | 只用于跑 `python/zs_kit.py`；`lib/python.js` 实际只强校验主版本为 `3`，并会逐个探测候选解释器 |
| Roblox Studio | **不需要** | 静态能力（审计/模块/playbook）不依赖 Studio；只有桥接通道需要 Studio 自带 MCP 在线 |

Python 可选解释器探测顺序由 `lib/python.js` 决定（`pythonPath` 配置优先，随后是常见候选）。
一个"能启动但立刻退出"的 Windows Store 假 `python.exe` 会被拒绝，并在 `zs_status` 的
`attempts` 里留下证据。

---

## 5. 端口

| 端口 | 用途 | 本包 |
| --- | --- | --- |
| **17613** | 上游 `bridge.py` 的 WebSocket 桥接（`ZS_BRIDGE_PORT` 可覆盖） | **已实现**：先探测附着，未运行才由 `zs_bridge` 拉起；只回收自管进程 |
| **17614** | 上游 `app.py` 的 Toolkit App（`ZS_APP_PORT` 可覆盖） | **不监听、不启动**；`toolkitApp` 配置项未接线 |

面板走的是 DSH 自己的 Web 端口（`/zeroscript-free`），与上面两个无关。

---

## 6. 降级行为

设计原则：**UI 与工具永远不因为 Python 缺失而炸**。

| 场景 | 表现 |
| --- | --- |
| 找不到 Python | `zs_status.ok = false`，`python.error.code = PYTHON_MISSING` 并带 `fix`；面板状态条显示"未就绪"，其余区域照常渲染 |
| kit 调用失败 / 超时 | 工具返回 `{ok:false, error:{code,message,fix}}`；面板错误条原样显示这三个字段 |
| `api.status()` 抛错 | 面板仍返回 **200**，状态条降级并注明原因（"降级：api.status() 调用失败：…"） |
| `api` 整体缺失 | 面板仍返回 200 并显示降级提示 |
| 宿主没有 `webServer.register` | `register()` 返回 `{ok:false, error.code:'NO_WEB_SERVER'}`，**不抛错**，插件其余部分照常装载 |
| 路由重复注册 | 捕获后返回 `ROUTE_REGISTER_FAILED`，不影响其它工具 |
| 侧栏 slot 不存在 | `lib/client.js` 静默跳过注册，**不抛错** |

---

## 7. 与 `dsh-roblox-blender` 的分工边界

两个插件**可以同时装**，职责不重叠：

| | `dsh-zeroscript-free`（本包） | `dsh-roblox-blender`（`roblox_*`） |
| --- | --- | --- |
| 连接 Studio | **不连** | 连（StudioMCP） |
| 执行 Luau | **不执行** | 执行 |
| 读场景 / 截图 / 模拟输入 | 不做 | 做 |
| 静态审计 Luau | **做**（60 门） | 不做 |
| 起步模块 / 教学文档 | **提供**（19 + 17） | 不提供 |
| 依赖 Python | 是 | 否 |
| 依赖端口 | 否 | 由 StudioMCP 自身决定 |

一句话：**写之前用 zeroscript-free 审，改的时候用 roblox-blender 动。** 需要"审完顺手改"时，
Agent 应该先 `zs_audit_luau` 拿到 findings，再用 `roblox_*` 把修复写进 Studio。

---

## 8. 配置项

在 profile 里给插件传 `config` 即可（未配置时全部有可用默认值）。

| 键 | 类型 | 默认 | 范围 | 状态 |
| --- | --- | --- | --- | --- |
| `pythonPath` | string | 自动探测 | — | ✅ 已实现。显式指定解释器 |
| `maxFiles` | number | `120` | 1–500 | ✅ 已实现。单次目录审计文件上限 |
| `probeTimeoutMs` | number | `15000` | 1000–120000 | ✅ 已实现。Python 探测超时 |
| `runTimeoutMs` | number | `60000` | 5000–600000 | ✅ 已实现。单次 kit 调用超时 |
| `bridgePort` | number | — | 17613 | **已生效**。桥接端口，覆盖 `ZS_BRIDGE_PORT` |
| `autostart` | boolean | — | — | ⛔ **预留未接线**。本包不启动任何 Python 进程 |
| `toolkitApp` | boolean | `false`（名义） | — | ⛔ **预留未接线**。Toolkit App 默认关闭且未在本包内启用 |

> `cordis.patch.yml` 故意不声明任何配置键：所有键都有可用默认值，装完不改也能跑。

改配置后需要重载插件（`zs_status` 里 `kit.path` / `python.command` 会反映新值）。

---

## 9. 目录结构

```
dsh-zeroscript-free/
├─ lib/
│  ├─ index.js       插件入口：4 个 zs_* 工具 + 可选半边探测
│  ├─ python.js      Python 解释器探测与进程调用（带超时/取消）
│  ├─ kit.js         跑 python/zs_kit.py，解析 stdout 上的单行 JSON
│  ├─ panel.js       host 路由 /zeroscript-free + 自包含 HTML 面板
│  └─ client.js      浏览器半边：侧栏图标 + 主区面板（iframe）
├─ python/zs_kit.py  DSH 适配层 CLI（gates / audit / modules / skills / presets / version / python）
├─ tools/sync-vendor.mjs   从上游 tag 重新同步 vendor 并校验 sha256
├─ vendor/
│  ├─ VERSION.json   tag / asset / sha256 / fileCount / 裁剪清单
│  └─ zeroscript-free/   上游 v1.9.2 原样代码（GPL-3.0）
├─ locale/           zh-CN.json / en.json
├─ docs/             DETAIL.md / INSTALL.md / preview.svg
├─ tests/            kit / tools / panel 三组 node --test
├─ icon.svg
├─ NOTICE           上游出处、sha256、裁剪清单、修改声明
└─ LICENSE          GPL-3.0 全文（与 vendor 一致）
```

---

## 10. 许可

本包整体以 **GPL-3.0-or-later** 分发，因为它是上游 GPL-3.0 代码的衍生分发。
`vendor/` 下一切保持上游原样；新增的 DSH 适配层（`lib/`、`python/zs_kit.py`、
`tools/sync-vendor.mjs`）同样以 GPL-3.0-or-later 授权。详见 [`NOTICE`](../NOTICE) 与
[`LICENSE`](../LICENSE)。
