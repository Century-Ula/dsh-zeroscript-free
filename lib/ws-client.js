// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * lib/ws-client.js — a minimal RFC 6455 WebSocket *client* built on `node:net`.
 *
 * Why hand-rolled instead of the `ws` package:
 *
 *  - The plugin is installed into a user's DeepSeek Harness profile and must not
 *    pull a dependency tree along (package.json intentionally has no
 *    `dependencies`). Everything here is Node core.
 *  - The only peer is `vendor/zeroscript-free/bridge.py`, which speaks a plain
 *    JSON frame protocol: `{"type": "...", "id": n}` request, one reply frame
 *    carrying the same `id`. No subprotocols, no extensions, no permessage-deflate.
 *
 * What IS implemented (enough to be correct, not a general purpose library):
 *
 *  - HTTP/1.1 Upgrade handshake, including `Sec-WebSocket-Accept` verification.
 *  - Client frames are always masked (RFC 6455 §5.3 requires it for clients).
 *  - Payload length branches: 7-bit, 16-bit (`126`) and 64-bit (`127`).
 *  - Fragmented messages (continuation frames reassembled before delivery).
 *  - Control frames: ping is answered with pong, pong and close are surfaced.
 *  - Every failure is a rejected promise or an event, never a thrown stack from
 *    inside a socket callback.
 *
 * NOT implemented, on purpose: binary application messages are delivered as
 * Buffers but the bridge only ever sends text; extensions, per-message
 * compression, redirection, proxies and TLS (`wss:`) are out of scope — the
 * bridge listens on 127.0.0.1.
 */

import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

/** RFC 6455 §1.3 magic GUID used in the handshake accept hash. */
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Frame opcodes we care about (RFC 6455 §5.2). */
export const OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

/** Refuse anything bigger than this before allocating for it. The bridge caps
 * its own frames with `max_size=16MB`; a 32MB ceiling leaves headroom while
 * still making a corrupted length field fail fast instead of OOM-ing. */
export const MAX_PAYLOAD = 32 * 1024 * 1024;

const TEXT_ENCODER = (value) => (typeof value === 'string' ? value : Buffer.from(value ?? '').toString('utf8'));

/**
 * Encode one WebSocket frame.
 *
 * @param {object} options
 * @param {string|Buffer} options.data        payload
 * @param {number} [options.opcode=OPCODE.TEXT]
 * @param {boolean} [options.fin=true]
 * @param {boolean} [options.mask=true]       clients MUST mask; tests pass false for server frames
 * @param {Buffer} [options.maskKey]          injectable for deterministic tests
 * @returns {Buffer}
 */
export function encodeFrame({ data, opcode = OPCODE.TEXT, fin = true, mask = true, maskKey = null }) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  const length = payload.length;

  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`invalid payload length: ${String(length)}`);
  }

  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  if (!mask) {
    return Buffer.concat([header, payload]);
  }

  header[1] |= 0x80;
  const key = maskKey ? Buffer.from(maskKey) : crypto.randomBytes(4);
  if (key.length !== 4) throw new RangeError('maskKey must be exactly 4 bytes');
  const body = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 1) {
    body[i] = payload[i] ^ key[i & 3];
  }
  return Buffer.concat([header, key, body]);
}

/**
 * Decode as many complete frames as `buffer` currently holds.
 *
 * A trailing partial frame is returned in `rest` so the caller can concatenate
 * the next TCP chunk and try again — the usual framing-lite problem.
 *
 * @param {Buffer} buffer
 * @param {{maxPayload?:number}} [options]
 * @returns {{frames:Array<{fin:boolean,opcode:number,masked:boolean,payload:Buffer}>, rest:Buffer}}
 */
export function decodeFrames(buffer, options = {}) {
  const maxPayload = Number(options.maxPayload) > 0 ? Number(options.maxPayload) : MAX_PAYLOAD;
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;

    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      const big = buffer.readBigUInt64BE(cursor);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new RangeError('frame length exceeds Number.MAX_SAFE_INTEGER');
      }
      length = Number(big);
      cursor += 8;
    }

    if (length < 0 || length > maxPayload) {
      throw new RangeError(`frame payload ${length} exceeds the ${maxPayload} byte ceiling`);
    }

    let maskKey = null;
    if (masked) {
      if (cursor + 4 > buffer.length) break;
      maskKey = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }

    if (cursor + length > buffer.length) break;

    let payload = buffer.subarray(cursor, cursor + length);
    if (masked) {
      // Copy: the caller's buffer must not be mutated by XOR in place.
      const unmasked = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) {
        unmasked[i] = payload[i] ^ maskKey[i & 3];
      }
      payload = unmasked;
    }

    frames.push({ fin, opcode, masked, payload });
    offset = cursor + length;
  }

  return { frames, rest: buffer.subarray(offset) };
}

/** `Sec-WebSocket-Accept` for a client key (RFC 6455 §4.2.2). */
export function acceptFor(key) {
  return crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

/** Parse `ws://host:port/path` without pulling in `node:url`. */
export function parseWsUrl(url) {
  const match = /^ws:\/\/(\[[^\]]+\]|[^/:]+)(?::(\d+))?(\/[^\s]*)?$/i.exec(String(url || ''));
  if (!match) {
    throw new TypeError(`expected a ws:// URL, got ${JSON.stringify(String(url))}`);
  }
  const host = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1];
  const port = match[2] ? Number(match[2]) : 80;
  const path = match[3] && match[3] !== '/' ? match[3] : '/';
  return { host, port, path };
}

/** A tiny JSON frame client: one request in flight per `id`, replies matched by id. */
export class WsClient extends EventEmitter {
  #socket;

  #buffer = Buffer.alloc(0);

  #pending = new Map();

  #nextId = 1;

  #fragments = [];

  #fragmentOpcode = 0;

  #closed = false;

  #closeEmitted = false;

  constructor(socket, options = {}) {
    super();
    this.#socket = socket;
    this.url = options.url ?? null;
    this.maxPayload = Number(options.maxPayload) > 0 ? Number(options.maxPayload) : MAX_PAYLOAD;

    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (error) => this.#fail(error));
    socket.on('close', () => this.#onClose());

    // Feed whatever arrived in the same TCP read as the 101 response.
    if (options.rest && options.rest.length > 0) {
      this.#onData(options.rest);
    }
  }

  /** True once the socket is closed for any reason. */
  get closed() {
    return this.#closed;
  }

  /** Send one raw text frame. */
  sendText(text) {
    if (this.#closed) throw new Error('WebSocket is closed');
    this.#socket.write(encodeFrame({ data: text, opcode: OPCODE.TEXT }));
  }

  /**
   * Send `{type, ...payload}` with a fresh id and resolve with the reply frame
   * that carries the same id. Rejects on timeout or a premature close.
   *
   * @param {object} payload
   * @param {{timeoutMs?:number, id?:number}} [options]
   */
  request(payload, options = {}) {
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;
    const id = Number.isInteger(options.id) ? options.id : this.#nextId++;

    return new Promise((resolve, reject) => {
      if (this.#closed) {
        reject(errWith('CLOSED', 'WebSocket closed before the request was sent'));
        return;
      }

      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(errWith('TIMEOUT', `no reply to "${payload?.type ?? 'request'}" within ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();

      this.#pending.set(id, { resolve, reject, timer });

      try {
        this.sendText(JSON.stringify({ ...payload, id }));
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  /** Send a close frame and drop the socket. Safe to call twice. */
  close(code = 1000) {
    if (this.#closed) return;
    const reason = Buffer.alloc(2);
    reason.writeUInt16BE(code, 0);
    try {
      this.#socket.write(encodeFrame({ data: reason, opcode: OPCODE.CLOSE }));
    } catch {
      /* the peer is gone; nothing to flush */
    }
    this.#closed = true;
    this.#socket.end();
    // Do not wait for the graceful FIN: a half-dead peer is exactly the case
    // the caller is trying to escape.
    const socket = this.#socket;
    setTimeout(() => {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }, 250).unref?.();
  }

  #onData(chunk) {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);

    let decoded;
    try {
      decoded = decodeFrames(this.#buffer, { maxPayload: this.maxPayload });
    } catch (error) {
      this.#fail(error);
      return;
    }
    this.#buffer = decoded.rest;

    for (const frame of decoded.frames) {
      if (this.#closed) return;
      this.#handleFrame(frame);
    }
  }

  #handleFrame(frame) {
    const { opcode, payload, fin } = frame;

    if (opcode === OPCODE.PING) {
      try {
        this.#socket.write(encodeFrame({ data: payload, opcode: OPCODE.PONG }));
      } catch {
        /* peer vanished */
      }
      return;
    }
    if (opcode === OPCODE.PONG) {
      this.emit('pong', payload);
      return;
    }
    if (opcode === OPCODE.CLOSE) {
      this.#closed = true;
      if (!this.#socket.destroyed) {
        try {
          this.#socket.end(encodeFrame({ data: payload.subarray(0, 2), opcode: OPCODE.CLOSE }));
        } catch {
          /* ignore */
        }
      }
      this.#rejectAll(errWith('CLOSED', 'peer closed the WebSocket'));
      this.#emitClose(payload.length >= 2 ? payload.readUInt16BE(0) : 1005);
      return;
    }

    // Data frame: TEXT / BINARY / CONTINUATION.
    this.#fragments.push(payload);
    if (!fin) {
      if (opcode !== OPCODE.CONTINUATION) this.#fragmentOpcode = opcode;
      return;
    }

    const whole = this.#fragments.length === 1 ? this.#fragments[0] : Buffer.concat(this.#fragments);
    const isText = (this.#fragmentOpcode || opcode) === OPCODE.TEXT;
    this.#fragments = [];
    this.#fragmentOpcode = 0;

    let text;
    if (isText) {
      text = whole.toString('utf8');
      this.emit('message', text);
    } else {
      this.emit('binary', whole);
    }

    if (text === undefined) return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.emit('text', text);
      return;
    }
    const id = Number.isInteger(parsed?.id) ? parsed.id : null;
    if (id === null) {
      this.emit('frame', parsed);
      return;
    }
    const waiter = this.#pending.get(id);
    if (!waiter) {
      this.emit('frame', parsed);
      return;
    }
    this.#pending.delete(id);
    clearTimeout(waiter.timer);
    waiter.resolve(parsed);
  }

  #onClose() {
    if (this.#closed && this.#pending.size === 0) {
      this.#emitClose(1005);
      return;
    }
    this.#closed = true;
    this.#rejectAll(errWith('CLOSED', 'WebSocket closed before a reply arrived'));
    this.#emitClose(1006);
  }

  #emitClose(code) {
    if (this.#closeEmitted) return;
    this.#closeEmitted = true;
    this.emit('close', { code });
  }

  #fail(error) {
    this.#closed = true;
    this.#rejectAll(error);
    if (this.listenerCount('error') > 0) this.emit('error', error);
    this.#emitClose(1006);
  }

  #rejectAll(error) {
    for (const [, waiter] of this.#pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.#pending.clear();
  }
}

/** Build an Error carrying a machine-readable `code`. */
export function errWith(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Open a client connection.
 *
 * @param {string} url                      `ws://127.0.0.1:17613`
 * @param {{timeoutMs?:number, headers?:Record<string,string>}} [options]
 * @returns {Promise<WsClient>}
 */
export function connect(url, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;
  const { host, port, path } = parseWsUrl(url);
  const key = crypto.randomBytes(16).toString('base64');
  const expected = acceptFor(key);

  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.connect({ host, port });
    let raw = Buffer.alloc(0);

    const timer = setTimeout(() => {
      finish(errWith('TIMEOUT', `WebSocket handshake with ${url} did not finish within ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (error, client) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        socket.removeAllListeners();
        socket.on('error', () => {});
        socket.destroy();
        reject(error);
        return;
      }
      resolve(client);
    };

    const onError = (error) => {
      const code = error?.code === 'ECONNREFUSED'
        ? 'CONNECT_REFUSED'
        : error?.code === 'ETIMEDOUT'
          ? 'CONNECT_TIMEOUT'
          : error?.code === 'ENOTFOUND'
            ? 'CONNECT_UNKNOWN_HOST'
            : 'CONNECT_FAILED';
      finish(errWith(code, `${url}: ${error?.message ?? error}`));
    };

    socket.once('error', onError);
    socket.once('connect', () => {
      const extra = Object.entries(options.headers ?? {})
        .map(([name, value]) => `${name}: ${value}\r\n`)
        .join('');
      const request =
        `GET ${path} HTTP/1.1\r\n` +
        `Host: ${host}:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n' +
        `${extra}\r\n`;
      socket.write(request);
    });

    const onHandshakeData = (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      const boundary = raw.indexOf('\r\n\r\n');
      if (boundary === -1) {
        if (raw.length > 64 * 1024) {
          socket.removeListener('data', onHandshakeData);
          finish(errWith('HANDSHAKE_FAILED', `${url}: response headers exceeded 64 KiB`));
        }
        return;
      }

      socket.removeListener('data', onHandshakeData);
      socket.removeListener('error', onError);

      const head = raw.subarray(0, boundary).toString('latin1');
      const rest = raw.subarray(boundary + 4);
      const lines = head.split('\r\n');
      const statusLine = lines.shift() ?? '';
      if (!/^HTTP\/1\.[01] 101\b/.test(statusLine)) {
        finish(errWith('HANDSHAKE_FAILED', `${url}: expected "101 Switching Protocols", got "${statusLine.slice(0, 120)}"`));
        return;
      }

      const headers = new Map();
      for (const line of lines) {
        const at = line.indexOf(':');
        if (at <= 0) continue;
        headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
      }

      const upgrade = (headers.get('upgrade') ?? '').toLowerCase();
      if (upgrade !== 'websocket') {
        finish(errWith('HANDSHAKE_FAILED', `${url}: 101 without "Upgrade: websocket"`));
        return;
      }
      if (headers.get('sec-websocket-accept') !== expected) {
        finish(errWith('HANDSHAKE_FAILED', `${url}: Sec-WebSocket-Accept mismatch`));
        return;
      }

      finish(null, new WsClient(socket, { url, rest }));
    };

    socket.on('data', onHandshakeData);
  });
}
