'use strict';

/**
 * Zero-CDP Dreamina Bridge Host.
 *
 * Launches AliasMode Chromium 155 strictly WITHOUT `--remote-debugging-port`,
 * Playwright, or Patchright. Communicates exclusively with a silent private MV3
 * extension over an authenticated loopback WebSocket (`127.0.0.1`) so:
 *   - zero CDP / Runtime.enable footprints exist,
 *   - upstream authenticated HTTP/SOCKS5 proxies work via `startLocalProxyRelay`,
 *   - every `mweb/v1` / `commerce/v1` call runs natively inside the Dreamina page
 *     (`world: "MAIN"`) so `webmssdk` signs `msToken`, `X-Bogus`, and `X-Gnarly`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  buildAliasModeLaunchSpec,
  spawnZeroCdpAliasMode,
} = require('./aliasmode-launch');
const { checkEgress, resolveEgress } = require('./egress');
const { auditFingerprintCoherence } = require('./fingerprint-guard');
const { startLocalProxyRelay } = require('./local-proxy-relay');
const { Rfc6455Socket, WS_GUID } = require('./ws-socket');



const EXTENSION_SRC_DIR = path.join(__dirname, '..', '..', 'extensions', 'dreamina-bridge');

function materializeExtensionRuntimeDir(baseDir, cfg) {
  fs.mkdirSync(baseDir, { recursive: true });
  fs.copyFileSync(path.join(EXTENSION_SRC_DIR, 'manifest.json'), path.join(baseDir, 'manifest.json'));
  fs.copyFileSync(path.join(EXTENSION_SRC_DIR, 'background.js'), path.join(baseDir, 'background.js'));
  fs.writeFileSync(path.join(baseDir, 'runtime-config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  return baseDir;
}

class DreaminaBridgeSession {
  /**
   * @param {object} options
   * @param {string} options.profileId
   * @param {string} [options.userDataDir]
   * @param {string} [options.proxy] Proxy URL or named egress profile
   * @param {string} [options.proxyCountry] Two-letter country code (e.g. 'DE', 'US')
   * @param {string} [options.expectedExitIp] Expected proxy exit IP (optional)
   * @param {boolean} [options.headless=true]
   * @param {boolean} [options.captureEnabled=false]
   * @param {string} [options.platform]
   * @param {string} [options.timezone]
   * @param {string} [options.locale]
   * @param {string} [options.screenResolution]
   */
  constructor(options = {}) {
    if (!options.profileId || typeof options.profileId !== 'string') {
      throw new Error('[DreaminaBridge] profileId is required');
    }
    this.profileId = options.profileId.trim();
    this.userDataDir = options.userDataDir || path.join(process.cwd(), 'data', 'dreamina-profiles', this.profileId);
    this.proxyInput = options.proxy || null;
    this.proxyCountry = options.proxyCountry ? String(options.proxyCountry).trim().toUpperCase() : undefined;
    this.expectedExitIp = options.expectedExitIp ? String(options.expectedExitIp).trim() : null;
    const defaultHeadless =
      process.env.DREAMINA_HEADLESS === 'true'
        ? true
        : process.env.DREAMINA_HEADLESS === 'false'
        ? false
        : process.platform === 'win32' || process.platform === 'darwin'
        ? false
        : Boolean(process.env.DISPLAY)
        ? false
        : true;
    this.headless = options.headless !== undefined ? Boolean(options.headless) : defaultHeadless;
    this.captureEnabled = Boolean(options.captureEnabled);
    this.platform = options.platform;
    this.timezone = options.timezone;
    this.locale = options.locale;
    this.screenResolution = options.screenResolution;
    this.executablePath = options.executablePath;

    this._token = crypto.randomBytes(24).toString('hex');
    this._httpServer = null;
    this._sockets = new Set();
    this._closing = false;
    this._activeWs = null;
    this._pending = new Map();
    this._nextRpcId = 1;
    this._relay = null;
    this._browserProc = null;
    this._extDir = null;
    this._spec = null;
    this._capturedRequests = [];
    this._captureListeners = new Set();
    this._readyResolvers = [];
  }

  onCapturedRequest(listener) {
    this._captureListeners.add(listener);
    return () => this._captureListeners.delete(listener);
  }

  getCapturedRequests() {
    return this._capturedRequests.slice();
  }

  /**
   * Resolves & pre-flights the upstream proxy, ensuring zero host-IP leaks when a proxy is bound.
   */
  async verifyEgressBeforeStart() {
    if (!this.proxyInput) {
      return { proxyUrl: null, exitIp: this.expectedExitIp };
    }

    const resolved = resolveEgress(this.proxyInput);
    if (!resolved || !resolved.proxy || !resolved.proxy.server) {
      throw new Error('[DreaminaBridge] Requested proxy did not resolve to a per-context proxy endpoint');
    }

    const u = new URL(resolved.proxy.server);
    if (resolved.proxy.username) u.username = resolved.proxy.username;
    if (resolved.proxy.password) u.password = resolved.proxy.password;
    const fullProxyUrl = u.toString();

    const preflight = await checkEgress(this.proxyInput, {
      ...(this.expectedExitIp ? { expectIp: this.expectedExitIp } : {}),
    });
    if (!preflight.ok || !preflight.ip) {
      throw new Error(`[DreaminaBridge] Proxy pre-flight failed (${preflight.code || 'ERROR'}): ${preflight.error}`);
    }

    // Also probe direct host IP to refuse accidental host-IP exit via bad upstream routing
    const directCheck = await checkEgress('direct', { timeoutMs: 6000 }).catch(() => null);
    if (directCheck && directCheck.ok && directCheck.ip && directCheck.ip === preflight.ip) {
      throw new Error(`[DreaminaBridge] Refusing launch: proxy exit IP ${preflight.ip} matches host direct IP`);
    }

    this.expectedExitIp = preflight.ip;
    return { proxyUrl: fullProxyUrl, exitIp: preflight.ip };
  }

  async _startBridgeServer() {
    if (this._httpServer) return;

    this._httpServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });

    this._httpServer.on('connection', (socket) => {
      if (this._closing) {
        socket.destroy();
        return;
      }
      this._sockets.add(socket);
      socket.once('close', () => this._sockets.delete(socket));
    });

    this._httpServer.on('upgrade', (req, socket, head) => {
      if (this._closing) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        socket.destroy();
        return;
      }
      this._sockets.add(socket);
      socket.once('close', () => this._sockets.delete(socket));
      let reqToken = '';
      try {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        reqToken = parsed.searchParams.get('token') || '';
      } catch {
        reqToken = '';
      }
      if (!reqToken || reqToken !== this._token) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
      const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );

      const ws = new Rfc6455Socket(null, { isClient: false });
      ws.readyState = Rfc6455Socket.OPEN;
      this._activeWs = ws;

      ws.on('message', (buf) => {
        let msg;
        try {
          msg = JSON.parse(buf.toString('utf8'));
        } catch {
          return;
        }

        if (msg && msg.type === 'hello') {
          while (this._readyResolvers.length > 0) {
            const resolve = this._readyResolvers.shift();
            resolve(true);
          }
          return;
        }

        if (msg && msg.type === 'captured_request') {
          this._capturedRequests.push(msg.payload);
          if (this._capturedRequests.length > 200) this._capturedRequests.shift();
          for (const cb of this._captureListeners) {
            try { cb(msg.payload); } catch { /* ignore listener errors */ }
          }
          return;
        }

        if (msg && Number.isInteger(msg.id) && this._pending.has(msg.id)) {
          const entry = this._pending.get(msg.id);
          this._pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.error || 'Bridge RPC error'));
        }
      });

      ws.on('close', () => {
        if (this._activeWs === ws) this._activeWs = null;
      });

      ws._attachSocket(socket, head);
    });

    await new Promise((resolve, reject) => {
      this._httpServer.once('listening', resolve);
      this._httpServer.once('error', reject);
      this._httpServer.listen(0, '127.0.0.1');
    });
  }

  /**
   * Starts Zero-CDP AliasMode Chromium 155 + relay + extension bridge.
   */
  async start(options = {}) {
    if (this._browserProc) {
      throw new Error('[DreaminaBridge] Session already started');
    }

    const skipPreflight = Boolean(options.skipProxyPreflight);
    let resolvedProxyUrl = null;
    if (this.proxyInput) {
      if (skipPreflight) {
        const res = resolveEgress(this.proxyInput);
        if (res && res.proxy && res.proxy.server) {
          const u = new URL(res.proxy.server);
          if (res.proxy.username) u.username = res.proxy.username;
          if (res.proxy.password) u.password = res.proxy.password;
          resolvedProxyUrl = u.toString();
        }
      } else {
        const verified = await this.verifyEgressBeforeStart();
        resolvedProxyUrl = verified.proxyUrl;
      }
    }

    await this._startBridgeServer();
    const bridgePort = this._httpServer.address().port;

    if (resolvedProxyUrl) {
      this._relay = await startLocalProxyRelay(resolvedProxyUrl);
    }

    this._spec = buildAliasModeLaunchSpec(this.profileId, {
      executablePath: this.executablePath,
      platform: this.platform,
      proxyCountry: this.proxyCountry,
      timezone: this.timezone,
      locale: this.locale,
      screenResolution: this.screenResolution,
      expectedExitIp: this.expectedExitIp,
      proxy: resolvedProxyUrl,
      hasProxy: Boolean(resolvedProxyUrl),
    });

    const tmpExtRoot = fs.mkdtempSync(path.join(os.tmpdir(), `dreamina-ext-${this.profileId}-`));
    this._extDir = materializeExtensionRuntimeDir(tmpExtRoot, {
      bridgeWsUrl: `ws://127.0.0.1:${bridgePort}`,
      token: this._token,
      profileId: this.profileId,
      captureEnabled: this.captureEnabled,
    });

    if (typeof options.onPreparedLaunch === 'function') {
      const args = [
        `--user-data-dir=${this.userDataDir}`,
        ...this._spec.args.filter((a) => !a.startsWith('--headless') && !a.startsWith('--remote-debugging')),
      ];
      if (this.headless) args.push('--headless=new');
      if (this._relay) {
        args.push(`--proxy-server=${this._relay.relayUrl}`, '--proxy-bypass-list=127.0.0.1,localhost');
      }
      args.push(`--load-extension=${this._extDir}`, `--disable-extensions-except=${this._extDir}`);
      if (options.startUrl) args.push(options.startUrl);
      await options.onPreparedLaunch({ executablePath: this._spec.executablePath, args });
    } else {
      this._browserProc = spawnZeroCdpAliasMode(this.userDataDir, this._spec, {
        headless: this.headless,
        relayUrl: this._relay ? this._relay.relayUrl : null,
        extensionDir: this._extDir,
        startUrl: options.startUrl || 'about:blank',
      });
    }

    const timeoutMs = Number(options.startupTimeoutMs) || 60000;
    await this.waitForExtensionReady(timeoutMs);
    return {
      profileId: this.profileId,
      pid: this._browserProc ? this._browserProc.child.pid : null,
      spec: this._spec,
      relayUrl: this._relay ? this._relay.relayUrl : null,
      zeroCdp: true,
    };
  }

  async waitForExtensionReady(timeoutMs = 15000) {
    if (this._activeWs && this._activeWs.readyState === Rfc6455Socket.OPEN) {
      return true;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const tail = this._browserProc ? this._browserProc.getStderrTail() : '';
        reject(new Error(`[DreaminaBridge] Extension did not connect within ${timeoutMs}ms. ${tail.slice(0, 300)}`));
      }, timeoutMs);
      this._readyResolvers.push((ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
    });
  }

  call(method, params = {}, timeoutMs = 20000) {
    if (!this._activeWs || this._activeWs.readyState !== Rfc6455Socket.OPEN) {
      return Promise.reject(new Error(`[DreaminaBridge] Extension WebSocket not connected (method=${method})`));
    }
    const id = this._nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`[DreaminaBridge] RPC timeout after ${timeoutMs}ms (method=${method})`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      this._activeWs.send(JSON.stringify({ id, method, params }));
    });
  }

  async navigateOrOpen(url, matchPrefix, opts = {}) {
    return this.call(
      'navigate_or_open',
      {
        url,
        matchPrefix,
        forceReload: Boolean(opts && opts.forceReload),
      },
      35000
    );
  }

  async seedCookies(cookies) {
    return this.call('set_cookies', { cookies });
  }

  async getCookies(domain = 'capcut.com') {
    return this.call('get_cookies', { domain });
  }

  async exportCookies(domain = 'capcut.com') {
    return this.call('get_cookies', { domain, includeValues: true });
  }

  async probeFingerprintAndAudit(tabId) {
    const probe = await this.call('exec_main', { tabId, action: 'probe_env' });
    const isAliasMode = Boolean(this._spec && this._spec.isAliasMode);
    const coherence = auditFingerprintCoherence(
      {
        ...(isAliasMode ? { chromeMajor: this._spec.chromeMajor } : {}),
        platform:
          this._spec.platform === 'windows'
            ? 'Win32'
            : this._spec.platform === 'macos'
            ? 'MacIntel'
            : 'Linux x86_64',
        hostPlatform: this._spec.hostPlatform,
        ...(isAliasMode && this._spec.proxyCountry ? { proxyCountry: this._spec.proxyCountry } : {}),
        ...(isAliasMode ? { timezone: this._spec.timezone, webglRenderer: this._spec.webglRenderer } : {}),
      },
      probe
    );
    const extraIssues = [];
    if (probe.webdriver !== false) extraIssues.push('WEBDRIVER_EXPOSED');
    if (probe.outerWidth > probe.screenWidth || probe.outerHeight > probe.screenHeight) {
      extraIssues.push(`WINDOW_EXCEEDS_SCREEN(${probe.outerWidth}x${probe.outerHeight}>${probe.screenWidth}x${probe.screenHeight})`);
    }
    return {
      passed: coherence.ok && extraIssues.length === 0,
      violations: [...coherence.violations, ...extraIssues],
      probe,
      coherence,
    };
  }

  async getWebMeta(tabId) {
    return this.call('exec_main', { tabId, action: 'get_web_meta' });
  }

  async loginWithEmail(tabId, { email, password }) {
    return this.call('exec_main', {
      tabId,
      action: 'login_with_email',
      payload: { email, password },
    }, 30000);
  }

  async fetchInPage(tabId, { url, method = 'GET', headers = {}, body = null }, timeoutMs = 30000) {
    return this.call('exec_main', {
      tabId,
      action: 'fetch_json',
      payload: { url, method, headers, body },
    }, timeoutMs);
  }

  async close() {
    if (this._activeWs && this._browserProc) {
      try {
        await this.call('close_browser', {}, 2000);
        const child = this._browserProc.child;
        if (child) {
          for (let i = 0; i < 40 && child.exitCode === null; i++) {
            await new Promise((r) => setTimeout(r, 100));
          }
        }
      } catch {
        // Fallback to browserProc SIGTERM below
      }
    }
    this._closing = true;
    for (const [, pending] of this._pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('DreaminaBridgeSession closed'));
    }
    this._pending.clear();

    if (this._activeWs) {
      try {
        if (typeof this._activeWs.terminate === 'function') this._activeWs.terminate();
        else this._activeWs.close();
      } catch { /* ignore */ }
      this._activeWs = null;
    }
    if (this._browserProc) {
      await this._browserProc.close();
      this._browserProc = null;
    }
    for (const sock of this._sockets) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    this._sockets.clear();

    if (this._relay) {
      await this._relay.close();
      this._relay = null;
    }
    if (this._httpServer) {
      if (typeof this._httpServer.closeAllConnections === 'function') {
        this._httpServer.closeAllConnections();
      }
      await Promise.race([
        new Promise((resolve) => this._httpServer.close(() => resolve())),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      if (typeof this._httpServer.unref === 'function') {
        this._httpServer.unref();
      }
      this._httpServer = null;
    }
    if (this._extDir) {
      try { fs.rmSync(this._extDir, { recursive: true, force: true }); } catch { /* ignore */ }
      this._extDir = null;
    }
  }
}

module.exports = {
  DreaminaBridgeSession,
  materializeExtensionRuntimeDir,
};
