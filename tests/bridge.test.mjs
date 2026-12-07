// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Tests for the Roblox Studio bridge channel: lib/ws-client.js + lib/bridge.js.
 *
 * No real Roblox Studio and no real `vendor/zeroscript-free/bridge.py` are
 * involved. Two seams make that possible:
 *
 *  - `tests/` runs a hand-written `node:net` WebSocket *server* that speaks the
 *    same JSON frame protocol as bridge.py (`ping` -> `pong`, `call_tool` ->
 *    `tool_result`, plus one unsolicited `connected` frame on connect).
 *  - `lib/bridge.js` takes its endpoint and timeouts from config, so the tests
 *    talk to that fake server on an ephemeral port instead of 17613.
 *
 * The socket itself is real, which is the point: the framing, the masking, the
 * handshake and the timeout path are exactly what ships.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';

import {
  acceptFor,
  connect,
  decodeFrames,
  encodeFrame,
  OPCODE,
  parseWsUrl,
} from '../lib/ws-client.js';
import { attach, bridgeTools, createBridge, resolveBridgeConfig } from '../lib/bridge.js';
import { PROJECT_ROOT } from '../lib/kit.js';

const MISSING_SCRIPT = path.join(PROJECT_ROOT, 'tests', 'fixture', 'no-such-bridge.py');

/** Listen on 127.0.0.1:0 and return the assigned port. */
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

/**
 * A minimal WebSocket server: HTTP Upgrade, unmasked server frames, JSON
 * request/reply. `onFrame(request, reply)` decides what to answer.
 */
async function startFakeBridge({ onFrame, pingAfterUpgrade = false } = {}) {
  const seen = { pongs: [], received: [], connections: 0 };
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    seen.connections += 1;
    let buffer = Buffer.alloc(0);
    let upgraded = false;

    const send = (text, options = {}) => socket.write(encodeFrame({ data: text, mask: false, ...options }));
    const reply = (payload, options = {}) => send(JSON.stringify(payload), options);

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);

      if (!upgraded) {
        const boundary = buffer.indexOf('\r\n\r\n');
        if (boundary === -1) return;
        const head = buffer.subarray(0, boundary).toString('latin1');
        const key = /^sec-websocket-key:\s*(.+)$/im.exec(head)?.[1]?.trim();
        buffer = buffer.subarray(boundary + 4);
        upgraded = true;
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${acceptFor(key)}\r\n\r\n`,
        );
        // bridge.py greets every client with an unsolicited `connected` frame.
        reply({ type: 'connected', port: 0 });
        if (pingAfterUpgrade) {
          send(Buffer.from('ka'), { opcode: OPCODE.PING });
        }
      }

      let decoded;
      try {
        decoded = decodeFrames(buffer);
      } catch {
        socket.destroy();
        return;
      }
      buffer = decoded.rest;

      for (const frame of decoded.frames) {
        if (frame.opcode === OPCODE.PONG) {
          seen.pongs.push(frame.payload.toString('utf8'));
          continue;
        }
        if (frame.opcode === OPCODE.CLOSE) {
          socket.end(encodeFrame({ data: frame.payload, opcode: OPCODE.CLOSE, mask: false }));
          continue;
        }
        if (frame.opcode !== OPCODE.TEXT) continue;

        const request = JSON.parse(frame.payload.toString('utf8'));
        seen.received.push(request);
        onFrame?.(request, { reply, send });
      }
    });

    socket.on('error', () => {});
  });

  const port = await listen(server);
  return {
    port,
    seen,
    url: `ws://127.0.0.1:${port}`,
    // Drop live connections first: t.after hooks may run before the client closes,
    // and net.Server#close() does not call back while a connection is still open.
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close(() => resolve());
    }),
  };
}

/** Reserve a port, then release it so a connect there is refused. */
async function closedPort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Hand-built plugin config: only the bridge keys this module reads. */
const bridgeConfig = (port, extra = {}) => ({
  bridgePort: port,
  bridgeTimeoutMs: 400,
  bridgeStartTimeoutMs: 500,
  bridgeScript: MISSING_SCRIPT,
  ...extra,
});

// ---------------------------------------------------------------------------
// 1. Frames
// ---------------------------------------------------------------------------

test('ws-client: URL parsing accepts host:port and path, rejects non-ws schemes', () => {
  assert.deepEqual(parseWsUrl('ws://127.0.0.1:17613'), { host: '127.0.0.1', port: 17613, path: '/' });
  assert.deepEqual(parseWsUrl('ws://localhost:9000/sub'), { host: 'localhost', port: 9000, path: '/sub' });
  assert.throws(() => parseWsUrl('http://127.0.0.1:17613'), /expected a ws:\/\/ URL/);
});

test('ws-client: small text frame round-trips through encode -> decode', () => {
  const frame = encodeFrame({ data: '{"type":"ping","id":1}' });
  assert.equal(frame[0], 0x81, 'FIN + TEXT');
  assert.equal(frame[1] & 0x80, 0x80, 'client frames must be masked');

  const { frames, rest } = decodeFrames(frame);
  assert.equal(rest.length, 0);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].opcode, OPCODE.TEXT);
  assert.equal(frames[0].payload.toString('utf8'), '{"type":"ping","id":1}');
});

test('ws-client: 16-bit length branch (>125 bytes) masks and unmasks correctly', () => {
  const payload = 'x'.repeat(4_096);
  const frame = encodeFrame({ data: payload });
  assert.equal(frame[1] & 0x7f, 126, '126 = 16-bit extended length');
  assert.equal(frame.readUInt16BE(2), payload.length);

  const { frames } = decodeFrames(frame);
  assert.equal(frames[0].payload.length, payload.length);
  assert.equal(frames[0].payload.toString('utf8'), payload);
  assert.notEqual(frame.subarray(4 + 4, 4 + 4 + 32).toString('utf8'), 'x'.repeat(32), 'payload must be masked on the wire');
});

test('ws-client: 64-bit length branch (>65535 bytes) round-trips', () => {
  const payload = 'y'.repeat(70_000);
  const frame = encodeFrame({ data: payload });
  assert.equal(frame[1] & 0x7f, 127, '127 = 64-bit extended length');
  assert.equal(Number(frame.readBigUInt64BE(2)), payload.length);

  const { frames } = decodeFrames(frame);
  assert.equal(frames[0].payload.length, payload.length);
  assert.equal(frames[0].payload.toString('utf8'), payload);
});

test('ws-client: a truncated frame stays in `rest` instead of being mis-parsed', () => {
  const frame = encodeFrame({ data: 'z'.repeat(300) });
  for (const cut of [1, 3, 8]) {
    const { frames, rest } = decodeFrames(frame.subarray(0, cut));
    assert.equal(frames.length, 0, `cut at ${cut} must not yield a frame`);
    assert.equal(rest.length, cut);
  }
  const joined = decodeFrames(Buffer.concat([frame.subarray(0, 10), frame.subarray(10)]));
  assert.equal(joined.frames.length, 1);
  assert.equal(joined.frames[0].payload.length, 300);
});

test('ws-client: decode rejects an absurd declared length instead of allocating', () => {
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(64 * 1024 * 1024), 2);
  assert.throws(() => decodeFrames(header), /exceeds the \d+ byte ceiling/);
});

// ---------------------------------------------------------------------------
// 2. Real socket: handshake, ping/pong, tool round-trip, timeout
// ---------------------------------------------------------------------------

test('ws-client: handshake + ping/pong against a real node:net server', async (t) => {
  const bridge = await startFakeBridge({
    pingAfterUpgrade: true,
    onFrame(request, { reply }) {
      if (request.type === 'ping') reply({ type: 'pong', id: request.id });
    },
  });
  t.after(() => bridge.close());

  const client = await connect(bridge.url, { timeoutMs: 2_000 });
  t.after(() => client.close());

  const pong = await client.request({ type: 'ping' }, { timeoutMs: 2_000 });
  assert.equal(pong.type, 'pong');
  assert.equal(typeof pong.id, 'number');

  // The server pinged us right after the upgrade; our client must answer it.
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(bridge.seen.pongs, ['ka']);

  // A rejected handshake (wrong accept) must not hang the caller.
  const bad = net.createServer((socket) => {
    socket.on('data', () => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: nope\r\n\r\n');
    });
    socket.on('error', () => {});
  });
  const badPort = await listen(bad);
  t.after(() => new Promise((resolve) => bad.close(resolve)));
  await assert.rejects(connect(`ws://127.0.0.1:${badPort}`, { timeoutMs: 1_000 }), (error) => {
    assert.equal(error.code, 'HANDSHAKE_FAILED');
    return true;
  });
});

test('ws-client: a fragmented JSON reply is reassembled before resolve', async (t) => {
  const bridge = await startFakeBridge({
    onFrame(request, { send }) {
      if (request.type !== 'ping') return;
      const body = JSON.stringify({ type: 'pong', id: request.id, note: 'fragmented' });
      send(body.slice(0, 5), { fin: false });
      send(body.slice(5), { fin: true, opcode: OPCODE.CONTINUATION });
    },
  });
  t.after(() => bridge.close());

  const client = await connect(bridge.url, { timeoutMs: 2_000 });
  t.after(() => client.close());

  const pong = await client.request({ type: 'ping' }, { timeoutMs: 2_000 });
  assert.equal(pong.note, 'fragmented');
});

test('bridge: zs_bridge start attaches to an instance it did not launch (never spawns)', async (t) => {
  const bridge = await startFakeBridge({
    onFrame(request, { reply }) {
      if (request.type === 'ping') reply({ type: 'pong', id: request.id });
    },
  });
  t.after(() => bridge.close());

  const api = { config: bridgeConfig(bridge.port), log() {}, logError() {} };
  const controller = createBridge(resolveBridgeConfig(api.config), api);
  const [zsBridge] = bridgeTools(controller);

  const started = JSON.parse(await zsBridge.execute({ action: 'start' }));
  assert.equal(started.alreadyRunning, true);
  assert.equal(started.started, false);
  assert.equal(started.reachable, true);
  assert.equal(started.owned, false);
  assert.equal(started.pid, null);
  assert.equal(bridge.seen.connections, 1, 'exactly one probe connection, no second spawn');

  const status = JSON.parse(await zsBridge.execute({ action: 'status' }));
  assert.equal(status.reachable, true);
  assert.equal(status.port, bridge.port);
});

test('bridge: zs_bridge stop refuses to touch a bridge it did not start', async (t) => {
  const bridge = await startFakeBridge({
    onFrame(request, { reply }) {
      if (request.type === 'ping') reply({ type: 'pong', id: request.id });
    },
  });
  t.after(() => bridge.close());

  const config = bridgeConfig(bridge.port);
  const controller = createBridge(resolveBridgeConfig(config), { log() {}, logError() {} });
  const [zsBridge] = bridgeTools(controller);

  const stopped = JSON.parse(await zsBridge.execute({ action: 'stop' }));
  assert.equal(stopped.stopped, false);
  assert.equal(stopped.reason, 'NOT_OWNED');

  // Still alive and still usable: the foreign instance was not killed.
  const status = JSON.parse(await zsBridge.execute({ action: 'status' }));
  assert.equal(status.reachable, true);
});

test('bridge: zs_studio_call forwards call_tool and returns the Studio reply', async (t) => {
  const bridge = await startFakeBridge({
    onFrame(request, { reply }) {
      if (request.type === 'ping') reply({ type: 'pong', id: request.id });
      if (request.type === 'call_tool') {
        reply({
          type: 'tool_result',
          id: request.id,
          ok: true,
          text: `ran ${request.name} with ${Object.keys(request.arguments).length} arg(s)`,
        });
      }
    },
  });
  t.after(() => bridge.close());

  const controller = createBridge(resolveBridgeConfig(bridgeConfig(bridge.port)), { log() {}, logError() {} });
  const [, zsStudioCall] = bridgeTools(controller);

  const result = JSON.parse(
    await zsStudioCall.execute({ tool: 'execute_luau', arguments: { code: 'print(1)' } }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.tool, 'execute_luau');
  assert.equal(result.result.type, 'tool_result');
  assert.equal(result.result.text, 'ran execute_luau with 1 arg(s)');

  const call = bridge.seen.received.find((frame) => frame.type === 'call_tool');
  assert.equal(call.name, 'execute_luau');
  assert.deepEqual(call.arguments, { code: 'print(1)' });
  assert.equal(typeof call.timeout, 'number', 'the configured timeout is forwarded to bridge.py');

  const badTool = JSON.parse(await zsStudioCall.execute({ tool: '' }));
  assert.equal(badTool.error.code, 'BAD_ARGUMENT');
});

test('bridge: zs_studio_call reports BRIDGE_UNREACHABLE with a start hint when nothing listens', async () => {
  const port = await closedPort();
  const controller = createBridge(resolveBridgeConfig(bridgeConfig(port)), { log() {}, logError() {} });
  const [, zsStudioCall] = bridgeTools(controller);

  const result = JSON.parse(await zsStudioCall.execute({ tool: 'execute_luau' }));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BRIDGE_UNREACHABLE');
  assert.match(result.error.fix, /zs_bridge\{action:'start'\}/);
});

test('bridge: a silent peer surfaces BRIDGE_TIMEOUT instead of hanging', async (t) => {
  const bridge = await startFakeBridge({
    onFrame(request, { reply }) {
      if (request.type === 'ping') reply({ type: 'pong', id: request.id });
      // call_tool is deliberately swallowed: this is the stalled-tool case.
    },
  });
  t.after(() => bridge.close());

  const config = bridgeConfig(bridge.port, { bridgeTimeoutMs: 150 });
  const controller = createBridge(resolveBridgeConfig(config), { log() {}, logError() {} });
  const [, zsStudioCall] = bridgeTools(controller);

  const started = Date.now();
  const result = JSON.parse(await zsStudioCall.execute({ tool: 'wait_job_finished', arguments: {} }));
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BRIDGE_TIMEOUT');
  assert.ok(elapsed < 2_000, `expected the 150 ms budget to be honoured, waited ${elapsed} ms`);
});

test('bridge: start without a bridge.py is a BRIDGE_SCRIPT_MISSING, not a spawn attempt', async () => {
  const port = await closedPort();
  const config = bridgeConfig(port, { bridgeScript: path.join(PROJECT_ROOT, 'tests', 'fixture', 'nope.py') });
  const pythonCalls = [];
  const controller = createBridge(resolveBridgeConfig(config), {
    log() {},
    logError() {},
    pythonResolver: async () => {
      pythonCalls.push('resolve');
      return { ok: false, code: 'PYTHON_MISSING', message: 'no python', fix: 'install python' };
    },
    spawner: () => {
      pythonCalls.push('spawn');
      throw new Error('must not spawn');
    },
  });

  const [zsBridge] = bridgeTools(controller);
  const started = JSON.parse(await zsBridge.execute({ action: 'start' }));
  assert.equal(started.ok, false);
  assert.equal(started.error.code, 'BRIDGE_SCRIPT_MISSING');
  assert.match(started.error.fix, /sync-vendor/);
  assert.deepEqual(pythonCalls, [], 'python must not be resolved when there is no script to run');
});

// ---------------------------------------------------------------------------
// 3. attach(): tool registration and the status wrapper
// ---------------------------------------------------------------------------

test('bridge: attach without ctx.tools does not throw and exposes the live status wrapper', async () => {
  const port = await closedPort();
  const api = { config: bridgeConfig(port), log() {}, logError() {}, status: async () => ({ ok: true, vendor: null }) };

  const dispose = await attach({}, api);
  assert.equal(typeof dispose, 'function');

  const status = await api.status();
  assert.equal(status.ok, true);
  assert.equal(typeof status.bridge, 'object');
  assert.equal(status.bridge.reachable, false);
  assert.equal(status.bridge.owned, false);
  assert.equal(status.bridge.port, port);
  assert.equal(status.bridge.pid, null);

  await dispose();
});

test('bridge: attach registers exactly zs_bridge and zs_studio_call', async (t) => {
  const bridge = await startFakeBridge({
    onFrame(request, { reply }) {
      if (request.type === 'ping') reply({ type: 'pong', id: request.id });
    },
  });
  t.after(() => bridge.close());

  const registered = [];
  const disposed = [];
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return () => disposed.push(definition.name);
      },
    },
  };
  const config = bridgeConfig(bridge.port);
  const api = { config, log() {}, logError() {} };

  const dispose = await attach(ctx, api);
  assert.deepEqual(registered.map((tool) => tool.name).sort(), ['zs_bridge', 'zs_studio_call']);
  for (const tool of registered) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.parameters.type, 'object');
    assert.equal(typeof tool.output.render, 'function');
    assert.equal(typeof tool.execute, 'function');
  }

  const status = await api.status();
  assert.equal(typeof status.bridge, 'object');
  assert.equal(status.bridge.reachable, true);
  assert.equal(status.bridge.port, bridge.port);

  const rendered = registered[0].output.render({}, JSON.stringify({ ok: true }));
  assert.deepEqual(rendered, [{ type: 'text', text: '{"ok":true}' }]);

  await dispose();
  assert.deepEqual(disposed.sort(), ['zs_bridge', 'zs_studio_call']);
});

test('bridge: attach keeps a failing base status from breaking zs_status', async () => {
  const port = await closedPort();
  const api = {
    config: bridgeConfig(port),
    log() {},
    logError() {},
    status: async () => {
      throw new Error('kit exploded');
    },
  };
  const dispose = await attach({}, api);
  const status = await api.status();
  assert.equal(status.ok, false);
  assert.equal(status.error.code, 'STATUS_FAILED');
  assert.equal(typeof status.bridge, 'object');
  await dispose();
});
