// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * lib/python.js — locate a usable Python 3 interpreter and run scripts with it.
 *
 * Two rules drive this file:
 *
 *  1. Never build a command string. Paths on Windows routinely contain spaces
 *     and non-ASCII characters (`C:\Users\张三\AppData\...`), so every spawn goes
 *     through `execFile(command, [args...])` with an argument array. No `shell`,
 *     no quoting, no `cmd /c`.
 *  2. Never trust PATH to mean "a working Python 3". Every candidate is proven
 *     by actually running `import sys; print(sys.version)`; a `python` that turns
 *     out to be the Windows Store stub or Python 2 is skipped, not used.
 *
 * Resolution order (first one that verifies wins):
 *     config.pythonPath  ->  `py -3`  ->  `python3`  ->  `python`
 */

import { execFile } from 'node:child_process';

/** Prints the interpreter version; used as the liveness probe. */
export const PROBE_CODE = 'import sys; print(sys.version)';

/** Defaults; overridable through plugin config. */
export const PYTHON_DEFAULTS = Object.freeze({
  probeTimeoutMs: 15000,
  runTimeoutMs: 60000,
});

/** module-level cache so a warm session does not re-probe four times per call */
let cached = null;

/**
 * Build the ordered candidate list.
 *
 * A candidate is `{ command, args, label }` where `args` are the *interpreter*
 * arguments that must precede any script path (`py -3` needs `-3`).
 *
 * @param {object} [config]
 * @returns {Array<{command:string,args:string[],label:string}>}
 */
export function pythonCandidates(config = {}) {
  const seen = new Set();
  const list = [];

  const push = (command, args = [], label) => {
    if (typeof command !== 'string' || command.trim() === '') return;
    const cmd = command.trim();
    const key = `${cmd}\u0000${args.join(' ')}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ command: cmd, args: [...args], label: label || [cmd, ...args].join(' ') });
  };

  // 1. Explicit config wins — it is the operator's answer, even if odd.
  const configured = config?.pythonPath ?? config?.python;
  if (typeof configured === 'string' && configured.trim() !== '') {
    push(configured, [], `config.pythonPath (${configured.trim()})`);
  }

  // 2. The Windows launcher, then the POSIX names.
  push('py', ['-3'], 'py -3');
  push('python3', [], 'python3');
  push('python', [], 'python');

  return list;
}

/**
 * Run one probe and normalise the outcome.
 * @returns {Promise<{ok:boolean, version?:string, error?:object}>}
 */
function probeOnce(candidate, env, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      candidate.command,
      [...candidate.args, '-X', 'utf8', '-c', PROBE_CODE],
      { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const timedOut = err.killed === true || err.signal === 'SIGTERM';
          resolve({
            ok: false,
            error: {
              code: timedOut ? 'PROBE_TIMEOUT' : err.code === 'ENOENT' ? 'ENOENT' : 'PROBE_FAILED',
              message: timedOut
                ? `probe timed out after ${timeoutMs} ms`
                : String(stderr || err.message || '').trim().slice(0, 400),
            },
          });
          return;
        }
        const version = String(stdout || '').trim().split(/\r?\n/)[0] || '';
        // The Windows Store stub prints nothing useful; Python 2 says "2.x".
        if (!/^3\./.test(version)) {
          resolve({
            ok: false,
            error: {
              code: 'NOT_PYTHON3',
              message: version ? `reported "${version.slice(0, 120)}"` : 'printed no version',
            },
          });
          return;
        }
        resolve({ ok: true, version });
      },
    );
  });
}

/**
 * Environment for every Python process this plugin spawns.
 *
 * PYTHONDONTWRITEBYTECODE is not cosmetic: the vendored `zeroscript_kit` and
 * `skills_manager` are imported straight out of the read-only vendor tree, so a
 * normal import would scatter `__pycache__/*.pyc` into `vendor/zeroscript-free/`
 * and make `vendor/VERSION.json` (fileCount 61) disagree with the tree on disk.
 */
export function pythonEnv() {
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
}

/**
 * Resolve and verify an interpreter.
 *
 * @param {object} [config]
 * @param {{force?:boolean}} [opts]
 * @returns {Promise<{ok:true, python:{command:string,args:string[],version:string,label:string}, attempts:Array}
 *                 | {ok:false, code:'PYTHON_MISSING', message:string, fix:string, attempts:Array}>}
 */
export async function resolvePython(config = {}, opts = {}) {
  const pythonPath = typeof (config?.pythonPath ?? config?.python) === 'string'
    ? String(config.pythonPath ?? config.python).trim()
    : '';
  const timeoutMs = Number(config?.probeTimeoutMs) > 0
    ? Number(config.probeTimeoutMs)
    : PYTHON_DEFAULTS.probeTimeoutMs;

  if (!opts.force && cached && cached.pythonPath === pythonPath) {
    return cached.result;
  }

  const env = pythonEnv();
  const attempts = [];
  const candidates = pythonCandidates(config);

  for (const candidate of candidates) {
    const probe = await probeOnce(candidate, env, timeoutMs);
    if (probe.ok) {
      attempts.push({ label: candidate.label, ok: true, version: probe.version });
      const result = {
        ok: true,
        python: {
          command: candidate.command,
          args: candidate.args,
          version: probe.version,
          label: candidate.label,
        },
        attempts,
      };
      cached = { pythonPath, result };
      return result;
    }
    attempts.push({ label: candidate.label, ok: false, error: probe.error });
  }

  const result = {
    ok: false,
    code: 'PYTHON_MISSING',
    message:
      'No working Python 3 interpreter found. Tried: ' +
      candidates.map((c) => c.label).join(', ') +
      '.',
    fix:
      'Install Python 3 (https://www.python.org/downloads/) and make sure either ' +
      '`py -3` or `python3` runs in a normal terminal, then retry. If Python lives ' +
      'somewhere non-standard, set `pythonPath` in the dsh-zeroscript-free plugin ' +
      'config to the full path of python.exe.',
    attempts,
  };
  cached = { pythonPath, result };
  return result;
}

/** Drop the cached interpreter (tests, or after installing Python). */
export function resetPythonCache() {
  cached = null;
}

/**
 * Run a Python script with an argument array.
 *
 * @param {object} opts
 * @param {string} opts.script          absolute path to the .py file
 * @param {string[]} [opts.args]        script arguments
 * @param {object} [opts.config]        plugin config (pythonPath / timeouts)
 * @param {string} [opts.cwd]
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.stdin]         text piped to the child
 * @returns {Promise<{ok:boolean, python:object|null, stdout:string, stderr:string, ms:number,
 *                    exitCode?:number, error?:{code:string,message:string}}>}
 */
export async function runPython(opts = {}) {
  const started = Date.now();
  const config = opts.config || {};
  const resolved = await resolvePython(config);
  if (!resolved.ok) {
    return {
      ok: false,
      python: null,
      stdout: '',
      stderr: '',
      ms: Date.now() - started,
      error: { code: resolved.code, message: resolved.message },
    };
  }

  const { python } = resolved;
  const timeoutMs = Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs)
    : Number(config.runTimeoutMs) > 0
      ? Number(config.runTimeoutMs)
      : PYTHON_DEFAULTS.runTimeoutMs;
  const env = pythonEnv();
  const argv = [...python.args, '-X', 'utf8', opts.script, ...(Array.isArray(opts.args) ? opts.args : [])];

  return await new Promise((resolve) => {
    const child = execFile(
      python.command,
      argv,
      {
        env,
        cwd: opts.cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const ms = Date.now() - started;
        const out = String(stdout ?? '');
        const errText = String(stderr ?? '');
        if (err) {
          const timedOut = err.killed === true || err.signal === 'SIGTERM';
          resolve({
            ok: false,
            python,
            stdout: out,
            stderr: errText,
            ms,
            exitCode: typeof err.code === 'number' ? err.code : undefined,
            error: {
              code: timedOut ? 'TIMEOUT' : err.code === 'ENOENT' ? 'ENOENT' : 'EXIT',
              message: timedOut
                ? `python did not finish within ${timeoutMs} ms`
                : errText.trim().slice(0, 800) || err.message,
            },
          });
          return;
        }
        resolve({ ok: true, python, stdout: out, stderr: errText, ms, exitCode: 0 });
      },
    );

    if (typeof opts.stdin === 'string' && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.stdin, 'utf8');
    }
  });
}
