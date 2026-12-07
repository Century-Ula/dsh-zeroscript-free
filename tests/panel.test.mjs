// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Panel route tests — no Python, no host, no network.
 *
 * These tests exercise `lib/panel.js` in isolation with a fake `ctx` (records
 * whatever the route registration hands over) and a fake `api`. They must pass
 * even when the Python kit has never been built, so nothing here reaches into
 * `python/zs_kit.py` or starts a process.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  register,
  handleRequest,
  renderMarkdown,
  listModules,
  listPlaybooks,
  ROUTE_PATH,
  ROUTE_PATHS,
} from '../lib/panel.js'

/* ------------------------------------------------------------------ *
 * harness
 * ------------------------------------------------------------------ */

/** Minimal node IncomingMessage stand-in. */
function fakeRequest({ method = 'GET', url = ROUTE_PATH, body = '' } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = {}
  setImmediate(() => {
    if (body) req.emit('data', Buffer.from(String(body), 'utf8'))
    req.emit('end')
  })
  return req
}

/** Minimal node ServerResponse stand-in. */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
    },
    end(payload) {
      this.body = String(payload == null ? '' : payload)
    },
  }
}

/** Fake host ctx: collects whatever gets registered. */
function fakeCtx() {
  const routes = []
  return {
    routes,
    webServer: {
      register(route) {
        routes.push(route)
      },
    },
  }
}

/** Fake api with a healthy status payload. */
function healthyApi(overrides = {}) {
  return {
    status: () => ({
      python: { ready: true, version: '3.12.1', path: 'C:\\Python312\\python.exe' },
      vendor: { version: 'v1.9.2' },
      gates: { count: 60 },
    }),
    kit: {
      call: async () => {
        throw new Error('kit should not be called in this test')
      },
    },
    ...overrides,
  }
}

async function call(handler, { method = 'GET', url = ROUTE_PATH, body = '' } = {}) {
  const res = fakeResponse()
  await handler(fakeRequest({ method, url, body }), res)
  return res
}

function firstRoute(ctx) {
  assert.ok(ctx.routes.length > 0, 'a route should have been registered')
  return ctx.routes[0]
}

/* ------------------------------------------------------------------ *
 * registration
 * ------------------------------------------------------------------ */

test('register() mounts a route whose path is /zeroscript-free', () => {
  const ctx = fakeCtx()
  const result = register(ctx, healthyApi())

  assert.equal(result.ok, true)
  assert.equal(result.registered, true)

  const route = firstRoute(ctx)
  assert.equal(route.path, '/zeroscript-free')
  assert.equal(route.path, ROUTE_PATH)
  assert.equal(typeof route.handler, 'function')
  assert.ok(['exact', 'prefix'].includes(route.kind), 'route kind should be exact or prefix')
})

// Regression: a single `{ kind: 'prefix' }` route looked registered but the
// live host answered 404 for page and API alike, so the panel was unreachable
// while every unit test passed. Every path must now go in as an exact route.
test('register() mounts every panel path as an exact route, never a prefix', () => {
  const ctx = fakeCtx()
  const result = register(ctx, healthyApi())

  assert.equal(result.ok, true)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.routes.slice().sort(), ROUTE_PATHS.slice().sort())

  const paths = ctx.routes.map((route) => route.path)
  assert.deepEqual(paths.slice().sort(), ROUTE_PATHS.slice().sort())
  for (const route of ctx.routes) {
    assert.equal(route.kind, 'exact', `${route.path} must be registered as exact`)
    assert.equal(typeof route.handler, 'function')
  }
})

test('register() degrades instead of throwing when the host has no web server', () => {
  const result = register({}, healthyApi())
  assert.equal(result.ok, false)
  assert.equal(result.registered, false)
  assert.equal(result.error.code, 'NO_WEB_SERVER')
})

test('register() survives a web server that rejects the route', () => {
  const ctx = {
    webServer: {
      register() {
        throw new Error('duplicate route')
      },
    },
  }
  const result = register(ctx, healthyApi())
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'ROUTE_REGISTER_FAILED')
})

/* ------------------------------------------------------------------ *
 * the page itself
 * ------------------------------------------------------------------ */

test('GET /zeroscript-free answers 200 with the ZeroScript page', async () => {
  const ctx = fakeCtx()
  register(ctx, healthyApi())
  const res = await call(firstRoute(ctx).handler)

  assert.equal(res.statusCode, 200)
  assert.match(String(res.headers && res.headers['content-type']), /text\/html/)
  assert.match(res.body, /ZeroScript/)
  assert.match(res.body, /<!doctype html>/i)
  // status bar content came from api.status()
  assert.match(res.body, /60/)
  // self-contained: no external resources whatsoever
  assert.doesNotMatch(res.body, /<script[^>]+src=/i)
  assert.doesNotMatch(res.body, /<link[^>]+href=/i)
  assert.doesNotMatch(res.body, /https?:\/\/[^"')\s]+\.(?:js|css)/i)
  assert.doesNotMatch(res.body, /@import/i)
})

test('the page lists every vendored module and playbook', async () => {
  const ctx = fakeCtx()
  register(ctx, healthyApi())
  const res = await call(firstRoute(ctx).handler)

  const modules = listModules()
  const playbooks = listPlaybooks()
  assert.equal(modules.length, 19)
  assert.equal(playbooks.length, 17)
  for (const name of modules) assert.ok(res.body.includes(name), `module ${name} missing from page`)
  for (const name of playbooks) assert.ok(res.body.includes(name), `playbook ${name} missing from page`)
})

/* ------------------------------------------------------------------ *
 * degradation: status may throw, api may be missing
 * ------------------------------------------------------------------ */

test('a throwing api.status() still yields 200 and an explicit degraded notice', async () => {
  const ctx = fakeCtx()
  register(ctx, {
    status() {
      throw new Error('boom: python missing')
    },
  })
  const res = await call(firstRoute(ctx).handler)

  assert.equal(res.statusCode, 200)
  assert.match(res.body, /ZeroScript/)
  assert.match(res.body, /降级/)
  assert.match(res.body, /boom: python missing/)
})

test('a missing api entirely still renders the page', async () => {
  const ctx = fakeCtx()
  register(ctx, undefined)
  const res = await call(firstRoute(ctx).handler)

  assert.equal(res.statusCode, 200)
  assert.match(res.body, /ZeroScript/)
  assert.match(res.body, /降级/)
})

test('a garbage status payload degrades rather than crashing', async () => {
  const ctx = fakeCtx()
  register(ctx, { status: () => 'not json at all' })
  const res = await call(firstRoute(ctx).handler)

  assert.equal(res.statusCode, 200)
  assert.match(res.body, /降级/)
})

/* ------------------------------------------------------------------ *
 * path traversal
 * ------------------------------------------------------------------ */

test('a ../ resource name is refused and never reads outside vendor', async () => {
  const ctx = fakeCtx()
  register(ctx, healthyApi())
  const handler = firstRoute(ctx).handler

  const attempts = [
    '/zeroscript-free/api/module?name=..%2F..%2F..%2F..%2FWindows%2Fwin.ini',
    '/zeroscript-free/api/module?name=../../package.json',
    '/zeroscript-free/api/playbook?name=..%2F..%2Fpackage.json',
    '/zeroscript-free/api/module?name=' + encodeURIComponent('..\\..\\package.json'),
    '/zeroscript-free/api/module?name=AttackWindow%2F..%2Fpackage.json',
  ]

  for (const url of attempts) {
    const res = await call(handler, { url })
    assert.ok(
      res.statusCode === 400 || res.statusCode === 404,
      `${url} should be refused, got ${res.statusCode}`,
    )
    assert.doesNotMatch(res.body, /"source"\s*:/, `${url} must not return file content`)
    assert.doesNotMatch(res.body, /"name"\s*"/, `${url} must not leak a payload`)
  }
})

test('an audit path containing .. is refused with 400', async () => {
  const ctx = fakeCtx()
  register(ctx, healthyApi())
  const res = await call(firstRoute(ctx).handler, {
    method: 'POST',
    url: '/zeroscript-free/api/audit',
    body: JSON.stringify({ path: '../../etc/passwd' }),
  })

  assert.equal(res.statusCode, 400)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'PATH_TRAVERSAL')
  assert.ok(payload.error.fix, 'an error must carry a fix hint')
})

test('a whitelisted module name still resolves inside vendor', async () => {
  const ctx = fakeCtx()
  register(ctx, healthyApi())
  const res = await call(firstRoute(ctx).handler, {
    url: '/zeroscript-free/api/module?name=AttackWindow',
  })

  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.name, 'AttackWindow')
  assert.ok(payload.source.length > 0)
})

/* ------------------------------------------------------------------ *
 * kit is unavailable — the API must say so, not hang
 * ------------------------------------------------------------------ */

test('audit without a kit returns a structured KIT_UNAVAILABLE error', async () => {
  const ctx = fakeCtx()
  register(ctx, { status: () => ({}) })
  const res = await call(firstRoute(ctx).handler, {
    method: 'POST',
    url: '/zeroscript-free/api/audit',
    body: JSON.stringify({ path: 'C:\\my-game\\src' }),
  })

  assert.equal(res.statusCode, 503)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'KIT_UNAVAILABLE')
  assert.match(payload.error.message, /kit/i)
})

test('a kit call that returns findings is passed through as a table payload', async () => {
  const ctx = fakeCtx()
  register(ctx, {
    status: () => ({}),
    kit: {
      call: async (cmd) => {
        assert.equal(cmd, 'audit')
        return {
          ok: true,
          gateCount: 60,
          summary: { status: 'FAIL', total: 1, high: 1, medium: 0, low: 0 },
          findings: [
            { gate: 'G01', gate_name: 'Server authority', path: 'src/x.server.luau', line: 12, message: 'client controls damage', priority: 'high' },
          ],
        }
      },
    },
  })
  const res = await call(firstRoute(ctx).handler, {
    method: 'POST',
    url: '/zeroscript-free/api/audit',
    body: JSON.stringify({ path: 'C:\\my-game\\src' }),
  })

  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.findings.length, 1)
  assert.equal(payload.findings[0].gate, 'G01')
  assert.equal(payload.summary.status, 'FAIL')
})

/* ------------------------------------------------------------------ *
 * markdown rendering
 * ------------------------------------------------------------------ */

test('renderMarkdown escapes injected HTML', () => {
  const html = renderMarkdown('# Title\n\n<script>alert(1)</script>\n\n- item **bold** and `code`')
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /&lt;script&gt;/)
  assert.match(html, /<strong>bold<\/strong>/)
  assert.match(html, /<code>code<\/code>/)
})

test('a kit exposing only runKit(argv) is used through the argv adapter', async () => {
  const seen = []
  const ctx = fakeCtx()
  register(ctx, {
    status: () => ({}),
    kit: {
      async runKit(argv) {
        seen.push(argv)
        return { ok: true, data: { ok: true, gateCount: 60, summary: { status: 'PASS', total: 0 }, findings: [] } }
      },
    },
  })
  const res = await call(firstRoute(ctx).handler, {
    method: 'POST',
    url: '/zeroscript-free/api/audit',
    body: JSON.stringify({ path: 'C:\\my-game\\src' }),
  })

  assert.deepEqual(seen[0], ['audit', '--path', 'C:\\my-game\\src'])
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.gateCount, 60)
  assert.deepEqual(payload.findings, [])
})

test('a runKit failure is surfaced with its code, message and fix', async () => {
  const ctx = fakeCtx()
  register(ctx, {
    status: () => ({}),
    kit: {
      async runKit() {
        return {
          ok: false,
          error: { code: 'PYTHON_MISSING', message: 'No usable Python 3 interpreter', fix: 'Install Python 3.9+' },
        }
      },
    },
  })
  const res = await call(firstRoute(ctx).handler, {
    method: 'POST',
    url: '/zeroscript-free/api/audit',
    body: JSON.stringify({ path: 'C:\\my-game\\src' }),
  })

  assert.equal(res.statusCode, 400)
  const payload = JSON.parse(res.body)
  assert.equal(payload.error.code, 'PYTHON_MISSING')
  assert.match(payload.error.message, /No usable Python/)
  assert.ok(payload.error.fix)
})

test('handleRequest is directly callable with a plain request shape', async () => {
  const result = await handleRequest(healthyApi(), { method: 'GET', url: ROUTE_PATH })
  assert.equal(result.status, 200)
  assert.match(result.body, /ZeroScript/)
})
