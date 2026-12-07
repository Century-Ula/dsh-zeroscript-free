/**
 * ZeroScript-Free for DeepSeek Harness — browser client half.
 *
 * Shipped client plugins are pre-bundled into this exact
 * `window.__ModuleLoader__.load({ id, factory })` wrapper, so this file is
 * hand-written in that form: no JSX (plain `createElement`), no build step, and
 * every dependency resolved through the loader's frozen platform table
 * (`react` is part of it).
 *
 * Two seats are claimed:
 *   - `sidebar.panellist` — the sidebar glyph; the shell turns a click into
 *     `layout.selectPanel('<id>')`.
 *   - `main` (keyed)      — the central panel the shell then renders.
 *
 * The panel is a thin shell around the host route the server half registers
 * (`GET /zeroscript-free`): that page is fully self-contained HTML, so the
 * client half stays small and cannot drift from it. A plain link is kept
 * visible at all times as the fallback when the iframe cannot load.
 *
 * Every host API touch is optional: if `slots` is missing, or a slot rejects
 * the registration, this module registers nothing and stays silent instead of
 * throwing into the plugin loader.
 */
window.__ModuleLoader__.load({
  id: 'dsh-zeroscript-free',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const SLOT_ID = 'zeroscript-free'
    const ROUTE = '/zeroscript-free'
    const API = '/zeroscript-free/api'
    const NS = 'dsh-zeroscript-free'

    const CSS = `
.zs-panel{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px}
.zs-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.zs-title{font-size:14px;font-weight:600;margin:0}
.zs-sub{color:var(--dsw-alias-label-secondary);font-size:11.5px;margin:0}
.zs-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.zs-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-secondary)}
.zs-dot.ok{background:var(--dsw-alias-state-success-primary)}
.zs-dot.bad{background:var(--dsw-alias-state-error-primary)}
.zs-link{color:var(--dsw-alias-brand-primary);text-decoration:none}
.zs-link:hover{text-decoration:underline}
.zs-body{flex:1;min-height:0;display:flex;flex-direction:column}
.zs-frame{flex:1;min-height:0;width:100%;border:0;background:var(--dsw-alias-bg-base)}
.zs-note{padding:6px 14px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:11.5px;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.zs-glyph{display:flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:6px;color:currentColor}
`

    function Glyph() {
      return h(
        'span',
        { className: 'zs-glyph', title: 'ZeroScript-Free', 'aria-hidden': 'true' },
        h(
          'svg',
          { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', xmlns: 'http://www.w3.org/2000/svg' },
          h('path', {
            d: 'M5 4.5h9.5L19.5 9.5v10h-9L5 14.5z',
            stroke: 'currentColor',
            strokeWidth: 1.6,
            strokeLinejoin: 'round',
          }),
          h('path', { d: 'M14 4.5v5h5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round' }),
          h('path', { d: 'M8.6 13.4l2.2 2.2 4-4.4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        ),
      )
    }

    function Panel() {
      const [status, setStatus] = React.useState(null)
      const [failed, setFailed] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        fetch(`${API}/status`, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((payload) => {
            if (alive && payload && payload.ok) setStatus(payload.status)
          })
          .catch(() => {
            if (alive) setFailed(true)
          })
        return () => {
          alive = false
        }
      }, [])

      const python = status && status.python ? status.python : null
      const pythonReady = python ? python.ready : null
      const pythonDot = pythonReady === true ? 'ok' : pythonReady === false ? 'bad' : ''
      const pythonLabel = pythonReady === true ? 'Python 就绪' : pythonReady === false ? 'Python 未就绪' : 'Python 未知'
      const vendorVersion = status && status.vendor ? status.vendor.version : null
      const gateCount = status && status.gates ? status.gates.count : null

      return h(
        'div',
        { className: 'zs-panel' },
        h(
          'div',
          { className: 'zs-head' },
          h('h2', { className: 'zs-title' }, 'ZeroScript-Free'),
          h(
            'span',
            { className: 'zs-chip' },
            h('span', { className: `zs-dot ${pythonDot}` }),
            pythonLabel,
          ),
          vendorVersion ? h('span', { className: 'zs-chip' }, `vendor ${vendorVersion}`) : null,
          gateCount ? h('span', { className: 'zs-chip' }, `${gateCount} 门审计`) : null,
          h(
            'span',
            { style: { marginLeft: 'auto' } },
            h('a', { className: 'zs-link', href: ROUTE, target: '_blank', rel: 'noreferrer' }, '在新窗口打开'),
          ),
        ),
        h(
          'div',
          { className: 'zs-body' },
          h('iframe', {
            className: 'zs-frame',
            src: ROUTE,
            title: 'ZeroScript-Free 面板',
            onError: () => setFailed(true),
          }),
        ),
        failed
          ? h(
              'div',
              { className: 'zs-note' },
              '内嵌面板加载失败，',
              h('a', { className: 'zs-link', href: ROUTE, target: '_blank', rel: 'noreferrer' }, '请在新窗口打开'),
              '。',
            )
          : null,
        h(
          'div',
          { className: 'zs-note' },
          h('a', { className: 'zs-link', href: ROUTE, target: '_blank', rel: 'noreferrer' }, ROUTE),
          h('span', null, '60 门 Luau 审计 · 19 个模块 · 17 个 playbook'),
        ),
      )
    }

    const inject = ['slots']

    function apply(ctx) {
      try {
        if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function') return
      } catch {
        return
      }

      try {
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => {
            const style = document.createElement('style')
            style.dataset.plugin = NS
            style.textContent = CSS
            document.head.appendChild(style)
            return () => style.remove()
          }, 'zeroscript-free: panel styles')
        }
      } catch {
        /* styling is cosmetic — never block registration on it */
      }

      try {
        if (typeof ctx.slots.inject === 'function') {
          ctx.slots.inject('sidebar.panellist', () => {
            try {
              return ctx.slots.register({ name: 'sidebar.panellist', id: SLOT_ID, order: 41, label: 'ZeroScript' }, Glyph)
            } catch {
              return null
            }
          })
          ctx.slots.inject('main', () => {
            try {
              return ctx.slots.register({ name: 'main', key: SLOT_ID, label: 'ZeroScript' }, Panel)
            } catch {
              return null
            }
          })
        } else {
          ctx.slots.register({ name: 'sidebar.panellist', id: SLOT_ID, order: 41, label: 'ZeroScript' }, Glyph)
          ctx.slots.register({ name: 'main', key: SLOT_ID, label: 'ZeroScript' }, Panel)
        }
      } catch {
        /* a missing or already-claimed slot is not an error worth surfacing */
      }
    }

    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
