// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * ZeroScript Free for DeepSeek Harness — host half.
 *
 * The plugin contributes the vendored ZeroScript Free toolkit as four model-facing
 * `zs_*` tools. It never re-implements the toolkit: `python/zs_kit.py` imports the
 * pristine vendor tree (60 Luau gates, 19 starter modules, 17 playbooks) and this
 * file only shapes its answers.
 *
 * Design notes:
 *
 *  - Read-only by construction. ZeroScript Free bundled an app/server we are not
 *    shipping here, so nothing listens on a port and nothing writes into vendor/.
 *  - Every tool returns structured JSON, and every failure is a value
 *    `{ok:false, error:{code,message,fix}}` — never a thrown stack, so a broken
 *    Python install cannot poison a whole turn.
 *  - `zs_` prefix only. Registering `roblox_*`/`generate_*` here would shadow the
 *    real Studio tools when both plugins are installed.
 *  - The registration shape mirrors the dsh-roblox-blender plugin: tool
 *    definitions are `{name, description, parameters, output, execute}` handed to
 *    `ctx.tools.register()` inside `ctx.effect()`, so unloading disposes them.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as kit from './kit.js';
import * as python from './python.js';

/** Propagates the entry's cache-buster to lazily-imported siblings (dev reload). */
const CACHE_BUST = new URL(import.meta.url).search;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');

const TEXT = (text) => ({ type: 'text', text });

/** Config defaults. Everything here works with no config at all. */
const DEFAULTS = Object.freeze({
  maxFiles: 120,
  probeTimeoutMs: 15_000,
  runTimeoutMs: 60_000,
});

/**
 * Output projection for a tool whose result is a JSON document.
 *
 * `schema` describes the structured value (permissive on purpose: the payload
 * changes with the audit result) and `render` produces the text the model reads.
 */
const jsonOutput = (description) => ({
  schema: { type: 'object', additionalProperties: true, description },
  render(_args, value) {
    let body;
    try {
      body = JSON.stringify(value ?? null, null, 2);
    } catch {
      body = String(value);
    }
    return [TEXT(body)];
  },
});

const fail = (code, message, fix) => ({ ok: false, error: { code, message, fix } });

/** Normalise a kit result into a tool result. */
const fromKit = (result) =>
  result.ok ? { ok: true, ...result.data } : { ok: false, error: result.error };

/** Clamp a numeric option into a sane range. */
function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Merge user config with defaults. Never throws on nonsense config. */
export function normalizeConfig(config = {}) {
  const raw = config && typeof config === 'object' ? config : {};
  return {
    pythonPath: typeof raw.pythonPath === 'string' ? raw.pythonPath : undefined,
    maxFiles: clampInt(raw.maxFiles, 1, 500, DEFAULTS.maxFiles),
    probeTimeoutMs: clampInt(raw.probeTimeoutMs, 1_000, 120_000, DEFAULTS.probeTimeoutMs),
    runTimeoutMs: clampInt(raw.runTimeoutMs, 5_000, 600_000, DEFAULTS.runTimeoutMs),
  };
}

/** Read `vendor/VERSION.json`; returns `{error}` rather than throwing. */
export function readVendorVersion(versionPath = kit.VERSION_PATH) {
  try {
    const meta = JSON.parse(readFileSync(versionPath, 'utf8'));
    return {
      tag: meta.tag ?? null,
      asset: meta.asset ?? null,
      sha256: meta.sha256 ?? null,
      bytes: meta.bytes ?? null,
      fileCount: meta.fileCount ?? null,
      root: meta.root ?? null,
      zipEntries: meta.zipEntries ?? null,
      fetchedAt: meta.fetchedAt ?? null,
    };
  } catch (error) {
    return {
      error: {
        code: 'VERSION_UNREADABLE',
        message: `cannot read ${versionPath}: ${error?.message ?? error}`,
        fix: 'Run `node tools/sync-vendor.mjs` to restore vendor/zeroscript-free and vendor/VERSION.json.',
      },
    };
  }
}

/** Count files in a vendor subdirectory, or null when it is missing. */
function countFiles(dir, extension) {
  try {
    return readdirSync(dir).filter((name) => name.toLowerCase().endsWith(extension)).length;
  } catch {
    return null;
  }
}

/**
 * Build the four `zs_*` tool definitions.
 * @param {{config:object, log:Function, status:Function}} api
 */
export function createTools(api) {
  const { config, status } = api;
  const call = (kwargs) => ({ config, ...kwargs });

  const zsStatus = {
    name: 'zs_status',
    description:
      'Report whether the ZeroScript Free toolkit is usable right now: which Python 3 interpreter was found ' +
      '(and which candidates were rejected), the vendored ZeroScript release (tag, sha256, file count) and how ' +
      'many Luau audit gates are loaded. Call this first when a zs_ tool fails, and before claiming an audit ' +
      'gate number.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: jsonOutput('ZeroScript Free readiness: python interpreter, vendor release, gate count.'),
    async execute() {
      const [py, gates] = await Promise.all([kit.kitPython(config), kit.kitGates(call({}))]);
      const vendor = readVendorVersion();
      return {
        ok: py.ok && gates.ok && !vendor.error,
        python: py.ok
          ? { ok: true, command: py.python.command, args: py.python.args, version: py.python.version, label: py.python.label }
          : { ok: false, error: py.error },
        vendor,
        gates: gates.ok ? gates.data.gateCount : null,
        gatesError: gates.ok ? null : gates.error,
        modules: countFiles(path.join(kit.VENDOR_ROOT, 'luau_modules'), '.luau'),
        skills: countFiles(path.join(kit.VENDOR_ROOT, 'skills'), '.md'),
        kit: { path: kit.KIT_PATH, exists: existsSync(kit.KIT_PATH) },
        // `./bridge.js` publishes a live snapshot through `api.bridgeStatus`
        // when it attaches. Without it there is no bridge module at all, and
        // null then means exactly that — keep it explicit, never an empty {}.
        bridge: typeof api.bridgeStatus === 'function' ? api.bridgeStatus() : null,
      };
    },
  };

  const zsAuditLuau = {
    name: 'zs_audit_luau',
    description:
      'Run the 60-gate ZeroScript Free static audit over Luau source. Pass `path` (a .luau file or a directory; ' +
      'directories are capped at `maxFiles` files and the answer says explicitly whether files were left out) or ' +
      '`code` for inline source. Each finding carries a gate id, priority, file, line and a concrete fix, so this ' +
      'is the tool to call before shipping a Luau script or when the user asks why something is wrong.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute or workspace-relative .luau file, or a directory of Luau sources.',
        },
        code: { type: 'string', description: 'Inline Luau source to audit instead of a path.' },
        filename: {
          type: 'string',
          description: 'Filename used for inline code, e.g. "ShopService.server.luau". Affects file-level rules.',
        },
        context: {
          type: 'string',
          enum: ['server', 'client', 'shared', 'unknown', 'auto'],
          description: 'Where the code runs. `auto` infers it from the path suffix.',
        },
      },
      additionalProperties: false,
    },
    output: jsonOutput('ZeroScript Free audit result: findings, summary, and file-truncation fields.'),
    async execute(args = {}) {
      const { path: target, code, filename, context } = args;

      if (typeof code === 'string' && code.trim() !== '') {
        const result = await kit.kitAuditStdin(code, call({ context, filename }));
        if (!result.ok) return { ok: false, error: result.error };
        return {
          ok: true,
          ...result.data,
          target: { kind: 'inline', filename: result.data.filename ?? filename ?? null },
        };
      }

      if (typeof target !== 'string' || target.trim() === '') {
        return fail(
          'AUDIT_TARGET_REQUIRED',
          'zs_audit_luau needs either `path` (a .luau file or a directory) or `code` (inline Luau source).',
          'Pass one of them: {"path": "src/ServerScriptService"} or {"code": "-- your Luau here", "filename": "Main.luau"}.',
        );
      }

      const result = await kit.kitAuditPath(target, call({ context, maxFiles: config.maxFiles }));
      if (!result.ok) return { ok: false, error: result.error };

      const data = result.data;
      const payload = {
        ok: true,
        ...data,
        target: { kind: data.scope ?? 'file', path: data.root ?? target },
      };
      // Say it out loud when the answer is incomplete; silence here reads as
      // "the whole project is clean" when only the first N files were scanned.
      if (data.filesTruncated) {
        payload.note =
          `Only the first ${data.fileLimit} of ${data.eligibleFiles} eligible Luau files were audited. ` +
          'Re-run on a subfolder, or raise `maxFiles` in the plugin config, to cover the rest.';
      }
      return payload;
    },
  };

  const zsModules = {
    name: 'zs_modules',
    description:
      'List or fetch the 19 battle-tested starter Luau modules bundled with ZeroScript Free (object pooling, ' +
      'connection cleanup, rate limiting, springs, rig maps, …). Use action="list" to browse ids and action="get" ' +
      'to read one module as ready-to-adapt Luau source instead of writing that machinery from scratch.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get'], description: '"list" or "get".' },
        name: { type: 'string', description: 'Module id for action="get", e.g. "BoundedPool".' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: jsonOutput('ZeroScript Free starter Luau modules.'),
    async execute(args = {}) {
      const action = args.action === 'get' ? 'get' : 'list';
      if (action === 'get' && (typeof args.name !== 'string' || args.name.trim() === '')) {
        return fail(
          'MODULES_NAME_REQUIRED',
          'zs_modules with action="get" needs `name`.',
          'Call zs_modules with {"action":"list"} first, then pass one of the returned ids, e.g. {"action":"get","name":"BoundedPool"}.',
        );
      }
      return fromKit(await kit.kitModules(action, args.name, call({})));
    },
  };

  const zsPlaybooks = {
    name: 'zs_playbooks',
    description:
      'List, read or browse presets of the 17 ZeroScript Free playbooks (UI craftsmanship, combat feel, ' +
      'performance optimisation, anti-slop style rules, …). Use action="list" to browse ids, action="get" to load ' +
      'one playbook\'s full guidance before writing Roblox code, and action="presets" for ready-made skill bundles.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'presets'], description: '"list", "get" or "presets".' },
        id: { type: 'string', description: 'Playbook id for action="get", e.g. "ui-craftsmanship".' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: jsonOutput('ZeroScript Free playbooks and presets.'),
    async execute(args = {}) {
      const action = ['get', 'presets'].includes(args.action) ? args.action : 'list';
      if (action === 'presets') return fromKit(await kit.kitPresets(call({})));

      if (action === 'get') {
        if (typeof args.id !== 'string' || args.id.trim() === '') {
          return fail(
            'PLAYBOOK_ID_REQUIRED',
            'zs_playbooks with action="get" needs `id`.',
            'Call zs_playbooks with {"action":"list"} first, then pass one of the returned ids, e.g. {"action":"get","id":"ui-craftsmanship"}.',
          );
        }
        return fromKit(await kit.kitSkills('get', args.id, call({})));
      }

      return fromKit(await kit.kitSkills('list', undefined, call({})));
    },
  };

  // `status` is intentionally unused here but kept in the api so the panel and
  // bridge modules can share one snapshot implementation.
  void status;

  return [zsStatus, zsAuditLuau, zsModules, zsPlaybooks];
}

/**
 * Lazily attach the optional halves of the plugin.
 *
 * `./panel.js` (exported `register(ctx, api)`) and `./bridge.js` (exported
 * `attach(ctx, api)`) are shipped by later work on this plugin. Probing with
 * existsSync + dynamic import keeps this file stable: adding either file needs
 * no edit here, and a missing or broken one is skipped instead of failing load.
 *
 * @returns {Promise<Array<Function>>} disposers
 */
export async function attachOptional(ctx, api, log = () => {}, logError = () => {}) {
  const disposers = [];
  const modules = [
    { file: 'panel.js', hook: 'register', label: 'panel' },
    { file: 'bridge.js', hook: 'attach', label: 'bridge' },
  ];

  for (const { file, hook, label } of modules) {
    const target = path.join(HERE, file);
    if (!existsSync(target)) continue;
    try {
      const mod = await import(`./${file}${CACHE_BUST}`);
      const fn = mod?.[hook] ?? mod?.default?.[hook] ?? null;
      if (typeof fn !== 'function') {
        logError(`${label}: ${file} exists but exports no ${hook}(); skipped`);
        continue;
      }
      const dispose = await fn(ctx, api);
      // A hook may "succeed" by returning a result object that reports its own
      // failure (panel.js does: {ok:false,error:{code,message}}). Surfacing it
      // here is the difference between a silent 404 and a visible log line.
      if (dispose && typeof dispose === 'object' && dispose.ok === false) {
        logError(
          `${label}: ${file} reported ${dispose.error?.code ?? 'FAILED'} — ${dispose.error?.message ?? 'no message'}`,
        );
        continue;
      }
      if (typeof dispose === 'function') disposers.push(dispose);
      log(`${label}: attached via ${file}`);
    } catch (error) {
      logError(`${label}: ${file} failed to attach: ${error?.message ?? error}`);
    }
  }

  return disposers;
}

export const name = 'zeroscript-free';

/** `tools` registers the zs_* capabilities; `webServer` is for the later panel. */
export const inject = ['tools', 'webServer'];

export async function apply(ctx, config = {}) {
  const options = normalizeConfig(config);

  const log = (message) => {
    try {
      ctx?.logger?.info?.(`zeroscript-free: ${message}`);
    } catch {
      /* logging must never break the plugin */
    }
  };
  const logError = (message) => {
    try {
      ctx?.logger?.warn?.(`zeroscript-free: ${message}`);
    } catch {
      /* ignore */
    }
  };

  const status = async () => {
    const [py, gates] = await Promise.all([kit.kitPython(options), kit.kitGates({ config: options })]);
    return {
      ok: py.ok && gates.ok,
      python: py.ok ? py.python : py.error,
      vendor: readVendorVersion(),
      gates: gates.ok ? gates.data.gateCount : null,
      vendorRoot: kit.VENDOR_ROOT,
      bridge: null,
    };
  };

  /** Shared surface handed to the optional panel/bridge modules. */
  const api = {
    python, // namespace: resolvePython / runPython
    kit, // namespace: runKit / kit* wrappers
    config: options,
    log,
    status,
  };

  const definitions = createTools(api);

  if (!ctx?.tools || typeof ctx.tools.register !== 'function') {
    logError('ctx.tools is unavailable; no zs_* tool was registered');
    return;
  }

  const extraDisposers = await attachOptional(ctx, api, log, logError);

  ctx.effect(() => {
    const disposers = [];
    for (const definition of definitions) {
      try {
        const dispose = ctx.tools.register(definition);
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) {
        logError(`could not register ${definition.name}: ${error?.message ?? error}`);
      }
    }
    log(`registered ${disposers.length}/${definitions.length} zs_* tool(s)`);
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* already disposed */
        }
      }
      for (const dispose of extraDisposers) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
    };
  }, 'zeroscript-free: zs_* tools');
}

/** Exposed for tests and for the panel: the raw plugin root. */
export const pluginRoot = PLUGIN_ROOT;
