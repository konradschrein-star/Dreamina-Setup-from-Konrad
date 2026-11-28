'use strict';

/**
 * Local Loopback Proxy Auth Relay.
 *
 * Exposes a bind-127.0.0.1 HTTP/HTTPS CONNECT proxy that bridges Chromium's
 * unauthenticated `--proxy-server=http://127.0.0.1:<port>` to authenticated
 * upstream HTTP, HTTPS, or SOCKS5/SOCKS5H proxies without exposing credentials
 * in Chromium argv or triggering interactive proxy-auth popups.
 */

const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');

const { parseProxyUrl, redact } = require('./egress');

function normalizeScheme(raw) {
  const s = String(raw || 'http').toLowerCase().replace(/:$/, '');
  if (s === 'socks5h' || s === 'socks') return 'socks5';
  return s;
}

function parseUpstreamSpec(proxyInput) {
  if (!proxyInput) {
    throw new Error('[LocalProxyRelay] proxyInput is required');
  }
  if (typeof proxyInput === 'string') {
    const parsed = parseProxyUrl(proxyInput, 'local-proxy-relay');
    const urlObj = new URL(parsed.server);
    return {
      scheme: normalizeScheme(urlObj.protocol),
      host: urlObj.hostname,
      port: Number.parseInt(urlObj.port, 10) || 80,
      username: parsed.username || '',
      password: parsed.password || '',
    };
  }
  if (typeof proxyInput === 'object' && proxyInput.server) {
    const urlObj = new URL(proxyInput.server);
    return {
      scheme: normalizeScheme(urlObj.protocol),
      host: urlObj.hostname,
      port: Number.parseInt(urlObj.port, 10) || 80,
      username: String(proxyInput.username || ''),
      password: String(proxyInput.password || ''),
    };
  }
  if (typeof proxyInput === 'object' && proxyInput.host && proxyInput.port) {
    return {
      scheme: normalizeScheme(proxyInput.scheme || 'http'),
      host: String(proxyInput.host),
      port: Number.parseInt(proxyInput.port, 10),
      username: String(proxyInput.username || ''),
      password: String(proxyInput.password || ''),
    };
  }
  throw new Error('[LocalProxyRelay] Invalid upstream proxy specification');
}

function readExact(socket, length, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SOCKS5 read timeout'));
    }, timeoutMs);

    const onData = (buf) => {
      chunks.push(buf);
      total += buf.length;
      if (total >= length) {
        const merged = Buffer.concat(chunks);
        const head = merged.subarray(0, length);
        const rest = merged.subarray(length);
        cleanup();
        if (rest.length > 0) socket.unshift(rest);
        resolve(head);
      }
    };
    const onErr = (err) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('SOCKS5 socket closed unexpectedly')); };

    function cleanup() {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('close', onClose);
    }

    socket.on('data', onData);
    socket.on('error', onErr);
    socket.on('close', onClose);
  });
}

async function openUpstreamSocket(upstream, targetHost, targetPort, timeoutMs = 12000) {
  const socket = await new Promise((resolve, reject) => {
    const raw = net.connect({ host: upstream.host, port: upstream.port });
    const timer = setTimeout(() => {
      raw.destroy();
      reject(new Error(`Upstream proxy connect timeout (${upstream.host}:${upstream.port})`));
    }, timeoutMs);
    raw.once('connect', () => { clearTimeout(timer); resolve(raw); });
    raw.once('error', (err) => { clearTimeout(timer); reject(err); });
  });

  if (upstream.scheme === 'socks5') {
    const hasAuth = Boolean(upstream.username || upstream.password);
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const methodChoice = await readExact(socket, 2, timeoutMs);
    if (methodChoice[0] !== 0x05 || methodChoice[1] === 0xff) {
      socket.destroy();
      throw new Error('SOCKS5 upstream rejected auth methods');
    }
    if (methodChoice[1] === 0x02) {
      const uBuf = Buffer.from(upstream.username, 'utf8');
      const pBuf = Buffer.from(upstream.password, 'utf8');
      const authPkt = Buffer.concat([
        Buffer.from([0x01, uBuf.length]),
        uBuf,
        Buffer.from([pBuf.length]),
        pBuf,
      ]);
      socket.write(authPkt);
      const authResp = await readExact(socket, 2, timeoutMs);
      if (authResp[1] !== 0x00) {
        socket.destroy();
        throw new Error('SOCKS5 authentication failed');
      }
    }

    const hostBuf = Buffer.from(targetHost, 'utf8');
    const portBuf = Buffer.allocUnsafe(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const reqPkt = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
      hostBuf,
      portBuf,
    ]);
    socket.write(reqPkt);

    const hdr = await readExact(socket, 4, timeoutMs);
    if (hdr[1] !== 0x00) {
      socket.destroy();
      throw new Error(`SOCKS5 CONNECT failed with code 0x${hdr[1].toString(16)}`);
    }
    const atyp = hdr[3];
    if (atyp === 0x01) await readExact(socket, 6, timeoutMs);
    else if (atyp === 0x04) await readExact(socket, 18, timeoutMs);
    else if (atyp === 0x03) {
      const lenBuf = await readExact(socket, 1, timeoutMs);
      await readExact(socket, lenBuf[0] + 2, timeoutMs);
    }
    return socket;
  }

  let transport = socket;
  if (upstream.scheme === 'https') {
    transport = await new Promise((resolve, reject) => {
      const wrapped = tls.connect({ socket, servername: upstream.host }, () => resolve(wrapped));
      wrapped.once('error', reject);
    });
  }

  const authHeader = upstream.username || upstream.password
    ? `Proxy-Authorization: Basic ${Buffer.from(`${upstream.username}:${upstream.password}`).toString('base64')}\r\n`
    : '';
  const connectReq =
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
    `Host: ${targetHost}:${targetPort}\r\n` +
    `${authHeader}` +
    `Proxy-Connection: keep-alive\r\n\r\n`;

  transport.write(connectReq);

  await new Promise((resolve, reject) => {
    const chunks = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('HTTP CONNECT timeout'));
    }, timeoutMs);
    const onData = (buf) => {
      chunks.push(buf);
      const text = Buffer.concat(chunks).toString('latin1');
      const idx = text.indexOf('\r\n\r\n');
      if (idx !== -1) {
        const statusLine = text.slice(0, text.indexOf('\r\n'));
        const leftover = Buffer.concat(chunks).subarray(idx + 4);
        cleanup();
        if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
          transport.destroy();
          reject(new Error(`Upstream CONNECT refused: ${statusLine}`));
          return;
        }
        if (leftover.length > 0) transport.unshift(leftover);
        resolve();
      }
    };
    const onErr = (err) => { cleanup(); reject(err); };
    function cleanup() {
      clearTimeout(timer);
      transport.off('data', onData);
      transport.off('error', onErr);
    }
    transport.on('data', onData);
    transport.on('error', onErr);
  });

  return transport;
}

/**
 * Starts an ephemeral 127.0.0.1 HTTP proxy relay pointing to `proxyInput`.
 *
 * @param {string|object} proxyInput
 * @param {{ timeoutMs?: number }} [options={}]
 */
async function startLocalProxyRelay(proxyInput, options = {}) {
  const upstream = parseUpstreamSpec(proxyInput);
  const timeoutMs = Number(options.timeoutMs) || 12000;
  const activeSockets = new Set();

  const server = http.createServer(async (req, res) => {
    // Plain HTTP forward proxy fallback (rare, mostly HTTPS CONNECT is used)
    try {
      const targetUrl = new URL(req.url);
      const port = Number.parseInt(targetUrl.port, 10) || 80;
      const upstreamSock = await openUpstreamSocket(upstream, targetUrl.hostname, port, timeoutMs);
      activeSockets.add(upstreamSock);
      upstreamSock.once('close', () => activeSockets.delete(upstreamSock));

      const reqPath = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`;
      let headerBlock = `${req.method} ${reqPath} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        if (/^proxy-/i.test(k)) continue;
        headerBlock += `${k}: ${v}\r\n`;
      }
      headerBlock += 'Connection: close\r\n\r\n';
      upstreamSock.write(headerBlock);
      req.pipe(upstreamSock);
      req.socket.on('close', () => { if (!upstreamSock.destroyed) upstreamSock.destroy(); });

      const respChunks = [];
      let headersDone = false;
      upstreamSock.on('data', (chunk) => {
        if (headersDone) {
          res.socket?.write(chunk);
          return;
        }
        respChunks.push(chunk);
        const raw = Buffer.concat(respChunks);
        const sep = raw.indexOf('\r\n\r\n');
        if (sep !== -1) {
          headersDone = true;
          res.socket?.write(raw);
          upstreamSock.pipe(res.socket);
        }
      });
      upstreamSock.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
    } catch (err) {
      if (!res.headersSent) res.writeHead(502);
      res.end(redact(err.message));
    }
  });

  server.on('connect', async (req, clientSocket, head) => {
    activeSockets.add(clientSocket);
    clientSocket.once('close', () => activeSockets.delete(clientSocket));

    const lastColon = String(req.url || '').lastIndexOf(':');
    const host = lastColon > 0 ? req.url.slice(0, lastColon).replace(/^\[|\]$/g, '') : req.url;
    const port = lastColon > 0 ? Number.parseInt(req.url.slice(lastColon + 1), 10) || 443 : 443;

    try {
      const upstreamSock = await openUpstreamSocket(upstream, host, port, timeoutMs);
      activeSockets.add(upstreamSock);
      upstreamSock.once('close', () => activeSockets.delete(upstreamSock));

      clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: dreamina-relay\r\n\r\n');
      if (head && head.length > 0) upstreamSock.write(head);

      upstreamSock.pipe(clientSocket);
      clientSocket.pipe(upstreamSock);

      const teardown = () => {
        if (!upstreamSock.destroyed) upstreamSock.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
      };
      upstreamSock.once('error', teardown);
      clientSocket.once('error', teardown);
    } catch {
      try {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      } catch { /* ignore */ }
      clientSocket.destroy();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
    server.listen(0, '127.0.0.1');
  });

  const addr = server.address();
  const relayUrl = `http://127.0.0.1:${addr.port}`;

  return {
    port: addr.port,
    relayUrl,
    upstreamLabel: `${upstream.scheme}://${upstream.host}:${upstream.port}`,
    async close() {
      for (const s of activeSockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      activeSockets.clear();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = {
  parseUpstreamSpec,
  startLocalProxyRelay,
};
