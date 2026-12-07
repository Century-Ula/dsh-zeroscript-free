# 安装与卸载

本页面向已经在用 DeepSeek Harness（桌面版）的人。全部命令在 **PowerShell** 里跑。
下文用 `$PLUGIN` 代表你**本机上插件目录的绝对路径**（先 `git clone` 本仓库，再把
`$PLUGIN` 设成那个目录），例如：

```powershell
$PLUGIN = "$env:USERPROFILE\src\dsh-zeroscript-free"
```

---

## 0. 先决条件

| 项 | 要求 | 怎么确认 |
| --- | --- | --- |
| DeepSeek Harness | 桌面版（支持插件 bundle / patch） | 设置 → 插件 能看到"插件管理" |
| Node.js | **≥ 20** | `node -v` |
| Python | **3.x**（推荐 3.9+） | `python -V` 或 `py -3 -V` |

> 找不到 Python 也能装：插件会正常装载，`zs_status` 会报 `PYTHON_MISSING` 并给出 fix，
> 面板照常显示（只是审计功能不可用）。

---

## 1. 安装到 desktop profile

本包是**标准 DSH bundle**（`package.json` 里有 `dsh.bundle.patch` → `./cordis.patch.yml`），
所以有两条等价的路。任选一条，**不要两条都做**（会注册两遍工具）。

### 1.1 方式 A：作为 bundle（推荐）

编辑 desktop profile 的 `package.json`（本机实测路径：
`%USERPROFILE%\.dsh\profiles\desktop\package.json`，若你的 DSH 把数据目录挪过，以实际为准）：

```json
{
  "dependencies": {
    "dsh-zeroscript-free": "link:<插件绝对路径>"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-zeroscript-free"]
    }
  }
}
```

然后在**同一个 profile 目录**下建链接，让 Node 能解析到包（本机其它 `link:` 依赖都是
目录符号链接，照这个来）：

```powershell
$profile = "$env:USERPROFILE\.dsh\profiles\desktop"
cmd /c mklink /D "$profile\node_modules\dsh-zeroscript-free" "$PLUGIN"
```

`mklink /D` 需要开发者模式或管理员；开不了就用 junction 代替：
`cmd /c mklink /J "$profile\node_modules\dsh-zeroscript-free" "$PLUGIN"`。

### 1.2 方式 B：作为 patch 条目

如果 profile 走的是 `cordis.patch.yml` 装载方式，把包里的 `cordis.patch.yml` 内容
（一条 `insert`）合并进 profile 自己的 `cordis.patch.yml`：

```yaml
- insert:
    - id: dsh-zeroscript-free
      name: dsh-zeroscript-free
```

同时保证 profile 目录下同样有 §1.1 里那条链接。

### 1.3 重载

保存后**重启 DSH**（desktop profile 的 `dsh.profile.patchReload` 若是 `live`，patch 改动会热重载，
但 `dependencies` 变更仍以重启最稳）。装好后应能看到：

- 工具列表里多出 `zs_status` / `zs_audit_luau` / `zs_modules` / `zs_playbooks` / `zs_bridge` / `zs_studio_call`；
- 设置 → 插件 里出现 **ZeroScript-Free**，图标是包里的 `icon.svg`；
- 左侧栏出现一个 ZeroScript 图标，点开是网页面板。

面板地址（端口以 DSH 窗口标题/设置里的 Web 地址为准，每次启动可能不同）：

```
http://127.0.0.1:<DSH端口>/zeroscript-free
```

---

## 2. 验证

### 2.1 工具自检（最直接）

在 Agent 里说"跑一下 zs_status"，或直接调工具。健康时关键字段长这样：

```json
{
  "ok": true,
  "python": { "ok": true, "command": "C:\\Python312\\python.exe", "version": "3.12.x" },
  "vendor": { "tag": "v1.9.2", "fileCount": 61, "sha256": "c8a3da7b…9208a" },
  "gates": 60,
  "modules": 19,
  "skills": 17,
  "kit": { "ok": true },
  "bridge": null
}
```

判读要点：

- `ok: false` → 看 `error.code` / `error.fix`，最常见是 `PYTHON_MISSING`；
- `gates` **必须是 60**，`modules` 19、`skills` 17。数字对不上说明 `vendor/` 被改动过 → 见 §4.3；
- `bridge` 是实时快照（`{port:17613, url, reachable, owned}`）；`reachable:false` 只表示当前没连上 Studio，属正常。

### 2.2 面板 HTTP 自检

```powershell
# 面板 HTML：应含 "ZeroScript"，200
curl -s -o NUL -w "%{http_code}`n" http://127.0.0.1:<DSH端口>/zeroscript-free

# 状态 JSON：应含 "gates":60
curl -s http://127.0.0.1:<DSH端口>/zeroscript-free/api/status
```

### 2.3 跑一次真审计

让 Agent 对一个小目录跑 `zs_audit_luau`，或：

```powershell
curl -s -X POST http://127.0.0.1:<DSH端口>/zeroscript-free/api/audit `
  -H "content-type: application/json" `
  -d '{"path":"C:/proj/luau"}'
```

期望：返回 `summary.status ∈ PASS|REVIEW|FAIL` 与 `findings[]`。若返回
`PATH_TRAVERSAL`（400），说明路径里带了 `..`，换成绝对路径即可。

---

## 3. 配置

装完**不改也能跑**。要改就在 profile 里给插件传 `config`（键名与默认值见
`docs/DETAIL.md` §8）：

```yaml
- insert:
    - id: dsh-zeroscript-free
      name: dsh-zeroscript-free
      config:
        pythonPath: C:\\Python312\\python.exe
        maxFiles: 200
```

> `bridgePort` / `autostart` / `toolkitApp` 目前是**预留键**，写了也不生效
> （桥接与 Toolkit App 未在本包内接线）。

---

## 4. 卸载与回滚

### 4.1 卸载（bundle 方式）

1. 从 profile `package.json` 的 `dsh.profile.bundles` 里删掉 `"dsh-zeroscript-free"`；
2. 从 `dependencies` 里删掉 `"dsh-zeroscript-free"` 那一行；
3. 删链接：`cmd /c rmdir "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-zeroscript-free"`
   （`rmdir` 删的是链接本身，**不要**用 `Remove-Item -Recurse`，那会顺着链接删到真实插件目录）；
4. 重启 DSH。

### 4.2 卸载（patch 方式）

从 profile 的 `cordis.patch.yml` 里删掉那条 `insert` 条目，再按 §4.1 第 3、4 步删链接并重启。

### 4.3 回滚 / 重新同步 vendor

插件目录本身可以直接删掉/换版本，profile 里不留残余数据。若怀疑 `vendor/` 被改动
（`zs_status` 的 `gates` 不是 60、或 `vendor.sha256` 与 `vendor/VERSION.json` 不符）：

```powershell
cd $PLUGIN
node tools/sync-vendor.mjs            # 已匹配则直接跳过；否则下载 release zip、校验 sha256、重新解压
node tools/sync-vendor.mjs --force    # 即使当前树已匹配也强制重解压
node tools/sync-vendor.mjs --zip .\ZeroScript-Free-v1.9.2.zip   # 离线：用本地 zip 代替下载
```

脚本可用参数（`node tools/sync-vendor.mjs --help` 同款）：`--force`、`--url <url>`、
`--zip <path>`、`--cache <dir>`、`--tag <tag>`、`--sha256 <hex>`、`--quiet`。

同步脚本以 `vendor/VERSION.json` 为**唯一事实来源**：tag `v1.9.2`、asset
`ZeroScript-Free-v1.9.2.zip`、`sha256=c8a3da7bdb2123626d4ce7c018a750c234b058263a47dbf4ff5dfd7ed129208a`、
`fileCount: 61`。裁剪清单（`zeroscript-extension/`、`start*.bat`、`ZeroScript.vbs`、
`MacOS_Start.command`、`assets/banner.png`）不会被重新拉回来。

> 重新同步会覆盖 `vendor/` 下所有文件。**不要**在那里放自己的改动——适配层在 `lib/`、
> `python/`、`tools/`，与 `vendor/` 严格分离。

### 4.4 升级到新版本

替换整个插件目录（或换 junction 指向），重启 DSH。若新版本改了 vendor tag，
`zs_status` 的 `vendor.tag` 会变；工具名与面板路由保持向后兼容。

---

## 5. 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 没有 `zs_*` 工具 | bundle 没生效 / 两条安装路都做了 | 检查 `dsh.profile.bundles` 与 `cordis.patch.yml`，只留一条；重启 DSH |
| 工具都在，`ok:false` + `PYTHON_MISSING` | 机器上没 Python 3 | 装 Python 3.9+，或配置 `pythonPath` |
| `python` 能找到但立刻失败 | Windows Store 的假 `python.exe` | 配置 `pythonPath` 指向真实解释器；`zs_status.python.attempts` 里有证据 |
| 面板 404 | 路由没注册（宿主无 `webServer`，或版本太老） | 看 DSH 日志里 `NO_WEB_SERVER` / `ROUTE_REGISTER_FAILED` |
| 面板能开但全是"降级" | `api.status()` 抛错 | 先修 Python/vendor，再刷新；面板本身不会因此 500 |
| 侧栏没图标 | 宿主版本没有 `slots` | 直接用 `/zeroscript-free` URL；客户端半边会静默跳过 |
| 审计结果被截断 | 目录文件数超 `maxFiles`（默认 120） | 结果里带 `filesTruncated`/`note`，按子目录分批，或调大 `maxFiles` |
