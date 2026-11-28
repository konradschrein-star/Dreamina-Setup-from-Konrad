'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { resolveAliasModeExecutable } = require('../src/lib/aliasmode-launch');
const { DreaminaBridgeSession } = require('../src/lib/dreamina-bridge-host');
const { parseUpstreamSpec, startLocalProxyRelay } = require('../src/lib/local-proxy-relay');

describe('Dreamina Zero-CDP AliasMode Bridge & Loopback Proxy Relay', () => {
  it('parses HTTP and SOCKS5 upstream proxy URLs cleanly without leaking secrets', () => {
    const httpSpec = parseUpstreamSpec('http://user123:pass%21456@194.36.24.10:8080');
    assert.deepEqual(httpSpec, {
      scheme: 'http',
      host: '194.36.24.10',
      port: 8080,
      username: 'user123',
      password: 'pass!456',
    });

    const socksSpec = parseUpstreamSpec('socks5h://u:p@10.20.30.40:1080');
    assert.deepEqual(socksSpec, {
      scheme: 'socks5',
      host: '10.20.30.40',
      port: 1080,
      username: 'u',
      password: 'p',
    });
  });

  it('tunnels HTTP CONNECT through an authenticated upstream HTTP proxy via startLocalProxyRelay', async () => {
    let sawAuthHeader = null;

    // 1. Dummy echo TCP target
    const targetSrv = net.createServer((sock) => {
      sock.once('data', (d) => {
        sock.write(`ECHO:${d.toString('utf8')}`);
        sock.end();
      });
    });
    await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
    const targetPort = targetSrv.address().port;

    // 2. Mock authenticated HTTP CONNECT upstream proxy
    const upstreamProxy = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    upstreamProxy.on('connect', (req, clientSock, head) => {
      sawAuthHeader = req.headers['proxy-authorization'] || null;
      const expected = 'Basic ' + Buffer.from('alice:secretpw').toString('base64');
      if (sawAuthHeader !== expected) {
        clientSock.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        clientSock.destroy();
        return;
      }
      const [h, p] = req.url.split(':');
      const remote = net.connect(Number(p), h, () => {
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) remote.write(head);
        remote.pipe(clientSock);
        clientSock.pipe(remote);
      });
      remote.on('error', () => clientSock.destroy());
      clientSock.on('error', () => remote.destroy());
    });
    await new Promise((r) => upstreamProxy.listen(0, '127.0.0.1', r));
    const upstreamPort = upstreamProxy.address().port;

    const relay = await startLocalProxyRelay(`http://alice:secretpw@127.0.0.1:${upstreamPort}`);
    try {
      const sock = net.connect(relay.port, '127.0.0.1');
      await new Promise((r) => sock.once('connect', r));
      sock.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);

      const handshake = await new Promise((resolve) => {
        sock.once('data', (d) => resolve(d.toString('latin1')));
      });
      assert.match(handshake, /200 Connection Established/);
      sock.write('PING_RELAY');
      const reply = await new Promise((resolve) => {
        sock.once('data', (d) => resolve(d.toString('utf8')));
      });
      assert.equal(reply, 'ECHO:PING_RELAY');
      assert.equal(sawAuthHeader, 'Basic ' + Buffer.from('alice:secretpw').toString('base64'));
      sock.destroy();
    } finally {
      await relay.close();
      await new Promise((r) => upstreamProxy.close(() => r()));
      await new Promise((r) => targetSrv.close(() => r()));
    }
  });

  it('runs local AliasMode Chromium 155 with ZERO CDP/remote-debugging-port via MV3 extension bridge', async (t) => {
    const exe = resolveAliasModeExecutable();
    if (!exe) {
      t.skip('Local AliasMode Chromium executable not installed');
      return;
    }

    const srv = http.createServer((req, res) => {
      if (req.url === '/api/echo' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, echo: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><head><title>ZeroCdpTest</title></head><body>ready</body></html>');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const sitePort = srv.address().port;

    const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'am-zero-cdp-'));
    const session = new DreaminaBridgeSession({
      profileId: 'zero_cdp_test_profile',
      userDataDir: tmpProfile,
      proxyCountry: 'DE',
      screenResolution: '1920x1080',
      captureEnabled: true,
    });

    try {
      const startInfo = await session.start({ startUrl: `http://127.0.0.1:${sitePort}/` });
      assert.equal(startInfo.zeroCdp, true);

      // Strictly confirm ZERO --remote-debugging-port flags were passed
      const launchArgs = session._browserProc.args;
      assert.equal(
        launchArgs.some((a) => a.includes('remote-debugging')),
        false,
        `Must NEVER pass --remote-debugging* in zero-CDP mode, got: ${launchArgs.join(' ')}`
      );

      const nav = await session.navigateOrOpen(`http://127.0.0.1:${sitePort}/`, `http://127.0.0.1:${sitePort}/*`);
      assert.ok(Number.isInteger(nav.tabId));

      // Wait briefly for navigation commit
      await new Promise((r) => setTimeout(r, 800));

      const audit = await session.probeFingerprintAndAudit(nav.tabId);
      assert.equal(audit.passed, true, `Fingerprint audit failed: ${audit.violations.join(', ')}`);
      assert.equal(audit.probe.webdriver, false);
      assert.equal(audit.probe.screenWidth, 1920);
      assert.equal(audit.probe.screenHeight, 1080);
      assert.ok(audit.probe.outerWidth <= audit.probe.screenWidth);
      assert.ok(audit.probe.outerHeight <= audit.probe.screenHeight);
      assert.equal(audit.probe.timezone, 'Europe/Berlin');

      const rpcRes = await session.fetchInPage(nav.tabId, {
        url: '/api/echo',
        method: 'POST',
        body: { job: 'seedance-2.5', duration: 5 },
      });
      assert.equal(rpcRes.status, 200);
      assert.deepEqual(rpcRes.json, { ok: true, echo: { job: 'seedance-2.5', duration: 5 } });

      const ckRes = await session.seedCookies([
        { name: 'sessionid', value: 'test_cookie_val', domain: '.capcut.com', path: '/', httpOnly: true, secure: true },
      ]);
      assert.equal(ckRes.setCount, 1);
      const gotCookies = await session.getCookies('capcut.com');
      assert.equal(gotCookies.some((c) => c.name === 'sessionid' && c.hasValue), true);
    } finally {
      await session.close();
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      await new Promise((r) => srv.close(() => r()));
      const cleanupTimer = setTimeout(() => {
        try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch { /* ignore */ }
      }, 300);
      if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
    }
  });
});
