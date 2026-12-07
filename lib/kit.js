// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * lib/kit.js — thin client for `python/zs_kit.py`.
 *
 * The Python side guarantees exactly one line of JSON on stdout, so this file
 * only has to: spawn it safely (see lib/python.js), parse that line, and
 * normalise every possible failure into one shape:
 *
 *     { ok: false, error: { code, message, fix, domainCode? } }
 *
 * with `code` from the closed set PYTHON_MISSING | KIT_TIMEOUT | KIT_FAILED.
 * `domainCode` keeps the kit's own precise reason (MODULE_NOT_FOUND, ...) so a
 * tool can still say something specific instead of "kit failed".
 */

import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { runPython, resolvePython } from './python.js';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const KIT_PATH = path.join(PROJECT_ROOT, 'python', 'zs_kit.py');
export const VERSION_PATH = path.join(PROJECT_ROOT, 'vendor', 'VERSION.json');
export const VENDOR_ROOT = path.join(PROJECT_ROOT, 'vendor', 'zeroscript-free');

/** Where to send the operator when Python itself is the problem. */
const PYTHON_FIX =
  'Install Python 3 and verify `py -3 -c "import sys;print(sys.version)"` works in a ' +
  'terminal, or set `pythonPath` in the plugin config to the full path of python.exe.';

/**
 * Pull the JSON payload out of kit stdout.
 *
 * The kit prints exactly one line, but a warning printed by an imported module
 * (or a future debug print) must not turn a good audit into a parse failure, so
 * we scan from the last line backwards for the first object.
 */
export function parseKitStdout(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{')) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object') return { ok: true, value };
    } catch {
      // keep scanning: an earlier line may be the real payload
    }
  }
  return { ok: false, value: null, raw: lines.slice(-3).join(' | ').slice(0, 400) };
}

/**
 * Run the kit.
 *
 * @param {string[]} args       CLI arguments (never a shell string)
 * @param {object} [opts]
 * @param {string} [opts.stdin]
 * @param {object} [opts.config]
 * @param {number} [opts.timeoutMs]
 * @param {Function} [opts.runner]  injection seam: a `runPython`-shaped function.
 *   Production always uses the real one; tests use it to prove the failure
 *   mapping (PYTHON_MISSING / KIT_TIMEOUT / KIT_FAILED) without uninstalling
 *   Python from the machine.
 * @returns {Promise<{ok:true, data:any, ms:number, python:object}
 *                 | {ok:false, error:{code:string, message:string, fix:string, domainCode?:string}}>}
 */
export async function runKit(args, opts = {}) {
  const config = opts.config || {};
  const runner = typeof opts.runner === 'function' ? opts.runner : runPython;
  const run = await runner({
    script: KIT_PATH,
    args: Array.isArray(args) ? args : [],
    config,
    timeoutMs: opts.timeoutMs,
    stdin: typeof opts.stdin === 'string' ? opts.stdin : undefined,
  });

  if (!run.ok && run.error) {
    if (run.error.code === 'PYTHON_MISSING') {
      return {
        ok: false,
        error: {
          code: 'PYTHON_MISSING',
          message: `No usable Python 3 interpreter: ${run.error.message}`,
          fix: PYTHON_FIX,
        },
      };
    }
    if (run.error.code === 'TIMEOUT') {
      return {
        ok: false,
        error: {
          code: 'KIT_TIMEOUT',
          message: `zs_kit.py ${args.join(' ')} timed out after ${run.ms} ms (kernel killed it).`,
          fix:
            'Audit a smaller folder, or raise `runTimeoutMs` in the plugin config. ' +
            'A single 120-file directory audit normally finishes in a few seconds.',
        },
      };
    }
    // Fall through: a non-zero exit is also how the kit reports a *domain* error
    // (exit 2 + one JSON line on stdout), so stdout gets parsed before this is
    // called a failure.
  }

  const parsed = parseKitStdout(run.stdout);

  if (parsed.ok && parsed.value) {
    const data = parsed.value;
    if (data.ok === false) {
      const kitError = data.error || {};
      return {
        ok: false,
        error: {
          code: 'KIT_FAILED',
          domainCode: kitError.code || 'UNKNOWN',
          message: kitError.message || 'zs_kit.py reported a failure without a message.',
          fix: kitError.fix || 'Inspect the request arguments and retry.',
        },
      };
    }
    return { ok: true, data, ms: run.ms, python: run.python };
  }

  if (!run.ok && run.error) {
    return {
      ok: false,
      error: {
        code: 'KIT_FAILED',
        message: `zs_kit.py ${args.join(' ')} failed (${run.error.code}): ${run.error.message}`,
        fix:
          'Re-run `py -3 python/zs_kit.py version` from the plugin folder to see the raw ' +
          'error, then `node tools/sync-vendor.mjs` if the vendor tree looks damaged.',
      },
    };
  }

  return {
    ok: false,
    error: {
      code: 'KIT_FAILED',
      message: `zs_kit.py ${args.join(' ')} printed no JSON object. Tail: ${parsed.raw || '<empty>'}`,
      fix:
        'Run `py -3 python/zs_kit.py ' +
        (args[0] || 'version') +
        '` directly and inspect stderr; the kit must emit exactly one JSON line on stdout.',
    },
  };
}

// --------------------------------------------------------------- typed wrappers

/** The 60 gates. */
export function kitGates(opts) {
  return runKit(['gates'], opts);
}

/** Audit a file or a directory (the kit picks the mode from the path type). */
export function kitAuditPath(targetPath, { context, maxFiles, ...opts } = {}) {
  const args = ['audit', '--path', String(targetPath)];
  if (context) args.push('--context', String(context));
  if (Number.isFinite(Number(maxFiles)) && Number(maxFiles) > 0) {
    args.push('--max-files', String(Math.trunc(Number(maxFiles))));
  }
  return runKit(args, opts);
}

/** Audit inline source piped through stdin. */
export function kitAuditStdin(code, { context, filename, ...opts } = {}) {
  const args = ['audit', '--stdin'];
  if (context) args.push('--context', String(context));
  if (filename) args.push('--filename', String(filename));
  return runKit(args, { ...opts, stdin: String(code ?? '') });
}

/** 19 starter Luau modules (`action: 'list' | 'get'`). */
export function kitModules(action, name, opts) {
  const args = ['modules', action === 'get' ? 'get' : 'list'];
  if (args[1] === 'get' && name) args.push(String(name));
  return runKit(args, opts);
}

/** 17 playbook skills (`action: 'list' | 'get'`). */
export function kitSkills(action, id, opts) {
  const args = ['skills', action === 'get' ? 'get' : 'list'];
  if (args[1] === 'get' && id) args.push(String(id));
  return runKit(args, opts);
}

/** Playbook presets. */
export function kitPresets(opts) {
  return runKit(['presets'], opts);
}

/** Kit + vendor versions and the gate count. */
export function kitVersion(opts) {
  return runKit(['version'], opts);
}

/** Cheap Python liveness check that does not spawn the kit. */
export async function kitPython(config = {}) {
  const resolved = await resolvePython(config);
  if (!resolved.ok) {
    return { ok: false, error: { code: 'PYTHON_MISSING', message: resolved.message, fix: resolved.fix } };
  }
  return { ok: true, python: resolved.python };
}
