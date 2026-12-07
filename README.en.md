# dsh-zeroscript-free

> Turns the **static** half of [ZeroScript-Free](https://github.com/sebattfg/ZeroScript-Free)
> v1.9.2 into a DeepSeek Harness plugin: a 60-gate Luau audit, 19 starter modules,
> 17 teaching playbooks, plus a self-contained web panel.
>
> **No Studio dependency, no network, no listening ports.** Works offline and in CI.

License: **GPL-3.0-or-later** (the upstream is GPL-3.0). See [`NOTICE`](NOTICE) and
[`LICENSE`](LICENSE).

---

## The problem it solves

When writing Roblox Luau, the expensive mistake is rarely "can't write it" — it is
"shipped it before noticing the trap": trusting a client-supplied value on the server,
spinning in a bare `while` with `task.wait`, leaking `Instance`s nobody disconnects,
exposing a RemoteEvent with no rate limit. Every one of these has a known answer;
nobody wants to hand-check them.

This plugin turns those answers into **60 machine-checkable gates**, so the agent audits
*before* editing. It also ships 19 ready-made Luau building blocks (token bucket,
request epoch, cleanup scope, bounded pool, …) and 17 teaching playbooks, so the fix has
a reference too.

---

## Install

```powershell
# 1) get the source and note its absolute path
git clone https://github.com/dsh-zeroscript-free/dsh-zeroscript-free "$env:USERPROFILE\src\dsh-zeroscript-free"
$PLUGIN = "$env:USERPROFILE\src\dsh-zeroscript-free"   # use your own path

# 2) register it as a bundle (pick one)
#    a) let the agent run: plugin_manager{ action: 'install_bundle', target: "link:$PLUGIN" }
#    b) by hand: add "dsh-zeroscript-free": "link:$PLUGIN" to the profile dependencies,
#       add the same name to dsh.profile.bundles, then create the directory link:
cmd /c mklink /D "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-zeroscript-free" "$PLUGIN"

# 3) activation: a newly added bundle usually works immediately; restart DSH if you are told to
```

Full instructions (patch-mode install, uninstall, rollback, vendor re-sync) live in
[`docs/INSTALL.md`](docs/INSTALL.md).

**Requires**: DeepSeek Harness desktop, Node.js ≥ 20, Python 3.x (3.9+ recommended).
Roblox Studio is **not** required.

---

## Tools

| Tool | What it does |
| --- | --- |
| `zs_status` | Self-check: which Python, which vendor version, how many gates loaded |
| `zs_audit_luau` | Runs the 60 gates over a `path` (file or directory) or inline `code`; optional `filename` and `context` |
| `zs_modules` | List / fetch the 19 starter Luau modules |
| `zs_playbooks` | List / fetch the 17 teaching documents |
| `zs_bridge` | Studio bridge `status` / `start` / `stop` (port 17613; attaches to an existing instance, never kills a foreign one) |
| `zs_studio_call` | Forwards one Studio MCP `call_tool` through the bridge (fallback; day-to-day use the `roblox_*` tools from `dsh-roblox-blender`) |

Just talk to the agent:

- "run zs_status and tell me what's missing"
- "audit `C:\proj\src`, high findings first"
- "give me the BoundedPool module source"
- "read me the ui-craftsmanship playbook"

---

## Panel

`GET /zeroscript-free` on DSH's own web port; a sidebar icon appears too.

- Status bar: Python readiness / vendor version / gate count
- Audit area: paste a path → findings table (gate / severity / file:line / problem / fix)
- Module list: all 19, click to expand the source, copy button
- Playbook list: all 17, click to read
- Error bar: any backend failure shows `{code, message, fix}` verbatim

The panel is **one self-contained HTML document**: inline CSS/JS, no CDN, no web fonts,
no build step — so it renders even when the backend is degraded (no Python still opens,
only the audit area is unavailable).

![Panel preview](docs/preview.svg)

---

## Known issues

Honest status at the time of writing:

| # | Issue | Status |
| --- | --- | --- |
| 1 | The panel route `GET /zeroscript-free` returns **404** on the running host | Registered as a host `exact` route and unit-tested, but the live DSH still does not dispatch it; the six `zs_*` tools are **unaffected**. Under investigation |
| 2 | The real Roblox Studio bridge (upstream `bridge.py`, port 17613) has **never been verified end to end** | The bridge code ships with 17 unit tests against a fake WS server, but it has not talked to a real Studio MCP server |
| 3 | The upstream Toolkit App (`app.py`, 17614) and the browser extension are **out of scope** | Deliberately not ported, see "What it deliberately does not do" |

The tools themselves work: 60 gates, 19 modules and 17 playbooks all run through local Python.

---

## What it deliberately does not do

- **Does not connect to Roblox Studio**, does not execute Luau, does not screenshot.
  For that, use `dsh-roblox-blender` (the `roblox_*` tools).
- **The bridge is wired but unverified**: `zs_bridge` / `zs_studio_call` can attach to or
  spawn upstream `bridge.py` (port 17613; it probes first and only reaps processes it spawned),
  but that path has only been unit-tested against a fake WS server — **no end-to-end run
  against a real Studio MCP server**. See Known issue 2.
- **Does not start the Toolkit App** (upstream `app.py`, port 17614). Off by default and
  not enabled by this package.
- Config keys `autostart` / `toolkitApp` are still **reserved names that do nothing**;
  `bridgePort` / `bridgeTimeoutMs` do work.

The division of labour in one line: **audit here before you write, edit there with
roblox-blender.**

---

## Docs

| File | Contents |
| --- | --- |
| [`docs/DETAIL.md`](docs/DETAIL.md) | Capabilities, tools, dependencies, ports, degradation, config table, boundaries |
| [`docs/INSTALL.md`](docs/INSTALL.md) | Install / verify / uninstall / rollback / FAQ |
| [`CHANGELOG.md`](CHANGELOG.md) | Changes in this package |
| [`NOTICE`](NOTICE) | Upstream origin, sha256, exclusion list, modifications |
| [`LICENSE`](LICENSE) | Full GPL-3.0 text |

---

## Layout

```
dsh-zeroscript-free/
├─ lib/             DSH adapter: index.js / python.js / kit.js / panel.js / client.js
├─ python/          zs_kit.py — the only CLI the plugin calls
├─ tools/           sync-vendor.mjs — restores vendor/ from VERSION.json
├─ vendor/          upstream v1.9.2, unmodified (GPL-3.0, do not edit)
│  ├─ VERSION.json  tag / asset / sha256 / fileCount / exclusions
│  └─ zeroscript-free/
├─ locale/          zh-CN.json / en.json
├─ docs/            DETAIL.md / INSTALL.md / preview.svg
├─ tests/           kit / tools / panel, three node --test suites
├─ icon.svg
├─ cordis.patch.yml insert entry used by the bundle loader
└─ package.json
```

---

## Development

```powershell
node --test tests/                 # everything
node --test tests/panel.test.mjs   # panel only
node tools/sync-vendor.mjs         # verify/restore vendor (no-op when current; --force to re-extract)
```

`vendor/` is **read-only territory**: all adaptation lives in `lib/`, `python/` and
`tools/`. Edits inside `vendor/` are overwritten by `sync-vendor`.

---

## License and provenance

- This package: **GPL-3.0-or-later**; full text in [`LICENSE`](LICENSE) (the same text as upstream).
- Upstream: [ZeroScript-Free](https://github.com/sebattfg/ZeroScript-Free) **v1.9.2**,
  asset `ZeroScript-Free-v1.9.2.zip`,
  `sha256 = c8a3da7bdb2123626d4ce7c018a750c234b058263a47dbf4ff5dfd7ed129208a`.
- `vendor/zeroscript-free/` is upstream code **verbatim** (61 files: 19 `luau_modules`,
  17 `skills` playbooks, the audit rules and the intelligence data), semantically unmodified.
  See [`NOTICE`](NOTICE) for origin, exclusions and the modification statement.
- Excluded are only parts that cannot be ported or should not ship: `zeroscript-extension/`
  (browser extension), `start.bat`, `start_app.bat`, `ZeroScript.vbs`,
  `MacOS_Start.command`, `assets/banner.png`.
- Everything new here is the DSH adaptation (`lib/`, `python/zs_kit.py`,
  `tools/sync-vendor.mjs`), plus docs and tests, published under the same licence.

---

## Credits

Upstream [ZeroScript-Free](https://github.com/sebattfg/ZeroScript-Free) (GPL-3.0) provides
the audit rules, the Luau modules and the playbooks in their entirety. This package only
adds the DSH-side adaptation; upstream authors are not responsible for it.
