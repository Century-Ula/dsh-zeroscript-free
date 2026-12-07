// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * lib/bridge.js — the Roblox Studio side of dsh-zeroscript-free.
 *
 * `vendor/zeroscript-free/bridge.py` is a long-running local WebSocket server
 * (`ws://127.0.0.1:17613`) that fronts the Roblox Studio MCP connection and the
 * vendored ZeroScript toolkit. This module is the DeepSeek Harness half of that
 * channel: two tools (`zs_bridge`, `zs_studio_call`) plus a live `bridge` field
 * on the plugin status.
 *
 * Three rules shape the implementation:
 *
 *  1. **Attach before launch.** A bridge may already be running because the user
 *     launched `start.bat`, the desktop app (`app.py`) or a previous plugin
 *     session. We probe first and only spawn our own child when nothing answers,
 *     so `zs_bridge{action:'start'}` is idempotent.
 *  2. **Never kill what we did not start.** `owned` is the whole safety story:
 *     `stop` only ever terminates the child process this module spawned. A
 *     bridge owned by the user's terminal is reported, never touched.
 *  3. **No shell.** Every spawn is `execFile(command, [args...])`; the python
 *     interpreter and `bridge.py` path travel as an argument array because
 *     Windows paths routinely contain spaces and non-ASCII characters.
 *
 * The module is loaded by `lib/index.js:attachOptional()` (it probes for this
 * file, imports it and calls `attach(ctx, api)`), so nothing here may throw at
 * import time and `attach` must degrade instead of failing the plugin.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { connect } from './ws-client.js';
import { VENDOR_ROOT } from './kit.js';
import { resolvePython, pythonEnv } from './python.js';

/** The vendored server script. */
export const BRIDGE_SCRIPT = path.join(VENDOR_ROOT, 'bridge.py');

/** Fallback port; `bridge.py:82` reads the same default from `ZS_BRIDGE_PORT`. */
export const DEFAULT_PORT = 17613;

/** Default timeouts, milliseconds. `bridgeTimeoutMs` in plugin config overrides. */
export const BRIDGE_DEFAULTS = Object.freeze({
  timeoutMs: 8_000,
  startTimeoutMs: 15_000,
});

const ENV_PORT = 'ZS_BRIDGE_PORT';

/** Keep the last N bytes of a child's output for error messages. */
function createTail(limit = 8_192) {
  let text = '';
  return {
    push(chunk) {
      text = (text + String(chunk)).slice(-limit);
    },
    read() {
      return text.trim();
    },
  };
}

/** Clamp a numeric option; `undefined`/nonsense falls back to `fallback`. */
function num(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Resolve the bridge endpoint/timeouts from plugin config.
 *
 * `lib/index.js:normalizeConfig()` keeps only pythonPath/maxFiles/
 * probeTimeoutMs/runTimeoutMs, so at runtime the bridge keys fall back to the
 * environment and the defaults below; the keys are still honoured when the
 * module is unit-tested with a hand-built `api.config`, and when `index.js`
 * later learns to pass them through.
 *
 * @param {object} [config]
 * @returns {{host:string, port:number, url:string, timeoutMs:number,
 *            startTimeoutMs:number, statusTimeoutMs:number, scriptPath:string}}
 */
export function resolveBridgeConfig(config = {}) {
  const raw = config && typeof config === 'object' ? config : {};
  const envPort = typeof process.env?.[ENV_PORT] === 'string' ? Number(process.env[ENV_PORT]) : NaN;
  const port = num(raw.bridgePort ?? (Number.isFinite(envPort) ? envPort : undefined), 1, 65_535, DEFAULT_PORT);
  const host =
    typeof raw.bridgeHost === 'string' && raw.bridgeHost.trim() !== ''
      ? raw.bridgeHost.trim()
      : '127.0.0.1';
  const timeoutMs = num(raw.bridgeTimeoutMs, 20, 600_000, BRIDGE_DEFAULTS.timeoutMs);
  const startTimeoutMs = num(raw.bridgeStartTimeoutMs, 100, 600_000, BRIDGE_DEFAULTS.startTimeoutMs);
  const scriptPath =
    typeof raw.bridgeScript === 'string' && raw.bridgeScript.trim() !== ''
      ? path.resolve(raw.bridgeScript.trim())
      : BRIDGE_SCRIPT;

  return {
    host,
    port,
    url: `ws://${host}:${port}`,
    timeoutMs,
    startTimeoutMs,
    scriptPath,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

/**
 * Build the bridge controller for one plugin instance.
 *
 * Exported separately from `attach()` so the lifecycle can be exercised without
 * a Cordis context (the tools are plain definitions either way).
 *
 * @param {ReturnType<typeof resolveBridgeConfig>} settings
 * @param {{log?:Function, logError?:Function, pythonResolver?:Function, spawner?:Function}} [deps]
 */
export function createBridge(settings, deps = {}) {
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const logError = typeof deps.logError === 'function' ? deps.logError : log;
  const pythonResolver = typeof deps.pythonResolver === 'function' ? deps.pythonResolver : resolvePython;
  const spawner = typeof deps.spawner === 'function' ? deps.spawner : execFile;

  const state = {
    owned: false,
    child: null,
    pid: null,
    tail: null,
    reachable: false,
    lastError: null,
    lastProbeMs: null,
    disposed: false,
  };

  /** The `bridge` object surfaced by `api.status()` and the tools. */
  function snapshot() {
    return {
      reachable: state.reachable,
      owned: state.owned,
      pid: state.pid,
      port: settings.port,
      url: settings.url,
      lastError: state.lastError,
    };
  }

  /**
   * One probe = TCP connect + handshake + `ping`/`pong`.
   * Never throws; a failure is `{ok:false, error:{code,message}}`.
   */
  async function probe() {
    const started = Date.now();
    const timeoutMs = Math.min(settings.timeoutMs, 2_000);
    try {
      const client = await connect(settings.url, { timeoutMs });
      try {
        const reply = await client.request({ type: 'ping' }, { timeoutMs });
        state.reachable = true;
        state.lastError = null;
        state.lastProbeMs = Date.now() - started;
        return { ok: true, ms: state.lastProbeMs, reply };
      } finally {
        client.close();
      }
    } catch (error) {
      state.reachable = false;
      state.lastProbeMs = Date.now() - started;
      state.lastError = {
        code: error?.code ?? 'BRIDGE_UNREACHABLE',
        message: String(error?.message ?? error),
      };
      return { ok: false, ms: state.lastProbeMs, error: state.lastError };
    }
  }

  /** Poll `probe()` until it answers or the deadline passes. */
  async function waitReachable(deadlineMs) {
    const until = Date.now() + deadlineMs;
    let last = null;
    for (;;) {
      last = await probe();
      if (last.ok) return last;
      if (Date.now() + 250 > until) return last;
      await sleep(250);
    }
  }

  /**
   * Terminate the child this module spawned (and only that child).
   *
   * `taskkill /T` on Windows because `bridge.py` owns MCP server subprocesses;
   * killing just the python process would orphan them and leave StudioMCP
   * holding the 13469 port.
   */
  async function killOwned() {
    const child = state.child;
    const pid = state.pid;
    if (!child || !pid) return false;
    if (child.exitCode !== null && child.exitCode !== undefined) return true;

    const exited = new Promise((resolve) => {
      let done = false;
      child.once('exit', () => {
        done = true;
        resolve(true);
      });
      setTimeout(() => {
        if (!done) resolve(false);
      }, 4_000).unref?.();
    });

    try {
      if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
      } else {
        child.kill('SIGTERM');
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }, 1_500).unref?.();
      }
    } catch (error) {
      logError(`could not stop bridge.py (pid ${pid}): ${error?.message ?? error}`);
    }

    const ok = await exited;
    return ok;
  }

  /**
   * `zs_bridge{action:'start'}`: attach if possible, launch only if nobody is
   * listening. Returns a plain object; never throws.
   */
  async function start() {
    if (state.disposed) {
      return { ok: false, error: { code: 'DISPOSED', message: 'the bridge controller was disposed' } };
    }

    // 1. Already there (start.bat, app.py, or an earlier session of this plugin).
    if ((await probe()).ok) {
      return { ok: true, action: 'start', started: false, alreadyRunning: true, ...snapshot() };
    }

    // 2. Our own child is still booting — wait for it instead of spawning twice.
    if (state.child) {
      const waited = await waitReachable(settings.startTimeoutMs);
      if (waited.ok) return { ok: true, action: 'start', started: false, alreadyRunning: true, ...snapshot() };
      return {
        ok: false,
        action: 'start',
        error: {
          code: 'BRIDGE_START_FAILED',
          message: `bridge.py is running (pid ${state.pid}) but did not answer on ${settings.url}.`,
          cause: waited.error,
          log: state.tail?.read() || null,
        },
        ...snapshot(),
      };
    }

    // 3. Nothing listening: prove before spawning, so the failure is precise.
    if (!existsSync(settings.scriptPath)) {
      return {
        ok: false,
        action: 'start',
        error: {
          code: 'BRIDGE_SCRIPT_MISSING',
          message: `bridge.py not found at ${settings.scriptPath}`,
          fix: 'Run `node tools/sync-vendor.mjs` to restore vendor/zeroscript-free.',
        },
        ...snapshot(),
      };
    }

    const python = await pythonResolver();
    if (!python.ok) {
      return {
        ok: false,
        action: 'start',
        error: {
          code: python.code ?? 'PYTHON_MISSING',
          message: python.message,
          fix: python.fix,
        },
        ...snapshot(),
      };
    }

    // 4. Launch. Argument array only — this path contains spaces on Windows.
    const tail = createTail();
    let child;
    try {
      child = spawner(
        python.python.command,
        [...python.python.args, '-X', 'utf8', settings.scriptPath],
        {
          cwd: VENDOR_ROOT,
          env: { ...pythonEnv(), [ENV_PORT]: String(settings.port) },
          windowsHide: true,
        },
      );
    } catch (error) {
      state.lastError = { code: 'BRIDGE_SPAWN_FAILED', message: String(error?.message ?? error) };
      return { ok: false, action: 'start', error: { ...state.lastError }, ...snapshot() };
    }

    state.child = child;
    state.pid = child.pid ?? null;
    state.tail = tail;
    state.owned = true;

    child.stdout?.on('data', (chunk) => tail.push(chunk));
    child.stderr?.on('data', (chunk) => tail.push(chunk));
    child.on('error', (error) => {
      tail.push(`spawn error: ${error?.message ?? error}`);
    });
    child.on('exit', (code, signal) => {
      const wasOurs = state.child === child;
      if (wasOurs) {
        state.child = null;
        state.owned = false;
        state.pid = null;
      }
      const text = tail.read();
      if (state.reachable || wasOurs) {
        state.lastError = {
          code: 'BRIDGE_EXITED',
          message: `bridge.py exited (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})`,
          log: text || null,
        };
      }
      if (!state.disposed) log(`bridge.py exited (code ${code ?? signal ?? '?'})`);
    });

    // 5. Wait for the socket, bounded by bridgeStartTimeoutMs.
    const ready = await waitReachable(settings.startTimeoutMs);
    if (!ready.ok) {
      const logText = tail.read();
      await killOwned();
      state.lastError = {
        code: 'BRIDGE_START_FAILED',
        message: `bridge.py did not start listening on ${settings.url} within ${settings.startTimeoutMs} ms`,
        cause: ready.error,
        log: logText || null,
      };
      logError(state.lastError.message);
      return { ok: false, action: 'start', error: { ...state.lastError }, ...snapshot() };
    }

    log(`bridge.py started (pid ${state.pid}) on ${settings.url}`);
    return { ok: true, action: 'start', started: true, alreadyRunning: false, ...snapshot() };
  }

  /**
   * `zs_bridge{action:'stop'}`: stop our own child; refuse to touch anything
   * that was already running when this plugin loaded.
   */
  async function stop() {
    if (!state.owned || !state.child) {
      const info = await probe();
      return {
        ok: true,
        action: 'stop',
        stopped: false,
        reason: 'NOT_OWNED',
        message:
          'Nothing to stop: this plugin did not launch the bridge. An instance started by ' +
          'start.bat / the desktop app is left alone on purpose.',
        stillReachable: info.ok,
        ...snapshot(),
      };
    }

    const pid = state.pid;
    const stopped = await killOwned();
    state.child = null;
    state.owned = false;
    state.pid = null;

    // Give the socket a beat to disappear, then report the truth.
    for (let i = 0; i < 6; i += 1) {
      if (!(await probe()).ok) break;
      await sleep(200);
    }
    state.reachable = false;
    // The exit we just caused is not an error worth reporting as `lastError`.
    state.lastError = null;

    return {
      ok: true,
      action: 'stop',
      stopped,
      pid,
      message: stopped
        ? `stopped the bridge.py this plugin started (pid ${pid})`
        : `sent a stop to pid ${pid}; it had already exited`,
      ...snapshot(),
    };
  }

  /** `zs_bridge{action:'status'}`: one probe plus the ownership facts. */
  async function status() {
    const info = await probe();
    return { ok: true, action: 'status', reply: info.ok ? info.reply : null, error: info.ok ? null : info.error, ...snapshot() };
  }

  /**
   * `zs_studio_call`: forward one `call_tool` frame to bridge.py.
   * A connection failure means "not started" and says so instead of guessing.
   */
  async function studioCall(toolName, args) {
    const frame = {
      type: 'call_tool',
      name: toolName,
      arguments: args,
      // bridge.py reads this in milliseconds and bounds the tool execution with it.
      timeout: settings.timeoutMs,
    };

    let client;
    try {
      client = await connect(settings.url, { timeoutMs: settings.timeoutMs });
    } catch (error) {
      state.reachable = false;
      state.lastError = { code: error?.code ?? 'BRIDGE_UNREACHABLE', message: String(error?.message ?? error) };
      return {
        ok: false,
        tool: toolName,
        error: {
          code: 'BRIDGE_UNREACHABLE',
          message: `cannot reach the ZeroScript bridge at ${settings.url}: ${state.lastError.message}`,
          fix: "Call zs_bridge{action:'start'} first (or launch start.bat), then retry this call.",
          cause: state.lastError,
        },
        bridge: snapshot(),
      };
    }

    state.reachable = true;
    state.lastError = null;
    try {
      const reply = await client.request(frame, { timeoutMs: settings.timeoutMs });
      return { ok: true, tool: toolName, result: reply, bridge: snapshot() };
    } catch (error) {
      const timedOut = error?.code === 'TIMEOUT';
      return {
        ok: false,
        tool: toolName,
        error: {
          code: timedOut ? 'BRIDGE_TIMEOUT' : 'BRIDGE_CALL_FAILED',
          message: String(error?.message ?? error),
          fix: timedOut
            ? `No answer within ${settings.timeoutMs} ms. Very long Studio operations need a larger ` +
              'bridgeTimeoutMs in the plugin config.'
            : 'The bridge closed the socket mid-call. Retry, or zs_bridge{action:"status"} first.',
        },
        bridge: snapshot(),
      };
    } finally {
      client.close();
    }
  }

  return { settings, state, snapshot, probe, start, stop, status, studioCall, killOwned };
}

const TEXT = (text) => ({ type: 'text', text });

/** Output projection mirrored from lib/index.js: strings pass through verbatim. */
function jsonOutput(description) {
  return {
    schema: { type: 'object', additionalProperties: true, description },
    render(_args, value) {
      if (typeof value === 'string') return [TEXT(value)];
      try {
        return [TEXT(JSON.stringify(value ?? null, null, 2))];
      } catch {
        return [TEXT(String(value))];
      }
    },
  };
}

/**
 * The two tool definitions. `execute` returns a JSON *string* because that is
 * the shape the host accepts for a textual payload.
 */
export function bridgeTools(bridge) {
  const zsBridge = {
    name: 'zs_bridge',
    description:
      'Control the local ZeroScript bridge (ws://127.0.0.1:17613) that connects this plugin to Roblox Studio. ' +
      'action:"start" attaches to an already-running bridge or launches one if nothing answers (idempotent); ' +
      'action:"stop" only stops a bridge THIS plugin started and never kills an instance launched by start.bat or ' +
      'the desktop app; action:"status" reports reachable/owned/pid/port plus the last error. Call this before ' +
      'zs_studio_call when a Studio tool fails to connect.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop', 'status'],
          description: 'start = attach or launch, stop = stop only our own child, status = probe and report.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: jsonOutput('ZeroScript bridge state: reachable, owned, pid, port, lastError.'),
    async execute(args = {}) {
      const action = typeof args.action === 'string' ? args.action.trim() : '';
      if (action === 'start') return JSON.stringify(await bridge.start());
      if (action === 'stop') return JSON.stringify(await bridge.stop());
      if (action === 'status') return JSON.stringify(await bridge.status());
      return JSON.stringify({
        ok: false,
        error: {
          code: 'BAD_ACTION',
          message: `unknown action ${JSON.stringify(args.action ?? null)}; expected start | stop | status`,
        },
      });
    },
  };

  const zsStudioCall = {
    name: 'zs_studio_call',
    description:
      'Call one Roblox Studio MCP tool through the local ZeroScript bridge and return the Studio result verbatim. ' +
      'Pass `tool` exactly as Studio names it (e.g. "execute_luau", "inspect_instance") and `arguments` as the ' +
      'tool argument object. This is the execution channel for build/verify/publish work in Studio; if it reports ' +
      'BRIDGE_UNREACHABLE, call zs_bridge{action:"start"} first. The default timeout is 8s per call.',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Studio MCP tool name, e.g. "execute_luau".' },
        arguments: {
          type: 'object',
          additionalProperties: true,
          description: 'Argument object forwarded unchanged to the Studio MCP tool.',
        },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    output: jsonOutput('Studio MCP reply: the raw result frame, plus bridge reachability.'),
    async execute(args = {}) {
      const tool = typeof args.tool === 'string' ? args.tool.trim() : '';
      if (tool === '') {
        return JSON.stringify({
          ok: false,
          error: {
            code: 'BAD_ARGUMENT',
            message: '`tool` must be a non-empty Studio MCP tool name.',
            fix: 'Call zs_studio_call with {"tool": "execute_luau", "arguments": {...}}.',
          },
        });
      }
      const callArgs = args.arguments ?? {};
      if (typeof callArgs !== 'object' || Array.isArray(callArgs)) {
        return JSON.stringify({
          ok: false,
          tool,
          error: { code: 'BAD_ARGUMENT', message: '`arguments` must be a JSON object.' },
        });
      }
      return JSON.stringify(await bridge.studioCall(tool, callArgs));
    },
  };

  return [zsBridge, zsStudioCall];
}

/**
 * Entry point probed by `lib/index.js:attachOptional()`.
 *
 * @param {object} ctx  Cordis context; only `ctx.tools.register` is required.
 * @param {{config?:object, log?:Function, logError?:Function, status?:Function}} api
 * @returns {Promise<Function>} disposer
 */
export async function attach(ctx, api = {}) {
  const log = typeof api.log === 'function' ? api.log : () => {};
  const logError = typeof api.logError === 'function' ? api.logError : log;

  const settings = resolveBridgeConfig(api.config ?? {});
  const bridge = createBridge(settings, { log, logError });

  // `zs_status` reads this slot (lib/index.js), so its `bridge` field is a live
  // snapshot instead of the hard-coded null that shipped before this module
  // existed. Set before the tools register, so a first call already sees it.
  api.bridgeStatus = () => bridge.snapshot();

  const disposers = [];
  const register = ctx?.tools?.register;
  if (typeof register !== 'function') {
    logError('ctx.tools is unavailable; zs_bridge / zs_studio_call were not registered');
  } else {
    for (const definition of bridgeTools(bridge)) {
      try {
        const dispose = register.call(ctx.tools, definition);
        if (typeof dispose === 'function') disposers.push(dispose);
        log(`registered ${definition.name} (bridge ${settings.url})`);
      } catch (error) {
        logError(`could not register ${definition.name}: ${error?.message ?? error}`);
      }
    }
  }

  // Make `zs_status`'s `bridge` field live instead of the hard-coded null that
  // `lib/index.js:371` ships. `api` is shared, so replacing the function is
  // enough — no need to edit index.js.
  const previousStatus = typeof api.status === 'function' ? api.status : null;
  const baseStatus = previousStatus ?? (() => ({ ok: false }));
  const statusWithBridge = async (...args) => {
    let base;
    try {
      base = await baseStatus.apply(api, args);
    } catch (error) {
      base = { ok: false, error: { code: 'STATUS_FAILED', message: String(error?.message ?? error) } };
    }
    await bridge.probe().catch(() => {});
    const live = bridge.snapshot();
    const view = typeof base === 'object' && base !== null ? { ...base } : { ok: false, value: base };
    view.bridge = live;
    return view;
  };
  api.status = statusWithBridge;

  return async function dispose() {
    bridge.state.disposed = true;
    for (const disposeTool of disposers) {
      try {
        disposeTool();
      } catch {
        /* already gone */
      }
    }
    // Deliberately does NOT kill a bridge this plugin launched: the same
    // process serves the browser extension, and a plugin reload is not a
    // request to drop Studio. `zs_bridge{action:'stop'}` is the explicit stop.
    log('detached from the ZeroScript bridge (process left running on purpose)');
  };
}
