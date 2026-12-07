// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * ZeroScript-Free — DSH host panel.
 *
 * Registers `GET /zeroscript-free` on the DSH host web server and serves a
 * fully self-contained HTML page (inline CSS/JS, no CDN, no external fonts,
 * no build step).
 *
 * Contract with lib/index.js:
 *   - this module exports `register(ctx, api)`;
 *   - `api` may contain { python, kit, config, log, status };
 *   - `api.status()` returns an overall status object (may be async, may throw);
 *   - `api.kit.call(cmd, args)` calls the bundled Python kit (may be missing).
 *
 * Every backend touch is wrapped: the page must render even when Python is not
 * ready or the kit call fails. UI errors must never break plugin loading.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Plugin package root (…/dsh-zeroscript-free). */
export const PACKAGE_ROOT = resolve(HERE, '..')
/** Vendored upstream tree. */
export const VENDOR_ROOT = resolve(PACKAGE_ROOT, 'vendor', 'zeroscript-free')
export const MODULE_DIR = join(VENDOR_ROOT, 'luau_modules')
export const SKILL_DIR = join(VENDOR_ROOT, 'skills')
export const VERSION_FILE = resolve(PACKAGE_ROOT, 'vendor', 'VERSION.json')

/** Route mounted on the host web server. */
export const ROUTE_PATH = '/zeroscript-free'

const API_BASE = `${ROUTE_PATH}/api`
const MAX_BODY_BYTES = 64 * 1024
const MAX_SOURCE_CHARS = 512 * 1024

/** Resource names are strictly whitelisted: no separators, no dots-dots. */
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/* ------------------------------------------------------------------ *
 * small utilities
 * ------------------------------------------------------------------ */

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;'
      case '<': return '&lt;'
      case '>': return '&gt;'
      case '"': return '&quot;'
      default: return '&#39;'
    }
  })
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value
  }
  return null
}

function asBool(value) {
  if (value === true || value === false) return value
  if (value === 'true') return true
  if (value === 'false') return false
  return null
}

/** Defensive error with an HTTP status, a stable code and a human fix hint. */
function panelError(status, code, message, fix) {
  const error = new Error(message)
  error.status = status
  error.code = code
  error.fix = fix || ''
  return error
}

function toErrorBody(error) {
  const status = Number(error?.status) || 500
  const code = String(error?.code || 'INTERNAL')
  const message = String(error?.message || error || 'unknown error')
  const fix = String(error?.fix || '')
  return {
    status,
    body: { ok: false, error: { code, message, fix } },
  }
}

/* ------------------------------------------------------------------ *
 * vendored resources (read-only, always resolved inside VENDOR_ROOT)
 * ------------------------------------------------------------------ */

function readNames(dir, extension) {
  try {
    return readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith(extension))
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

export function listModules() {
  return readNames(MODULE_DIR, '.luau').map((file) => basename(file, '.luau'))
}

export function listPlaybooks() {
  return readNames(SKILL_DIR, '.md').map((file) => basename(file, '.md'))
}

/**
 * Resolve one whitelisted resource inside `dir`.
 * Throws PATH_TRAVERSAL / INVALID_NAME instead of ever escaping the directory.
 */
export function resolveResource(dir, name, extension) {
  const raw = String(name == null ? '' : name)
  if (!raw) throw panelError(400, 'NAME_REQUIRED', '缺少资源名', '请从列表中选择一项。')
  if (raw.includes('..') || /[\\/]/.test(raw) || raw.includes('\0')) {
    throw panelError(400, 'PATH_TRAVERSAL', '资源名非法：不允许路径分隔符或上级目录。', '只接受列表中的固定资源名。')
  }
  if (!SAFE_NAME_RE.test(raw)) {
    throw panelError(400, 'INVALID_NAME', `资源名不合法：${raw}`, '只允许字母、数字、点、下划线与短横线，且不超过 64 字符。')
  }
  const absoluteDir = resolve(dir)
  const file = resolve(join(absoluteDir, `${raw}${extension}`))
  if (file !== join(absoluteDir, `${raw}${extension}`) || !file.startsWith(absoluteDir + sep)) {
    throw panelError(400, 'PATH_TRAVERSAL', '资源解析越过了 vendor 目录。', '只接受列表中的固定资源名。')
  }
  return file
}

function readVendorFileSafe(dir, name, extension) {
  const file = resolveResource(dir, name, extension)
  if (!existsSync(file)) {
    throw panelError(404, 'RESOURCE_NOT_FOUND', `未找到资源：${name}${extension}`, '该文件可能未随 vendor 同步，请重新执行 vendor 同步。')
  }
  const text = readFileSync(file, 'utf8')
  if (text.length > MAX_SOURCE_CHARS) {
    return { text: text.slice(0, MAX_SOURCE_CHARS), truncated: true }
  }
  return { text, truncated: false }
}

/** Read vendor/VERSION.json; used as a truthful fallback for the version chip. */
export function readVendorMeta() {
  try {
    const meta = JSON.parse(readFileSync(VERSION_FILE, 'utf8'))
    return {
      ok: true,
      tag: typeof meta?.tag === 'string' ? meta.tag : null,
      asset: typeof meta?.asset === 'string' ? meta.asset : null,
      sha256: typeof meta?.sha256 === 'string' ? meta.sha256 : null,
      fileCount: Number(meta?.fileCount) || null,
      fetchedAt: typeof meta?.fetchedAt === 'string' ? meta.fetchedAt : null,
      excluded: Array.isArray(meta?.excluded) ? meta.excluded : [],
    }
  } catch (error) {
    return { ok: false, tag: null, asset: null, sha256: null, fileCount: null, fetchedAt: null, excluded: [], error: String(error?.message || error) }
  }
}

/* ------------------------------------------------------------------ *
 * status collection — never throws
 * ------------------------------------------------------------------ */

/**
 * Normalise `api.status()` into something the panel can render.
 * Missing api, missing method, thrown error and garbage payload all become a
 * `degraded` object with an explicit reason instead of an exception.
 */
export async function collectStatus(api) {
  const meta = readVendorMeta()
  const status = {
    degraded: false,
    degradedReason: null,
    python: { ready: null, version: null, path: null, note: null },
    vendor: {
      version: meta.tag || null,
      fileCount: meta.fileCount || null,
      versionSource: meta.tag ? 'vendor/VERSION.json' : null,
      modules: listModules().length,
      playbooks: listPlaybooks().length,
    },
    gates: { count: null, source: null },
    bridge: { port: null, state: null },
    raw: null,
  }

  if (!api || typeof api.status !== 'function') {
    status.degraded = true
    status.degradedReason = '宿主未提供 api.status()：插件核心尚未装载完成，状态条为降级显示。'
    return status
  }

  let raw
  try {
    raw = await api.status()
  } catch (error) {
    status.degraded = true
    status.degradedReason = `api.status() 调用失败：${String(error?.message || error)}。面板其余功能不受影响。`
    return status
  }

  if (raw == null || (typeof raw !== 'object' && typeof raw !== 'string')) {
    status.degraded = true
    status.degradedReason = 'api.status() 返回了空值，状态条为降级显示。'
    return status
  }

  let payload = raw
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      status.degraded = true
      status.degradedReason = 'api.status() 返回的字符串不是 JSON，状态条为降级显示。'
      return status
    }
  }

  status.raw = payload

  const pythonPart = payload.python && typeof payload.python === 'object' ? payload.python : {}
  const vendorPart = payload.vendor && typeof payload.vendor === 'object' ? payload.vendor : {}
  const gatesPart = payload.gates && typeof payload.gates === 'object' ? payload.gates : {}
  const bridgePart = payload.bridge && typeof payload.bridge === 'object' ? payload.bridge : {}

  status.python.ready = asBool(firstDefined(pythonPart.ready, pythonPart.ok, pythonPart.available, payload.pythonReady))
  status.python.version = firstDefined(pythonPart.version, payload.pythonVersion)
  status.python.path = firstDefined(pythonPart.path, pythonPart.executable, payload.pythonPath)
  status.python.note = firstDefined(pythonPart.note, pythonPart.detail, pythonPart.reason)

  const reportedVendor = firstDefined(vendorPart.version, vendorPart.tag, payload.vendorVersion)
  if (reportedVendor) {
    status.vendor.version = reportedVendor
    status.vendor.versionSource = 'api.status()'
  }
  status.vendor.fileCount = Number(firstDefined(vendorPart.fileCount, payload.vendorFileCount)) || status.vendor.fileCount

  const gateCount = Number(
    firstDefined(gatesPart.count, payload.gateCount, payload.audit && payload.audit.gateCount, payload.gates),
  )
  if (Number.isFinite(gateCount) && gateCount > 0) {
    status.gates.count = gateCount
    status.gates.source = 'api.status()'
  }

  status.bridge.port = Number(firstDefined(bridgePart.port, payload.bridgePort)) || null
  status.bridge.state = firstDefined(bridgePart.state, bridgePart.status, payload.bridgeState)

  if (!meta.ok) {
    status.degraded = true
    status.degradedReason = `未能读取 vendor/VERSION.json（${meta.error || 'unknown'}），版本号不可信。`
  }

  return status
}

/* ------------------------------------------------------------------ *
 * kit bridge — every call is optional and failure-tolerant
 * ------------------------------------------------------------------ */

/**
 * Translate the panel's logical command into the kit's argv.
 * Used only when the host does not expose `kit.call(cmd, args)` directly —
 * `lib/kit.js` already exports `runKit(argv)`, so the panel stays useful
 * without waiting for a dedicated adapter.
 */
function kitArgv(cmd, args) {
  const safe = args && typeof args === 'object' ? args : {}
  switch (cmd) {
    case 'audit':
      return safe.code ? ['audit', '--stdin'] : ['audit', '--path', String(safe.path || '')]
    case 'modules':
      return safe.action === 'get' ? ['modules', 'get', String(safe.name || '')] : ['modules', 'list']
    case 'skills':
      return safe.action === 'get' ? ['skills', 'get', String(safe.id || safe.name || '')] : ['skills', 'list']
    case 'gates':
      return ['gates']
    case 'presets':
      return ['presets']
    case 'version':
      return ['version']
    default:
      return null
  }
}

function unwrapKitResult(result, cmd) {
  if (typeof result === 'string') {
    try {
      return JSON.parse(result)
    } catch {
      return result
    }
  }
  if (result && typeof result === 'object' && result.ok === false) {
    const detail = result.error
    const message = typeof detail === 'string' ? detail : String(detail?.message || 'Python kit 返回失败')
    const code = typeof detail === 'object' && detail?.code ? String(detail.code) : 'KIT_REPORTED_FAILURE'
    const fix = typeof detail === 'object' && detail?.fix ? String(detail.fix) : ''
    throw panelError(400, code, message, fix)
  }
  if (result && typeof result === 'object' && result.ok === true && 'data' in result) {
    return result.data
  }
  void cmd
  return result
}

/**
 * Call the Python kit through whichever surface the host actually provides:
 *   1. `api.kit.call(cmd, args)` — the documented panel contract;
 *   2. `api.kit.runKit(argv, opts)` — the `lib/kit.js` namespace, when present.
 * Anything else degrades to KIT_UNAVAILABLE instead of throwing at load time.
 */
async function callKit(api, cmd, args) {
  const kit = api && api.kit
  if (!kit) {
    throw panelError(
      503,
      'KIT_UNAVAILABLE',
      'Python kit 未就绪：宿主未提供 api.kit。',
      '确认已安装 Python 3.9+ 并在插件设置中配置 pythonPath，然后重新加载插件。',
    )
  }

  const hasDirectCall = typeof kit.call === 'function' && kit.call !== Function.prototype.call
  const hasRunKit = typeof kit.runKit === 'function'

  if (!hasDirectCall && !hasRunKit) {
    throw panelError(
      503,
      'KIT_UNAVAILABLE',
      'Python kit 未就绪：api.kit 没有 call() 也没有 runKit()。',
      '确认已安装 Python 3.9+ 并在插件设置中配置 pythonPath，然后重新加载插件。',
    )
  }

  let result
  try {
    if (hasDirectCall) {
      result = await kit.call(cmd, args)
    } else {
      const argv = kitArgv(cmd, args)
      if (!argv) {
        throw panelError(400, 'KIT_COMMAND_UNSUPPORTED', `面板请求了未知的 kit 命令：${cmd}`, '')
      }
      result = await kit.runKit(argv, { config: api.config, stdin: args && args.code })
    }
  } catch (error) {
    if (error && error.code && error.status) throw error
    throw panelError(
      502,
      'KIT_CALL_FAILED',
      `kit 调用失败（${cmd}）：${String(error?.message || error)}`,
      '检查 Python 解释器路径与 vendor/zeroscript-free 是否完整。',
    )
  }

  return unwrapKitResult(result, cmd)
}

/* ------------------------------------------------------------------ *
 * request validation
 * ------------------------------------------------------------------ */

function assertAuditPath(input) {
  if (typeof input !== 'string') {
    throw panelError(400, 'PATH_REQUIRED', '审计路径必须是字符串。', '传入要审计的目录绝对路径。')
  }
  const path = input.trim()
  if (!path) {
    throw panelError(400, 'PATH_REQUIRED', '请填写要审计的目录路径。', '例如 C:\\my-game\\src 或 /home/me/game/src。')
  }
  if (path.length > 1024) {
    throw panelError(400, 'PATH_TOO_LONG', '审计路径超过 1024 字符。', '缩短路径后重试。')
  }
  if (path.includes('\0')) {
    throw panelError(400, 'PATH_INVALID', '审计路径包含非法字符（NUL）。', '检查输入后重试。')
  }
  if (/(^|[\\/])\.\.([\\/]|$)/.test(path)) {
    throw panelError(
      400,
      'PATH_TRAVERSAL',
      '审计路径包含上级目录引用（..），已拒绝。',
      '请提供不含 .. 的绝对路径。',
    )
  }
  return path
}

/* ------------------------------------------------------------------ *
 * markdown (intentionally small: headings, lists, code, quotes, inline)
 * ------------------------------------------------------------------ */

function renderInline(text) {
  const slots = []
  let out = escapeHtml(text)
  out = out.replace(/`([^`]+)`/g, (_match, code) => {
    slots.push(`<code>${code}</code>`)
    return `\u0000${slots.length - 1}\u0000`
  })
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/(?<![\w*])\*([^*\n]+?)\*(?![\w*])/g, '<em>$1</em>')
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
    const decoded = href.replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    if (!/^(https?:\/\/|mailto:|\/|#)/.test(decoded)) return label
    return `<a href="${escapeHtml(decoded)}" target="_blank" rel="noopener noreferrer">${label}</a>`
  })
  out = out.replace(/\u0000(\d+)\u0000/g, (_match, index) => slots[Number(index)] || '')
  return out
}

/**
 * Render a playbook markdown file as readable HTML.
 * Escapes first, then applies a deliberately small subset of inline markup.
 */
export function renderMarkdown(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
  let index = 0

  // drop YAML front matter
  if (lines[0] !== undefined && lines[0].trim() === '---') {
    const end = lines.indexOf('---', 1)
    if (end > 0) index = end + 1
  }

  const out = []
  let listOpen = false
  let paragraph = []

  const closeList = () => {
    if (listOpen) {
      out.push('</ul>')
      listOpen = false
    }
  }
  const flushParagraph = () => {
    if (paragraph.length) {
      out.push(`<p>${paragraph.map(renderInline).join('<br>')}</p>`)
      paragraph = []
    }
  }

  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()

    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const fence = trimmed.slice(0, 3)
      flushParagraph()
      closeList()
      index += 1
      const code = []
      while (index < lines.length && !lines[index].trim().startsWith(fence)) {
        code.push(lines[index])
        index += 1
      }
      index += 1
      out.push(`<pre class="pb-code"><code>${escapeHtml(code.join('\n'))}</code></pre>`)
      continue
    }

    if (!trimmed) {
      flushParagraph()
      closeList()
      index += 1
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading) {
      flushParagraph()
      closeList()
      const level = Math.min(heading[1].length + 1, 6)
      out.push(`<h${level} class="pb-h">${renderInline(heading[2].trim())}</h${level}>`)
      index += 1
      continue
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph()
      closeList()
      out.push('<hr>')
      index += 1
      continue
    }

    const bullet = /^([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(trimmed)
    if (bullet) {
      flushParagraph()
      if (!listOpen) {
        out.push('<ul class="pb-list">')
        listOpen = true
      }
      out.push(`<li>${renderInline(bullet[2])}</li>`)
      index += 1
      continue
    }

    if (trimmed.startsWith('&gt;') || trimmed.startsWith('>')) {
      flushParagraph()
      closeList()
      out.push(`<blockquote class="pb-quote">${renderInline(trimmed.replace(/^>\s?/, ''))}</blockquote>`)
      index += 1
      continue
    }

    closeList()
    paragraph.push(trimmed)
    index += 1
  }

  flushParagraph()
  closeList()
  return out.join('\n')
}

/* ------------------------------------------------------------------ *
 * HTML page — inline CSS + inline JS, zero external resources
 * ------------------------------------------------------------------ */

const PAGE_CSS = `
:root{color-scheme:light dark;--zs-bg:var(--dsw-alias-bg-base,#fff);--zs-fg:var(--dsw-alias-label-primary,#1f2328);--zs-muted:var(--dsw-alias-label-secondary,#5b636d);--zs-border:var(--dsw-alias-border-l1,#d8dde3);--zs-accent:var(--dsw-alias-brand-primary,#2f6feb);--zs-ok:var(--dsw-alias-state-success-primary,#1a7f37);--zs-warn:#9a6700;--zs-bad:#b42318;--zs-soft:rgba(127,127,127,.08)}
*{box-sizing:border-box}
body{margin:0;padding:20px 22px 48px;background:var(--zs-bg);color:var(--zs-fg);font:14px/1.55 -apple-system,"Segoe UI",Roboto,"Helvetica Neue","Microsoft YaHei",sans-serif}
h1{font-size:19px;margin:0 0 4px;letter-spacing:.2px}
h2{font-size:15px;margin:26px 0 10px;padding-bottom:6px;border-bottom:1px solid var(--zs-border)}
.sub{color:var(--zs-muted);font-size:12px;margin:0 0 14px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:6px}
.chip{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border:1px solid var(--zs-border);border-radius:999px;background:var(--zs-soft);font-size:12px;white-space:nowrap}
.chip b{font-weight:600}
.dot{width:8px;height:8px;border-radius:50%;background:var(--zs-muted);flex:none}
.dot.ok{background:var(--zs-ok)}.dot.warn{background:var(--zs-warn)}.dot.bad{background:var(--zs-bad)}
#errorbar{border:1px solid var(--zs-bad);border-left-width:4px;border-radius:8px;padding:10px 12px;margin:12px 0;background:var(--zs-soft)}
#errorbar[hidden]{display:none}
.err-code{font:600 12px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--zs-bad);letter-spacing:.4px}
.err-msg{margin-top:3px;white-space:pre-wrap;word-break:break-word}
.err-fix{margin-top:5px;color:var(--zs-muted);font-size:12.5px;white-space:pre-wrap}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
input[type=text]{flex:1 1 320px;min-width:200px;padding:8px 10px;border:1px solid var(--zs-border);border-radius:7px;background:transparent;color:inherit;font:inherit}
input[type=text]:focus{outline:2px solid var(--zs-accent);outline-offset:-1px}
button{font:inherit;padding:7px 13px;border:1px solid var(--zs-border);border-radius:7px;background:var(--zs-soft);color:inherit;cursor:pointer}
button:hover{border-color:var(--zs-accent)}
button.primary{background:var(--zs-accent);border-color:var(--zs-accent);color:#fff}
button.primary[disabled]{opacity:.55;cursor:default}
table{width:100%;border-collapse:collapse;margin-top:12px;font-size:13px}
th,td{text-align:left;padding:7px 9px;border-bottom:1px solid var(--zs-border);vertical-align:top}
th{font-weight:600;color:var(--zs-muted);white-space:nowrap}
td.mono,.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px}
.lvl{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11.5px;border:1px solid var(--zs-border)}
.lvl.high{color:var(--zs-bad);border-color:var(--zs-bad)}
.lvl.medium{color:var(--zs-warn);border-color:var(--zs-warn)}
.lvl.low{color:var(--zs-muted)}
.muted{color:var(--zs-muted)}
.item{border:1px solid var(--zs-border);border-radius:8px;margin-bottom:8px;overflow:hidden}
.item-head{display:flex;align-items:center;gap:8px;padding:6px 8px 6px 10px;background:var(--zs-soft)}
.item-head .name{flex:1;text-align:left;border:0;background:none;padding:4px 0;cursor:pointer;font:600 13px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;color:inherit;word-break:break-all}
.item-head .copy{font-size:12px;padding:3px 9px}
pre.src{margin:0;padding:12px 14px;max-height:420px;overflow:auto;border-top:1px solid var(--zs-border);background:transparent;font:12.5px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre}
pre.src[hidden]{display:none}
.pb{padding:12px 16px;border-top:1px solid var(--zs-border);max-height:520px;overflow:auto}
.pb[hidden]{display:none}
.pb .pb-h{margin:14px 0 6px}
.pb .pb-h:first-child{margin-top:0}
.pb .pb-list{margin:6px 0;padding-left:20px}
.pb .pb-quote{margin:8px 0;padding:6px 10px;border-left:3px solid var(--zs-border);color:var(--zs-muted)}
.pb pre.pb-code{margin:10px 0;padding:10px 12px;border:1px solid var(--zs-border);border-radius:6px;overflow:auto;font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace}
.pb p{margin:8px 0}
.pb code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;padding:1px 4px;border-radius:4px;background:var(--zs-soft)}
.pb pre.pb-code code{padding:0;background:none}
`

const PAGE_JS = `
(function () {
  'use strict';
  var BASE = '/zeroscript-free';
  var errorBar = document.getElementById('errorbar');

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      if (ch === '&') return '&amp;';
      if (ch === '<') return '&lt;';
      if (ch === '>') return '&gt;';
      if (ch === '"') return '&quot;';
      return '&#39;';
    });
  }

  function showError(payload) {
    var error = (payload && payload.error) || {};
    var code = error.code || (payload && payload.code) || 'ERROR';
    var message = error.message || (payload && payload.message) || String(payload || '请求失败');
    var fix = error.fix || '';
    errorBar.textContent = '';
    var head = document.createElement('div');
    head.className = 'err-code';
    head.textContent = String(code);
    var body = document.createElement('div');
    body.className = 'err-msg';
    body.textContent = String(message);
    errorBar.appendChild(head);
    errorBar.appendChild(body);
    if (fix) {
      var hint = document.createElement('div');
      hint.className = 'err-fix';
      hint.textContent = '修复建议：' + String(fix);
      errorBar.appendChild(hint);
    }
    errorBar.hidden = false;
  }

  function clearError() {
    errorBar.hidden = true;
    errorBar.textContent = '';
  }

  function callApi(path, options) {
    return fetch(BASE + path, options || {}).then(function (response) {
      return response.text().then(function (text) {
        var data;
        try {
          data = JSON.parse(text);
        } catch (parseError) {
          return {
            ok: false,
            error: {
              code: 'BAD_JSON',
              message: '后端返回了非 JSON 响应（HTTP ' + response.status + '）',
              fix: '检查宿主日志中 zeroscript-free 路由的错误。'
            }
          };
        }
        if (!response.ok && data && data.ok !== false) {
          return { ok: false, error: { code: 'HTTP_' + response.status, message: text.slice(0, 400), fix: '' } };
        }
        return data;
      });
    }).catch(function (networkError) {
      return {
        ok: false,
        error: {
          code: 'NETWORK',
          message: String((networkError && networkError.message) || networkError),
          fix: '确认 DSH 宿主仍在运行，然后刷新页面。'
        }
      };
    });
  }

  /* ---------------- audit ---------------- */

  var auditForm = document.getElementById('audit-form');
  var auditOut = document.getElementById('audit-out');
  var auditNote = document.getElementById('audit-note');
  var auditSubmit = document.getElementById('audit-submit');

  function cell(row, text, className) {
    var td = document.createElement('td');
    td.textContent = text == null ? '' : String(text);
    if (className) td.className = className;
    row.appendChild(td);
    return td;
  }

  function renderAudit(data) {
    auditOut.textContent = '';
    var findings = Array.isArray(data.findings) ? data.findings : [];
    var summary = data.summary || {};
    auditNote.textContent = '';

    var line = document.createElement('div');
    line.className = 'chips';
    function addChip(label, value, dotClass) {
      var chip = document.createElement('span');
      chip.className = 'chip';
      if (dotClass) {
        var dot = document.createElement('span');
        dot.className = 'dot ' + dotClass;
        chip.appendChild(dot);
      }
      var strong = document.createElement('b');
      strong.textContent = label;
      chip.appendChild(strong);
      chip.appendChild(document.createTextNode(' ' + String(value)));
      line.appendChild(chip);
    }
    var status = String(summary.status || (findings.length ? 'REVIEW' : 'PASS'));
    addChip('结论', status, status === 'PASS' ? 'ok' : (status === 'FAIL' ? 'bad' : 'warn'));
    addChip('问题', summary.total != null ? summary.total : findings.length, '');
    if (summary.high != null) addChip('high', summary.high, '');
    if (summary.medium != null) addChip('medium', summary.medium, '');
    if (summary.low != null) addChip('low', summary.low, '');
    if (data.gateCount != null) addChip('门数', data.gateCount, '');
    if (summary.lines != null) addChip('行数', summary.lines, '');
    auditNote.appendChild(line);

    if (!findings.length) {
      var clean = document.createElement('p');
      clean.className = 'muted';
      clean.textContent = '未发现问题。';
      auditOut.appendChild(clean);
      return;
    }

    var table = document.createElement('table');
    var thead = document.createElement('thead');
    var headRow = document.createElement('tr');
    ['门号', '级别', '文件:行', '问题', '建议'].forEach(function (title) {
      var th = document.createElement('th');
      th.textContent = title;
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    var tbody = document.createElement('tbody');
    findings.forEach(function (finding) {
      var tr = document.createElement('tr');
      cell(tr, finding.gate || finding.id || '-', 'mono');
      var level = String(finding.priority || finding.level || finding.severity || 'review').toLowerCase();
      var levelCell = document.createElement('td');
      var badge = document.createElement('span');
      badge.className = 'lvl ' + level;
      badge.textContent = level;
      levelCell.appendChild(badge);
      tr.appendChild(levelCell);
      var where = finding.path || '';
      if (finding.line != null) where = where + ':' + finding.line;
      cell(tr, where || '-', 'mono');
      cell(tr, finding.message || finding.advice || finding.code || '-', '');
      cell(tr, finding.suggestion || finding.fix || finding.gate_name || '-', 'muted');
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    auditOut.appendChild(table);
  }

  if (auditForm) {
    auditForm.addEventListener('submit', function (event) {
      event.preventDefault();
      clearError();
      var input = document.getElementById('audit-path');
      var path = (input && input.value ? input.value : '').trim();
      if (!path) {
        showError({ error: { code: 'PATH_REQUIRED', message: '请填写要审计的目录路径。', fix: '例如 C:\\\\my-game\\\\src' } });
        return;
      }
      if (/(^|[\\\\/])\\.\\.([\\\\/]|$)/.test(path)) {
        showError({
          error: {
            code: 'PATH_TRAVERSAL',
            message: '审计路径包含上级目录引用（..），已拒绝。',
            fix: '请提供不含 .. 的绝对路径。'
          }
        });
        return;
      }
      auditSubmit.disabled = true;
      auditOut.textContent = '';
      auditNote.textContent = '审计中…';
      callApi('/api/audit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: path })
      }).then(function (data) {
        if (!data || data.ok === false) {
          auditNote.textContent = '';
          showError(data);
          return;
        }
        renderAudit(data);
      }).then(function () {
        auditSubmit.disabled = false;
      }, function () {
        auditSubmit.disabled = false;
      });
    });
  }

  /* ---------------- module / playbook expanders ---------------- */

  function setBusy(button, busy) {
    if (!button) return;
    if (busy) {
      button.dataset.label = button.textContent;
      button.textContent = '加载中…';
    } else if (button.dataset.label) {
      button.textContent = button.dataset.label;
    }
  }

  function buildExpander(root, options) {
    var name = root.getAttribute('data-name');
    var toggle = root.querySelector('.name');
    var panel = root.querySelector(options.panelSelector);
    var copy = root.querySelector('.copy');
    var loaded = false;

    toggle.addEventListener('click', function () {
      clearError();
      if (panel.hidden === false) {
        panel.hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
        return;
      }
      toggle.setAttribute('aria-expanded', 'true');
      panel.hidden = false;
      if (loaded) return;
      setBusy(toggle, true);
      callApi(options.url + '?name=' + encodeURIComponent(name)).then(function (data) {
        setBusy(toggle, false);
        if (!data || data.ok === false) {
          panel.hidden = true;
          toggle.setAttribute('aria-expanded', 'false');
          showError(data);
          return;
        }
        loaded = true;
        if (options.mode === 'html') {
          panel.innerHTML = data.html || '<p class="muted">（正文为空）</p>';
        } else {
          var pre = panel.querySelector('code') || panel;
          pre.textContent = data.source || '（源码为空）';
        }
      });
    });

    if (copy) {
      copy.addEventListener('click', function () {
        clearError();
        setBusy(copy, true);
        callApi(options.url + '?name=' + encodeURIComponent(name)).then(function (data) {
          setBusy(copy, false);
          if (!data || data.ok === false) {
            showError(data);
            return;
          }
          var text = options.mode === 'html' ? (data.source || '') : (data.source || '');
          copyText(text, copy);
        });
      });
    }
  }

  function copyText(text, button) {
    var original = '复制';
    function done() {
      button.textContent = '已复制';
      window.setTimeout(function () { button.textContent = original; }, 1400);
    }
    function fallback() {
      var textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (copyError) { ok = false; }
      document.body.removeChild(textarea);
      if (ok) done();
      else showError({ error: { code: 'COPY_FAILED', message: '浏览器拒绝了剪贴板写入。', fix: '手动选中源码后复制。' } });
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }

  var moduleList = document.getElementById('module-list');
  if (moduleList) {
    Array.prototype.forEach.call(moduleList.querySelectorAll('.item'), function (item) {
      buildExpander(item, { url: BASE + '/api/module', panelSelector: 'pre.src', mode: 'text' });
    });
  }

  var playbookList = document.getElementById('playbook-list');
  if (playbookList) {
    Array.prototype.forEach.call(playbookList.querySelectorAll('.item'), function (item) {
      buildExpander(item, { url: BASE + '/api/playbook', panelSelector: '.pb', mode: 'html' });
    });
  }

  /* ---------------- status refresh ---------------- */

  var refresh = document.getElementById('refresh-status');
  if (refresh) {
    refresh.addEventListener('click', function () {
      clearError();
      refresh.disabled = true;
      callApi('/api/status').then(function (data) {
        refresh.disabled = false;
        if (!data || data.ok === false) {
          showError(data);
          return;
        }
        window.location.reload();
      });
    });
  }
})();
`

function chip(label, value, dotClass) {
  const dot = dotClass ? `<span class="dot ${dotClass}"></span>` : ''
  return `<span class="chip">${dot}<b>${escapeHtml(label)}</b> ${escapeHtml(value)}</span>`
}

function renderStatusBar(status) {
  const pythonReady = status.python.ready
  const pythonDot = pythonReady === true ? 'ok' : pythonReady === false ? 'bad' : 'warn'
  const pythonText = pythonReady === true ? '就绪' : pythonReady === false ? '未就绪' : '未知'
  const pythonChip = status.python.version
    ? chip('Python', `${pythonText} · ${status.python.version}`, pythonDot)
    : chip('Python', pythonText, pythonDot)

  const vendorVersion = status.vendor.version || '未知'
  const vendorChip = chip('vendor', vendorVersion, status.vendor.version ? 'ok' : 'warn')
  const gateChip = chip('审计门', status.gates.count != null ? `${status.gates.count} 门` : '—', status.gates.count != null ? 'ok' : 'warn')
  const moduleChip = chip('模块', `${status.vendor.modules}`, '')
  const playbookChip = chip('playbook', `${status.vendor.playbooks}`, '')
  const bridgeChip = status.bridge.port ? chip('桥接端口', `${status.bridge.port}`, 'warn') : ''

  const degraded = status.degraded
    ? `<div class="err-fix" style="margin:8px 0 0">降级：${escapeHtml(status.degradedReason || '状态信息不完整')}</div>`
    : ''

  return `<div class="chips">${pythonChip}${vendorChip}${gateChip}${moduleChip}${playbookChip}${bridgeChip}</div>${degraded}`
}

function renderItems(names, kind) {
  if (!names.length) {
    return `<p class="muted">未在 vendor 目录中找到${kind === 'module' ? ' Luau 模块' : ' playbook'}；vendor 可能未同步。</p>`
  }
  return names
    .map((name) => {
      const panel = kind === 'module'
        ? '<pre class="src" hidden><code></code></pre>'
        : '<div class="pb" hidden></div>'
      const copyLabel = kind === 'module' ? '复制源码' : '复制正文'
      return `<div class="item" data-name="${escapeHtml(name)}">
  <div class="item-head">
    <button class="name" type="button" aria-expanded="false">${escapeHtml(name)}${kind === 'module' ? '.luau' : '.md'}</button>
    <button class="copy" type="button">${copyLabel}</button>
  </div>
  ${panel}
</div>`
    })
    .join('\n')
}

export function renderPage(status, options = {}) {
  const meta = readVendorMeta()
  const modules = listModules()
  const playbooks = listPlaybooks()
  const title = options.title || 'ZeroScript-Free'
  const subtitle = meta.ok && meta.tag
    ? `ZeroScript-Free ${escapeHtml(meta.tag)} · 60 门 Luau 审计 · 纯静态 Python kit`
    : 'ZeroScript-Free · 60 门 Luau 审计 · 纯静态 Python kit'
  const vendorLine = meta.ok
    ? `vendor 同步自 ${escapeHtml(meta.asset || 'upstream')}，${meta.fileCount || '?'} 个文件${meta.sha256 ? `，sha256 ${escapeHtml(meta.sha256.slice(0, 12))}…` : ''}`
    : '未能读取 vendor/VERSION.json，vendor 完整性未知'

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<h1>ZeroScript-Free</h1>
<p class="sub">${subtitle}<br>${vendorLine}</p>

<div id="statusbar">${renderStatusBar(status)}</div>

<section>
  <h2>Luau 审计 <button id="refresh-status" type="button" style="font-size:12px;padding:3px 9px;margin-left:8px">刷新状态</button></h2>
  <div id="errorbar" hidden></div>
  <form id="audit-form" class="row" autocomplete="off">
    <input id="audit-path" type="text" placeholder="要审计的目录，例如 C:\\my-game\\src" aria-label="审计目录路径">
    <button id="audit-submit" class="primary" type="submit">开始审计</button>
  </form>
  <div id="audit-note" class="muted" style="margin-top:6px"></div>
  <div id="audit-out"></div>
</section>

<section>
  <h2>Luau 模块（${modules.length}）</h2>
  <p class="muted" style="margin:0 0 10px">可复用的 Luau 模块源码，点击名称展开，点击按钮复制。</p>
  <div id="module-list">${renderItems(modules, 'module')}</div>
</section>

<section>
  <h2>教学 playbook（${playbooks.length}）</h2>
  <p class="muted" style="margin:0 0 10px">上游零脚本教学文档，点击名称展开阅读。</p>
  <div id="playbook-list">${renderItems(playbooks, 'playbook')}</div>
</section>

<script>${PAGE_JS}</script>
</body>
</html>`
}

/* ------------------------------------------------------------------ *
 * request routing
 * ------------------------------------------------------------------ */

function jsonResponse(status, body) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  }
}

function htmlResponse(status, body) {
  return {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    body,
  }
}

function normalizeFindings(payload) {
  if (Array.isArray(payload)) return payload
  if (payload && Array.isArray(payload.findings)) return payload.findings
  return []
}

function normalizeAuditResult(payload) {
  if (!payload || typeof payload !== 'object') {
    throw panelError(502, 'KIT_BAD_RESULT', 'kit.call(\'audit\') 未返回对象。', '检查 python/zs_kit.py 的 audit 命令实现。')
  }
  const findings = normalizeFindings(payload)
  return {
    ok: true,
    path: typeof payload.path === 'string' ? payload.path : undefined,
    gateCount: Number(payload.gateCount) || null,
    summary: payload.summary && typeof payload.summary === 'object' ? payload.summary : { total: findings.length },
    findings,
  }
}

function readUrl(url, fallbackPath) {
  const raw = String(url || fallbackPath || '/')
  try {
    return new URL(raw, 'http://panel.local')
  } catch {
    return new URL(fallbackPath || ROUTE_PATH, 'http://panel.local')
  }
}

/**
 * Core router. Pure: takes a plain request shape, returns a plain response
 * shape. Never throws — every failure becomes a JSON error body.
 */
export async function handleRequest(api, request) {
  const method = String(request?.method || 'GET').toUpperCase()
  const parsed = readUrl(request?.url, ROUTE_PATH)
  const path = parsed.pathname.replace(/\/+$/, '') || ROUTE_PATH

  try {
    if (path === ROUTE_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        return jsonResponse(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: `不允许的方法：${method}`, fix: '面板页面只接受 GET。' } })
      }
      const status = await collectStatus(api)
      return htmlResponse(200, renderPage(status))
    }

    if (path === `${API_BASE}/status`) {
      const status = await collectStatus(api)
      return jsonResponse(200, { ok: true, status })
    }

    if (path === `${API_BASE}/audit`) {
      if (method !== 'POST') {
        return jsonResponse(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '审计接口只接受 POST。', fix: '用 POST 提交 {"path":"..."}。' } })
      }
      let body = request?.body
      if (typeof body === 'string') {
        try {
          body = JSON.parse(body)
        } catch {
          throw panelError(400, 'BAD_BODY', '请求体不是合法 JSON。', '提交 {"path":"..."}。')
        }
      }
      if (!body || typeof body !== 'object') {
        throw panelError(400, 'BAD_BODY', '请求体为空。', '提交 {"path":"..."}。')
      }
      const target = assertAuditPath(body.path)
      const result = await callKit(api, 'audit', { path: target })
      return jsonResponse(200, normalizeAuditResult(result))
    }

    if (path === `${API_BASE}/module`) {
      const name = parsed.searchParams.get('name') || ''
      // validate before touching the kit: a bad name is a bad request either way
      resolveResource(MODULE_DIR, name, '.luau')
      let source = null
      let origin = 'vendor'
      try {
        const result = await callKit(api, 'modules', { action: 'get', name })
        const text = typeof result === 'string' ? result : result && typeof result === 'object'
          ? firstDefined(result.source, result.text, result.content, result.code)
          : null
        if (typeof text === 'string' && text.length) {
          source = text
          origin = 'kit'
        }
      } catch {
        source = null
      }
      if (source == null) {
        const fallback = readVendorFileSafe(MODULE_DIR, name, '.luau')
        source = fallback.text
        origin = 'vendor'
      }
      return jsonResponse(200, { ok: true, name, origin, source })
    }

    if (path === `${API_BASE}/playbook`) {
      const name = parsed.searchParams.get('name') || ''
      resolveResource(SKILL_DIR, name, '.md')
      let source = null
      let origin = 'vendor'
      try {
        const result = await callKit(api, 'skills', { action: 'get', name, id: name })
        const text = typeof result === 'string' ? result : result && typeof result === 'object'
          ? firstDefined(result.source, result.text, result.content, result.body)
          : null
        if (typeof text === 'string' && text.length) {
          source = text
          origin = 'kit'
        }
      } catch {
        source = null
      }
      if (source == null) {
        const fallback = readVendorFileSafe(SKILL_DIR, name, '.md')
        source = fallback.text
        origin = 'vendor'
      }
      return jsonResponse(200, { ok: true, name, origin, source, html: renderMarkdown(source) })
    }

    if (path === `${API_BASE}/gates`) {
      const result = await callKit(api, 'gates', {})
      const gates = Array.isArray(result) ? result : normalizeFindings(result)
      return jsonResponse(200, { ok: true, gates })
    }

    return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: `未知路径：${path}`, fix: '' } })
  } catch (error) {
    const { status, body } = toErrorBody(error)
    return jsonResponse(status, body)
  }
}

/* ------------------------------------------------------------------ *
 * host registration
 * ------------------------------------------------------------------ */

function readNodeBody(req, limit) {
  return new Promise((resolvePromise) => {
    if (!req || typeof req.on !== 'function') {
      resolvePromise('')
      return
    }
    const chunks = []
    let size = 0
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolvePromise(Buffer.concat(chunks).toString('utf8'))
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        finish()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', finish)
    req.on('error', finish)
    req.on('aborted', finish)
  })
}

/**
 * Node-style handler for the host web server, plus a fetch-style escape hatch.
 * When `res` is missing (or the argument is a WHATWG Request) a Response is
 * returned instead of written, which keeps the handler unit-testable.
 */
export function createHandler(api) {
  return async function handler(req, res) {
    const isFetchRequest =
      typeof Request !== 'undefined' && req instanceof Request

    if (isFetchRequest) {
      const request = { method: req.method, url: req.url, body: req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text() }
      const result = await handleRequest(api, request)
      return new Response(result.body, { status: result.status, headers: result.headers })
    }

    const body = await readNodeBody(req, MAX_BODY_BYTES)
    const result = await handleRequest(api, {
      method: req?.method || 'GET',
      url: req?.url || ROUTE_PATH,
      body,
    })

    if (!res) {
      return new Response(result.body, { status: result.status, headers: result.headers })
    }

    try {
      res.writeHead?.(result.status, result.headers)
      res.end?.(result.body)
    } catch {
      /* socket already gone — nothing useful to do */
    }
    return result
  }
}

/**
 * Every path this panel answers, because the host only honours exact routes.
 *
 * `webServer.register({ kind: 'prefix' })` is silently ignored by the current
 * DSH host: the page 404s while the plugin still reports itself as attached,
 * which is the worst possible failure mode. Exact registration is the shape
 * `dsh-agent-butler` uses successfully (`/dsh-agent-butler/api/health` → 200),
 * so enumerate the six paths and let one handler dispatch on `req.url`.
 */
export const ROUTE_PATHS = [
  ROUTE_PATH,
  `${ROUTE_PATH}/`,
  `${API_BASE}/status`,
  `${API_BASE}/audit`,
  `${API_BASE}/module`,
  `${API_BASE}/playbook`,
  `${API_BASE}/gates`,
]

/**
 * Register the panel routes on the host web server.
 * Never throws: a missing/angry webServer is reported, not propagated.
 */
export function register(ctx, api) {
  const handler = createHandler(api || null)
  const routes = ROUTE_PATHS.map((path) => ({ kind: 'exact', path, handler }))

  const servers = [ctx?.webServer, ctx?.server, ctx?.httpServer].filter((item) => item && typeof item.register === 'function')
  if (!servers.length) {
    return { ok: false, registered: false, route: routes[0], error: { code: 'NO_WEB_SERVER', message: '宿主 ctx 未提供 webServer.register()', fix: '确认 DSH 版本支持 webServer 服务。' } }
  }

  const server = servers[0]
  const registered = []
  const failures = []
  for (const route of routes) {
    try {
      server.register(route)
      registered.push(route.path)
    } catch (error) {
      // Already-registered is the common collision; one bad path must not take
      // down the other five, so collect and keep going.
      failures.push({ path: route.path, message: String(error?.message || error) })
    }
  }

  if (!registered.length) {
    return {
      ok: false,
      registered: false,
      route: routes[0],
      failures,
      error: { code: 'ROUTE_REGISTER_FAILED', message: failures.map((item) => item.message).join('; ') || '未知错误', fix: '该路由可能已被注册；重启插件或检查是否重复装载。' },
    }
  }

  return { ok: true, registered: true, routes: registered, failures, path: ROUTE_PATH }
}

export default { register, handleRequest, createHandler, renderPage, renderMarkdown, listModules, listPlaybooks, ROUTE_PATH }
