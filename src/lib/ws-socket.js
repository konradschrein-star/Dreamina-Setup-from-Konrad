'use strict';

/**
 * Minimal Zero-Dependency RFC 6455 WebSocket Transport.
 * Used exclusively on 127.0.0.1 loopback between Node and the private MV3 extension.
 */

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const WS_STATE_CONNECTING = 0;
const WS_STATE_OPEN = 1;
const WS_STATE_CLOSING = 2;
const WS_STATE_CLOSED = 3;

function encodeRfc6455Frame(opcode, payload, mask) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = body.length;
  const maskBit = mask ? 0x80 : 0x00;

  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = maskBit | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  if (!mask) {
    return len === 0 ? header : Buffer.concat([header, body], header.length + len);
  }

  const maskKey = crypto.randomBytes(4);
  const maskedBody = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    maskedBody[i] = body[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, maskedBody], header.length + 4 + len);
}

class Rfc6455Socket extends EventEmitter {
  constructor(socket, options = {}) {
    super();
    this._socket = socket || null;
    this._isClient = Boolean(options && options.isClient);
    this._maxPayload =
      options && typeof options.maxPayload === 'number' && options.maxPayload > 0
        ? options.maxPayload
        : MAX_PAYLOAD_BYTES;
    this.readyState = socket ? WS_STATE_OPEN : WS_STATE_CONNECTING;

    this._buffer = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];
    this._fragBytes = 0;
    this._closeEmitted = false;

    if (socket) {
      this._attachSocket(socket, null);
    }
  }

  _attachSocket(socket, head) {
    this._socket = socket;
    try {
      socket.setNoDelay(true);
    } catch {
      // Ignore if socket does not support setNoDelay
    }

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => {
      this._emitErrorSafely(err);
      this._finalizeClose(1006, '');
    });
    socket.on('close', () => this._finalizeClose(1006, ''));
    socket.on('end', () => this._finalizeClose(1006, ''));

    if (head && head.length > 0) {
      this._onData(head);
    }
  }

  _emitErrorSafely(err) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
  }

  _onData(chunk) {
    if (!chunk || chunk.length === 0 || this.readyState === WS_STATE_CLOSED) return;
    this._buffer =
      this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk], this._buffer.length + chunk.length);

    while (this._buffer.length >= 2 && this.readyState !== WS_STATE_CLOSED) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      let offset = 2;
      let payloadLen = len7;

      if (len7 === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (len7 === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this._maxPayload)) {
          this._emitErrorSafely(new Error(`WebSocket frame exceeded maxPayload (${this._maxPayload} bytes)`));
          this.close(1009, 'Message too big');
          this.terminate();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this._maxPayload) {
        this._emitErrorSafely(new Error(`WebSocket frame exceeded maxPayload (${this._maxPayload} bytes)`));
        this.close(1009, 'Message too big');
        this.terminate();
        return;
      }

      const headerLen = offset + (masked ? 4 : 0);
      if (this._buffer.length < headerLen + payloadLen) return;

      let payload;
      if (masked) {
        const maskOffset = offset;
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = this._buffer[headerLen + i] ^ this._buffer[maskOffset + (i & 3)];
        }
      } else {
        payload = Buffer.from(this._buffer.subarray(headerLen, headerLen + payloadLen));
      }

      const consumed = headerLen + payloadLen;
      this._buffer = consumed === this._buffer.length ? Buffer.alloc(0) : this._buffer.subarray(consumed);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (this.readyState === WS_STATE_OPEN) {
          this.readyState = WS_STATE_CLOSING;
          const replyPayload = Buffer.allocUnsafe(2);
          replyPayload.writeUInt16BE(code === 1005 ? 1000 : code, 0);
          this._writeRaw(encodeRfc6455Frame(0x8, replyPayload, this._isClient));
        }
        this._finalizeClose(code, reason);
        return;
      }

      if (opcode === 0x9) {
        if (this.readyState === WS_STATE_OPEN) {
          this._writeRaw(encodeRfc6455Frame(0x0a, payload, this._isClient));
        }
        this.emit('ping', payload);
        continue;
      }

      if (opcode === 0x0a) {
        this.emit('pong', payload);
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.emit('message', payload, opcode === 0x2);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
          this._fragBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x0) {
        this._fragBytes += payload.length;
        if (this._fragBytes > this._maxPayload) {
          this._emitErrorSafely(new Error(`Fragmented WebSocket message exceeded maxPayload (${this._maxPayload} bytes)`));
          this.close(1009, 'Message too big');
          this.terminate();
          return;
        }
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks, this._fragBytes);
          const isBinary = this._fragOpcode === 0x2;
          this._fragOpcode = 0;
          this._fragChunks = [];
          this._fragBytes = 0;
          this.emit('message', full, isBinary);
        }
      }
    }
  }

  _writeRaw(frame) {
    if (!this._socket || this._socket.destroyed) return;
    try {
      this._socket.write(frame);
    } catch (err) {
      this._emitErrorSafely(err);
    }
  }

  send(data, opts = {}) {
    if (this.readyState !== WS_STATE_OPEN) return;
    const isBinary =
      opts && typeof opts.binary === 'boolean' ? opts.binary : typeof data !== 'string';
    const buf = Buffer.isBuffer(data)
      ? data
      : typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : Buffer.from(data);
    this._writeRaw(encodeRfc6455Frame(isBinary ? 0x2 : 0x1, buf, this._isClient));
  }

  ping(data) {
    if (this.readyState !== WS_STATE_OPEN) return;
    const buf = data ? (Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')) : Buffer.alloc(0);
    this._writeRaw(encodeRfc6455Frame(0x9, buf, this._isClient));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === WS_STATE_CLOSED || this.readyState === WS_STATE_CLOSING) return;
    const prevState = this.readyState;
    this.readyState = WS_STATE_CLOSING;
    if (prevState === WS_STATE_OPEN && this._socket && !this._socket.destroyed) {
      const reasonBuf = reason ? Buffer.from(String(reason).slice(0, 120), 'utf8') : Buffer.alloc(0);
      const closePayload = Buffer.allocUnsafe(2 + reasonBuf.length);
      closePayload.writeUInt16BE(code, 0);
      if (reasonBuf.length > 0) reasonBuf.copy(closePayload, 2);
      this._writeRaw(encodeRfc6455Frame(0x8, closePayload, this._isClient));
      try { this._socket.end(); } catch { /* ignore */ }
    } else {
      this.terminate();
    }
  }

  terminate() {
    if (this._socket && !this._socket.destroyed) {
      try { this._socket.destroy(); } catch { /* ignore */ }
    }
    this._finalizeClose(1006, '');
  }

  _finalizeClose(code, reason) {
    this.readyState = WS_STATE_CLOSED;
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this._buffer = Buffer.alloc(0);
    this._fragChunks = [];
    this.emit('close', code, reason);
  }
}

Rfc6455Socket.CONNECTING = WS_STATE_CONNECTING;
Rfc6455Socket.OPEN = WS_STATE_OPEN;
Rfc6455Socket.CLOSING = WS_STATE_CLOSING;
Rfc6455Socket.CLOSED = WS_STATE_CLOSED;

module.exports = {
  Rfc6455Socket,
  WS_GUID,
};
