// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Tests for the Python bridge: lib/python.js + lib/kit.js + python/zs_kit.py.
 *
 * These exercise the real interpreter on this machine (no mocking of Python),
 * because the whole point of the bridge is that the vendored toolkit actually
 * imports and the CLI contract — ONE line of JSON on stdout — actually holds.
 *
 * The only injected seam is `runKit({runner})`, used to prove the three failure
 * mappings without uninstalling Python; the real PYTHON_MISSING path is proven
 * separately by re-resolving inside a child process with an empty PATH.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  PROJECT_ROOT,
  KIT_PATH,
  parseKitStdout,
  runKit,
  kitGates,
  kitAuditPath,
  kitAuditStdin,
  kitVersion,
} from '../lib/kit.js';
import { pythonCandidates, resolvePython, PROBE_CODE } from '../lib/python.js';

const FIXTURE_DIR = path.join(PROJECT_ROOT, 'tests', 'fixture');
const FIXTURE_FILE = path.join(FIXTURE_DIR, 'bad.luau');

test('gates: the kit exposes exactly 60 machine-checkable Luau gates', async () => {
  const result = await kitGates({ config: {} });
  assert.equal(result.ok, true, `gates failed: ${JSON.stringify(result.error ?? {})}`);
  assert.equal(result.data.gateCount, 60);
  assert.equal(result.data.gates.length, 60);

  const ids = result.data.gates.map((gate) => gate.id);
  assert.equal(new Set(ids).size, 60, 'gate ids must be unique');
  for (const gate of result.data.gates) {
    assert.match(gate.id, /^G\d{2}$/, `bad gate id: ${gate.id}`);
    assert.equal(typeof gate.name, 'string');
    assert.ok(gate.name.length > 0, `gate ${gate.id} has no name`);
    assert.equal(typeof gate.description, 'string');
  }
  // Sorted output is part of the contract the tools rely on.
  assert.deepEqual(ids, [...ids].sort());
  assert.equal(ids[0], 'G01');
});

test('audit: the fixture produces >= 3 findings, each with gate/priority/line/advice', async () => {
  const result = await kitAuditPath(FIXTURE_DIR, { config: {} });
  assert.equal(result.ok, true, `audit failed: ${JSON.stringify(result.error ?? {})}`);

  const { data } = result;
  assert.equal(data.scope, 'directory');
  assert.ok(data.filesScanned >= 1, 'the fixture directory must contain at least one Luau file');
  assert.ok(data.findings.length >= 3, `expected >= 3 findings, got ${data.findings.length}`);
  assert.equal(data.summary.status, 'FAIL');

  for (const finding of data.findings) {
    assert.match(finding.gate, /^G\d{2}$/, `bad gate id: ${finding.gate}`);
    assert.ok(['high', 'medium', 'low'].includes(finding.priority), `bad priority: ${finding.priority}`);
    assert.equal(typeof finding.line, 'number');
    assert.ok(finding.line >= 1, `bad line for ${finding.gate}: ${finding.line}`);
    assert.equal(typeof finding.message, 'string');
    assert.ok(finding.message.trim().length > 0, `finding ${finding.gate} carries no advice`);
  }

  // The fixture deliberately contains three defects; assert each is visible.
  const gates = new Set(data.findings.map((finding) => finding.gate));
  for (const gate of ['G12', 'G14', 'G15', 'G25', 'G48']) {
    assert.ok(gates.has(gate), `the fixture should trip ${gate}, tripped: ${[...gates].join(', ')}`);
  }
});

test('audit: file truncation is reported explicitly, not via the upstream `truncated` flag', async () => {
  const result = await kitAuditPath(FIXTURE_DIR, { config: {}, maxFiles: 120 });
  assert.equal(result.ok, true);

  const { data } = result;
  assert.equal(data.fileLimit, 120);
  assert.ok(data.eligibleFiles >= 1);
  assert.equal(data.filesTruncated, false);
  assert.equal(typeof data.findingsTruncated, 'boolean');
  // The upstream flag means "more than 500 findings"; reusing it for the file
  // walk would make a capped audit look complete. It must be gone.
  assert.equal('truncated' in data, false, 'the misleading upstream `truncated` field must not be forwarded');

  // A cap of 0 files is clamped to 1 by the kit, so an over-tight limit must
  // still report what it left out rather than silently returning nothing.
  const capped = await kitAuditPath(FIXTURE_DIR, { config: {}, maxFiles: 1 });
  assert.equal(capped.ok, true);
  assert.equal(capped.data.fileLimit, 1);
  assert.equal(capped.data.filesTruncated, capped.data.eligibleFiles > 1);
});

test('audit: a single file is audited in file mode', async () => {
  const result = await kitAuditPath(FIXTURE_FILE, { config: {}, context: 'server' });
  assert.equal(result.ok, true);
  assert.equal(result.data.scope, 'file');
  assert.equal(result.data.filename, 'bad.luau');
  assert.ok(result.data.findings.length >= 3);
});

test('audit: inline source goes through stdin and is labelled inline', async () => {
  const code = [
    'local ReplicatedStorage = game:GetService("ReplicatedStorage")',
    'local Grant = ReplicatedStorage.Grant',
    'Grant.OnServerEvent:Connect(function(player, amount)',
    '    player.leaderstats.Coins.Value += amount',
    'end)',
    'local total, count = 10, 0',
    'local average = total / 0',
    'return average, count',
  ].join('\n');

  const result = await kitAuditStdin(code, { config: {}, filename: 'ShopService.server.luau' });
  assert.equal(result.ok, true, `stdin audit failed: ${JSON.stringify(result.error ?? {})}`);
  assert.equal(result.data.scope, 'inline');
  assert.equal(result.data.filename, 'ShopService.server.luau');
  assert.ok(result.data.findings.length >= 1);
});

test('audit: a missing path is a clean domain error, not a crash', async () => {
  const result = await kitAuditPath(path.join(PROJECT_ROOT, 'tests', 'definitely-not-here'));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'KIT_FAILED');
  assert.equal(result.error.domainCode, 'AUDIT_PATH_MISSING');
  assert.ok(result.error.fix.length > 0, 'every error carries a next step');
});

test('version: reports the pinned vendor release', async () => {
  const result = await kitVersion({ config: {} });
  assert.equal(result.ok, true);
  assert.equal(result.data.vendor.tag, 'v1.9.2');
  assert.equal(result.data.vendor.sha256, 'c8a3da7bdb2123626d4ce7c018a750c234b058263a47dbf4ff5dfd7ed129208a');
  assert.equal(result.data.vendor.fileCount, 61);
  assert.equal(result.data.gateCount, 60);
});

// ------------------------------------------------------------- failure mapping

test('failure mapping: PYTHON_MISSING', async () => {
  const result = await runKit(['gates'], {
    runner: async () => ({
      ok: false,
      python: null,
      stdout: '',
      stderr: '',
      ms: 1,
      error: { code: 'PYTHON_MISSING', message: 'no interpreter' },
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'PYTHON_MISSING');
  assert.match(result.error.fix, /pythonPath|Python 3/i);
});

test('failure mapping: KIT_TIMEOUT', async () => {
  const result = await runKit(['audit', '--path', '.'], {
    runner: async () => ({
      ok: false,
      python: { command: 'py', args: ['-3'], version: '3.13.17' },
      stdout: '',
      stderr: '',
      ms: 60_000,
      error: { code: 'TIMEOUT', message: 'killed' },
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'KIT_TIMEOUT');
  assert.match(result.error.message, /timed out/i);
});

test('failure mapping: KIT_FAILED', async () => {
  const result = await runKit(['gates'], {
    runner: async () => ({
      ok: false,
      python: { command: 'py', args: ['-3'], version: '3.13.17' },
      stdout: '',
      stderr: 'Traceback (most recent call last):',
      ms: 10,
      error: { code: 'EXIT', message: 'boom' },
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'KIT_FAILED');
  assert.ok(result.error.fix.length > 0);
});

test('failure mapping: a kit that prints no JSON is KIT_FAILED, not a silent success', async () => {
  const result = await runKit(['gates'], {
    runner: async () => ({
      ok: true,
      python: { command: 'py', args: ['-3'], version: '3.13.17' },
      stdout: 'this is not json\n',
      stderr: '',
      ms: 5,
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'KIT_FAILED');
  assert.match(result.error.message, /no JSON object/i);
});

test('stdout parsing: tolerates a stray line before the payload', () => {
  const parsed = parseKitStdout('warning: something\n{"ok":true,"gateCount":60}\n');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.gateCount, 60);

  assert.equal(parseKitStdout('').ok, false);
  assert.equal(parseKitStdout('nope\nnope2').ok, false);
});

// ------------------------------------------------------- real interpreter path

test('python: candidates are tried in the documented order', () => {
  const candidates = pythonCandidates({ pythonPath: 'C:/custom/python.exe' });
  assert.equal(candidates.length, 4);
  assert.equal(candidates[0].command, 'C:/custom/python.exe');
  assert.equal(candidates[1].command, 'py');
  assert.deepEqual(candidates[1].args, ['-3']);
  assert.equal(candidates[2].command, 'python3');
  assert.equal(candidates[3].command, 'python');

  // No duplicate candidates even when the config repeats a PATH name.
  const deduped = pythonCandidates({ pythonPath: 'python' });
  assert.equal(deduped.filter((candidate) => candidate.command === 'python').length, 1);
});

test('python: resolves a working interpreter on this machine', async () => {
  const resolved = await resolvePython({}, { force: true });
  assert.equal(resolved.ok, true, `no Python 3 found: ${JSON.stringify(resolved.attempts)}`);
  assert.match(resolved.python.version, /^3\./);
  assert.ok(resolved.python.label.length > 0);
  assert.ok(resolved.attempts.length >= 1);
});

test('python: PYTHON_MISSING is reproducible when no candidate can be spawned', async () => {
  // Re-resolve in a child process with an empty PATH, so `py`, `python3` and
  // `python` all fail with ENOENT for real — no mocking.
  const script = `
    const mod = await import(${JSON.stringify(pathToFileURL(path.join(PROJECT_ROOT, 'lib', 'python.js')).href)});
    const resolved = await mod.resolvePython({}, { force: true });
    process.stdout.write(JSON.stringify({
      ok: resolved.ok,
      code: resolved.code ?? null,
      message: resolved.message ?? null,
      fix: resolved.fix ?? null,
      attempts: resolved.attempts ?? [],
    }));
  `;

  const stdout = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--input-type=module', '-e', script],
      { env: { ...process.env, PATH: '', Path: '' }, timeout: 30_000, windowsHide: true },
      (error, out, err) => (error ? reject(new Error(`${error.message}\n${err}`)) : resolve(out)),
    );
  });

  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'PYTHON_MISSING');
  assert.equal(parsed.attempts.length, 3, 'all three PATH candidates must be reported as tried');
  assert.ok(parsed.attempts.every((attempt) => attempt.ok === false));
  assert.match(parsed.fix, /pythonPath/i);
});

test('the probe code is the documented one-liner', () => {
  assert.equal(PROBE_CODE, 'import sys; print(sys.version)');
  assert.equal(KIT_PATH.endsWith(path.join('python', 'zs_kit.py')), true);
});
