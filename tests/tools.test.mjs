// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Tests for lib/index.js: the plugin registers four `zs_*` tools, each one
 * returns structured JSON (never a thrown stack), and the tool schemas stay
 * inside the JSON-Schema subset DSH accepts.
 *
 * `apply()` is driven with a fake ctx that behaves like the real one where it
 * matters — `tools.register()` returning a disposer and `effect()` capturing it —
 * so the registration/disposal contract is exercised, not assumed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  apply,
  createTools,
  normalizeConfig,
  readVendorVersion,
  name,
  inject,
  pluginRoot,
} from '../lib/index.js';

// Four tools from lib/index.js plus the two bridge tools lib/bridge.js attaches
// through attachOptional() (zs_bridge / zs_studio_call).
/** The four tools lib/index.js owns, before lib/bridge.js attaches its own. */
const CORE_TOOLS = ['zs_audit_luau', 'zs_modules', 'zs_playbooks', 'zs_status'];

const EXPECTED_TOOLS = [
  'zs_audit_luau',
  'zs_bridge',
  'zs_modules',
  'zs_playbooks',
  'zs_status',
  'zs_studio_call',
];

/** The keyword subset dsh-tools narrows to (see zs-plugin/lib/tools.js). */
const ALLOWED_KEYWORDS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
]);

function assertSchemaSubset(schema, trail = 'parameters') {
  if (schema === null || typeof schema !== 'object') return;
  for (const [key, value] of Object.entries(schema)) {
    assert.ok(ALLOWED_KEYWORDS.has(key), `unsupported JSON-Schema keyword "${key}" at ${trail}`);
    if (key === 'properties' && value && typeof value === 'object') {
      for (const [name, sub] of Object.entries(value)) assertSchemaSubset(sub, `${trail}.properties.${name}`);
    } else if (key === 'items' || key === 'oneOf') {
      const list = Array.isArray(value) ? value : [value];
      for (const [index, sub] of list.entries()) assertSchemaSubset(sub, `${trail}.${key}[${index}]`);
    } else if (key === 'additionalProperties' && value && typeof value === 'object') {
      assertSchemaSubset(value, `${trail}.additionalProperties`);
    }
  }
}

/** Every tool result must survive JSON round-tripping. */
function jsonRoundTrip(value, label) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    assert.fail(`${label} returned a value that is not JSON-serialisable: ${error.message}`);
  }
  assert.equal(typeof text, 'string');
  const parsed = JSON.parse(text);
  assert.equal(typeof parsed, 'object');
  assert.notEqual(parsed, null);
  return parsed;
}

/** The text projection the model actually reads must be JSON too. */
function assertRender(tool, result) {
  const blocks = tool.output.render({}, result);
  assert.ok(Array.isArray(blocks) && blocks.length === 1, `${tool.name}: render must return one block`);
  assert.equal(blocks[0].type, 'text');
  const parsed = JSON.parse(blocks[0].text);
  assert.equal(typeof parsed, 'object');
}

async function buildHarness(config = {}) {
  const registry = new Map();
  const effects = [];
  const ctx = {
    tools: {
      register(definition) {
        registry.set(definition.name, definition);
        return () => registry.delete(definition.name);
      },
    },
    effect(fn, label) {
      const dispose = fn();
      const row = { label, dispose: typeof dispose === 'function' ? dispose : () => {} };
      effects.push(row);
      return row;
    },
    logger: { info() {}, warn() {} },
    get() {
      return undefined;
    },
  };

  await apply(ctx, config);

  return {
    ctx,
    registry,
    effects,
    tool(toolName) {
      const tool = registry.get(toolName);
      assert.ok(tool, `tool ${toolName} was not registered`);
      return tool;
    },
    disposeAll() {
      for (const row of effects) row.dispose();
    },
  };
}

let harness;
test.before(async () => {
  harness = await buildHarness();
});
test.after(() => {
  harness?.disposeAll();
});

// ------------------------------------------------------------------- identity

test('plugin identity: name, inject and root', () => {
  assert.equal(name, 'zeroscript-free');
  assert.deepEqual(inject, ['tools', 'webServer']);
  assert.ok(path.isAbsolute(pluginRoot));
  assert.ok(pluginRoot.endsWith('dsh-zeroscript-free'));
});

test('registration: exactly six zs_* tools (four core + two bridge), none shadowing roblox_*/generate_*', () => {
  const names = [...harness.registry.keys()].sort();
  assert.deepEqual(names, EXPECTED_TOOLS);

  for (const toolName of names) {
    assert.ok(toolName.startsWith('zs_'), `${toolName} must use the zs_ prefix`);
    assert.equal(/^(roblox_|generate_)/.test(toolName), false, `${toolName} would shadow another plugin's tool`);
  }
  assert.equal(harness.effects.length, 1);
  assert.match(harness.effects[0].label, /zs_\* tools/);
});

test('registration: every definition has the shape dsh-tools expects', () => {
  for (const toolName of EXPECTED_TOOLS) {
    const tool = harness.tool(toolName);
    assert.equal(tool.name, toolName);
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 40, `${toolName} needs a useful description`);
    assert.equal(typeof tool.execute, 'function');
    assert.equal(tool.parameters.type, 'object');
    assert.equal(typeof tool.output.schema, 'object');
    assert.equal(typeof tool.output.render, 'function');
    assertSchemaSubset(tool.parameters, `${toolName}.parameters`);
    assertSchemaSubset(tool.output.schema, `${toolName}.output.schema`);
  }
});

test('registration: disposing the effect unregisters every tool', async () => {
  const scratch = await buildHarness();
  assert.equal(scratch.registry.size, 6);
  scratch.disposeAll();
  assert.equal(scratch.registry.size, 0);
});

// --------------------------------------------------------------------- status

test('zs_status: python, vendor release, gate count, and a live bridge snapshot', async () => {
  const tool = harness.tool('zs_status');
  const result = jsonRoundTrip(await tool.execute({}), 'zs_status');

  assert.equal(result.ok, true);
  assert.equal(result.python.ok, true);
  assert.match(result.python.version, /^3\./);
  assert.equal(result.vendor.tag, 'v1.9.2');
  assert.equal(result.vendor.sha256, 'c8a3da7bdb2123626d4ce7c018a750c234b058263a47dbf4ff5dfd7ed129208a');
  assert.equal(result.vendor.fileCount, 61);
  assert.equal(result.gates, 60);
  assert.equal(result.gatesError, null);
  assert.equal(result.modules, 19);
  assert.equal(result.skills, 17);
  assert.equal(result.kit.exists, true);
  // `./bridge.js` attaches in this harness, so the slot carries its snapshot —
  // never null once a bridge module exists, and never an empty object either.
  assert.equal(typeof result.bridge, 'object');
  assert.equal(result.bridge.port, 17613);
  assert.match(result.bridge.url, /^ws:\/\/127\.0\.0\.1:17613$/);
  assert.equal(typeof result.bridge.reachable, 'boolean');
  assert.equal(result.bridge.reachable, false, 'no Studio bridge runs during tests');
  assertRender(tool, result);
});

// ---------------------------------------------------------------------- audit

test('zs_audit_luau: directory audit returns findings with gate/priority/line/advice', async () => {
  const tool = harness.tool('zs_audit_luau');
  const fixture = path.join(pluginRoot, 'tests', 'fixture');
  const result = jsonRoundTrip(await tool.execute({ path: fixture }), 'zs_audit_luau');

  assert.equal(result.ok, true);
  assert.equal(result.scope, 'directory');
  assert.equal(result.target.kind, 'directory');
  assert.ok(result.findings.length >= 3, `expected >= 3 findings, got ${result.findings.length}`);
  for (const finding of result.findings) {
    assert.match(finding.gate, /^G\d{2}$/);
    assert.ok(['high', 'medium', 'low'].includes(finding.priority));
    assert.equal(typeof finding.line, 'number');
    assert.ok(finding.message.trim().length > 0);
  }
  // File truncation is explicit and separate from findings truncation.
  assert.equal(result.fileLimit, 120);
  assert.ok(result.eligibleFiles >= 1);
  assert.equal(result.filesTruncated, false);
  assert.equal(typeof result.findingsTruncated, 'boolean');
  assert.equal('truncated' in result, false);
  assert.equal(result.note, undefined, 'no truncation note when every eligible file was scanned');
  assertRender(tool, result);
});

test('zs_audit_luau: an over-tight maxFiles says out loud that files were left out', async () => {
  const scratch = await buildHarness({ maxFiles: 1 });
  const tool = scratch.tool('zs_audit_luau');
  const fixture = path.join(pluginRoot, 'tests', 'fixture');
  const result = jsonRoundTrip(await tool.execute({ path: fixture }), 'zs_audit_luau(capped)');

  assert.equal(result.ok, true);
  assert.equal(result.fileLimit, 1);
  if (result.filesTruncated) {
    assert.match(result.note, /first 1 of \d+ eligible Luau files/i);
  }
  scratch.disposeAll();
});

test('zs_audit_luau: inline code is audited without touching the filesystem', async () => {
  const tool = harness.tool('zs_audit_luau');
  const result = jsonRoundTrip(
    await tool.execute({
      code: 'local x = 1 / 0\nprint(x)\n',
      filename: 'Inline.luau',
      context: 'server',
    }),
    'zs_audit_luau(inline)',
  );

  assert.equal(result.ok, true);
  assert.equal(result.scope, 'inline');
  assert.equal(result.target.kind, 'inline');
  assert.ok(result.findings.length >= 1);
});

test('zs_audit_luau: no target is a JSON error, not a thrown stack', async () => {
  const tool = harness.tool('zs_audit_luau');
  const result = jsonRoundTrip(await tool.execute({}), 'zs_audit_luau()');

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'AUDIT_TARGET_REQUIRED');
  assert.ok(result.error.message.length > 0);
  assert.ok(result.error.fix.length > 0);
  assertRender(tool, result);
});

test('zs_audit_luau: a missing path stays a clean error', async () => {
  const tool = harness.tool('zs_audit_luau');
  const result = jsonRoundTrip(
    await tool.execute({ path: path.join(pluginRoot, 'no', 'such', 'dir') }),
    'zs_audit_luau(missing)',
  );
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'KIT_FAILED');
  assert.equal(result.error.domainCode, 'AUDIT_PATH_MISSING');
});

// -------------------------------------------------------------------- modules

test('zs_modules: list returns 19 modules without dumping their source', async () => {
  const tool = harness.tool('zs_modules');
  const result = jsonRoundTrip(await tool.execute({ action: 'list' }), 'zs_modules(list)');

  assert.equal(result.ok, true);
  assert.equal(result.count, 19);
  assert.equal(result.modules.length, 19);
  for (const mod of result.modules) {
    assert.equal(typeof mod.id, 'string');
    assert.equal(typeof mod.summary, 'string');
    assert.equal('code' in mod, false, 'list must not ship module source');
  }
  assertRender(tool, result);
});

test('zs_modules: get returns the Luau source', async () => {
  const tool = harness.tool('zs_modules');
  const result = jsonRoundTrip(await tool.execute({ action: 'get', name: 'BoundedPool' }), 'zs_modules(get)');

  assert.equal(result.ok, true);
  assert.equal(result.module.id, 'BoundedPool');
  assert.ok(result.module.code.length > 200, 'module source should be substantial');
  assert.match(result.module.code, /return/);
});

test('zs_modules: missing and unknown names are JSON errors', async () => {
  const tool = harness.tool('zs_modules');

  const missing = jsonRoundTrip(await tool.execute({ action: 'get' }), 'zs_modules(get,no name)');
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'MODULES_NAME_REQUIRED');

  const unknown = jsonRoundTrip(await tool.execute({ action: 'get', name: 'NoSuchModule' }), 'zs_modules(unknown)');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.domainCode, 'MODULE_NOT_FOUND');
  assert.match(unknown.error.fix, /Known ids/);
});

// ------------------------------------------------------------------ playbooks

test('zs_playbooks: list returns 17 playbooks', async () => {
  const tool = harness.tool('zs_playbooks');
  const result = jsonRoundTrip(await tool.execute({ action: 'list' }), 'zs_playbooks(list)');

  assert.equal(result.ok, true);
  assert.equal(result.count, 17);
  assert.equal(result.skills.length, 17);
  for (const skill of result.skills) {
    assert.equal(typeof skill.id, 'string');
    assert.equal(typeof skill.tagline, 'string');
    assert.equal('content' in skill, false, 'list must not ship playbook bodies');
  }
  assertRender(tool, result);
});

test('zs_playbooks: get loads one playbook body', async () => {
  const tool = harness.tool('zs_playbooks');
  const result = jsonRoundTrip(
    await tool.execute({ action: 'get', id: 'ui-craftsmanship' }),
    'zs_playbooks(get)',
  );

  assert.equal(result.ok, true);
  assert.equal(result.skill.id, 'ui-craftsmanship');
  assert.ok(result.skill.content.length > 100);
});

test('zs_playbooks: presets return ready-made bundles', async () => {
  const tool = harness.tool('zs_playbooks');
  const result = jsonRoundTrip(await tool.execute({ action: 'presets' }), 'zs_playbooks(presets)');

  assert.equal(result.ok, true);
  // skills_manager.list_presets() ships 9 bundles on v1.9.2 (17 is the *skill*
  // count, not the preset count — the two numbers are easy to confuse).
  assert.equal(result.count, 9);
  for (const preset of result.presets) {
    assert.equal(typeof preset.id, 'string');
    assert.equal(typeof preset.name, 'string');
    assert.ok(Array.isArray(preset.skills));
  }
});

test('zs_playbooks: a missing id is a JSON error that names the fix', async () => {
  const tool = harness.tool('zs_playbooks');
  const result = jsonRoundTrip(await tool.execute({ action: 'get' }), 'zs_playbooks(get,no id)');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'PLAYBOOK_ID_REQUIRED');
  assert.match(result.error.fix, /action":"list/);
});

// ------------------------------------------------------------------ plumbing

test('config: nonsense values are clamped, not fatal', () => {
  assert.equal(normalizeConfig({}).maxFiles, 120);
  assert.equal(normalizeConfig({ maxFiles: 0 }).maxFiles, 1);
  assert.equal(normalizeConfig({ maxFiles: 9999 }).maxFiles, 500);
  assert.equal(normalizeConfig({ maxFiles: 'abc' }).maxFiles, 120);
  assert.equal(normalizeConfig({ runTimeoutMs: 1 }).runTimeoutMs, 5000);
  assert.equal(normalizeConfig({ pythonPath: '  ' }).pythonPath, '  ');
  assert.equal(normalizeConfig(null).maxFiles, 120);
});

test('readVendorVersion: a missing VERSION.json becomes an actionable error object', () => {
  const missing = readVendorVersion(path.join(pluginRoot, 'vendor', 'nope.json'));
  assert.equal(missing.error.code, 'VERSION_UNREADABLE');
  assert.match(missing.error.fix, /sync-vendor/);
});

test('apply: a host without ctx.tools does not throw', async () => {
  await assert.doesNotReject(() =>
    apply({ logger: { info() {}, warn() {} }, effect() {} }, {}),
  );
});

test('createTools: exposes the same four definitions without a ctx', () => {
  const definitions = createTools({ config: normalizeConfig({}), log() {}, status: async () => ({}) });
  assert.deepEqual(definitions.map((definition) => definition.name).sort(), CORE_TOOLS);
});
