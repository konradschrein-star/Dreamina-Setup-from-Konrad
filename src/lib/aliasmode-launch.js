'use strict';

/**
 * AliasMode Chromium 155 Launch & Fingerprint Spec Builder.
 *
 * Centralizes binary discovery, C++ Blink fingerprint flag generation, geo-coherent
 * timezone/locale resolution, WebRTC leak hardening, Windows Direct3D11/DPI alignment,
 * Preferences cookie persistence hygiene, and runtime fingerprint auditing across
 * Flow and Dreamina/Seedance browser sessions.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  deriveDeterministicFingerprint,
  resolveGeoCoherentTimezone,
  resolveGeoCoherentLocale,
  auditFingerprintCoherence,
} = require('./fingerprint-guard');

const ALIASMODE_DESKTOP_SCREENS = Object.freeze([
  [1920, 1080],
  [1536, 864],
  [1440, 900],
  [1600, 900],
  [2560, 1440],
]);

const DEFAULT_WINDOW_WIDTH_SCALE = 0.65;
const DEFAULT_WINDOW_HEIGHT_SCALE = 0.9;

/**
 * Returns true if `executablePath` points to an AliasMode Chromium binary
 * (Linux `/opt/aliasmode-chromium/chrome` or Desktop `chromium-*-aliasmode.*`).
 *
 * @param {string|null|undefined} executablePath
 * @returns {boolean}
 */
function isAliasModeExecutable(executablePath) {
  const normalized = String(executablePath || '').trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized.includes('aliasmode-chromium') ||
    normalized.includes('com.aliasmode.desktop') ||
    /aliasmode[^\\/]*[\\/]chrome(\.exe)?$/i.test(normalized) ||
    /chromium-[^\\/]*aliasmode/i.test(normalized)
  );
}

/**
 * Resolves the highest-version AliasMode Chromium runtime executable available locally.
 *
 * @param {string|null|undefined} [explicitPath]
 * @returns {string|null}
 */
function resolveAliasModeExecutable(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.CHROME_EXECUTABLE,
    process.env.CHROMIUM_EXECUTABLE,
    process.env.VEOFLOW_CHROME_EXECUTABLE,
    process.env.ALIASMODE_CHROME_EXECUTABLE,
  ];
  for (const raw of candidates) {
    const clean = String(raw || '').trim();
    if (clean && fs.existsSync(clean)) {
      return clean;
    }
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const runtimesDir = path.join(appData, 'com.aliasmode.desktop', 'runtimes');
    if (fs.existsSync(runtimesDir)) {
      try {
        const dirs = fs
          .readdirSync(runtimesDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /chromium-.*aliasmode/i.test(d.name))
          .map((d) => d.name)
          .sort()
          .reverse();
        for (const dir of dirs) {
          const exe = path.join(runtimesDir, dir, 'chrome.exe');
          if (fs.existsSync(exe)) return exe;
        }
      } catch {
        // Ignore directory read error and continue fallback scan
      }
    }
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const pwDir = path.join(localAppData, 'ms-playwright');
    if (fs.existsSync(pwDir)) {
      try {
        const dirs = fs
          .readdirSync(pwDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^chromium-\d+/i.test(d.name))
          .map((d) => d.name)
          .sort()
          .reverse();
        for (const dir of dirs) {
          for (const rel of [path.join('chrome-win64', 'chrome.exe'), path.join('chrome-win', 'chrome.exe')]) {
            const exe = path.join(pwDir, dir, rel);
            if (fs.existsSync(exe)) return exe;
          }
        }
      } catch {
        // Ignore directory read error and continue fallback scan
      }
    }
    for (const winFallback of [
      'C:\\Program Files\\Chromium\\Application\\chrome.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ]) {
      if (fs.existsSync(winFallback)) return winFallback;
    }
  } else if (process.platform === 'darwin') {
    for (const macPath of [
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ]) {
      if (fs.existsSync(macPath)) return macPath;
    }
  } else if (process.platform === 'linux') {
    const linuxPaths = [
      '/opt/aliasmode-chromium/chrome',
      '/usr/local/bin/aliasmode-chromium',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
    ];
    for (const exe of linuxPaths) {
      if (fs.existsSync(exe)) return exe;
    }
  }

  return null;
}

/**
 * Derives a deterministic positive 31-bit integer seed matching AliasMode Desktop's
 * `fingerprint_seed` SQLite schema (`1..2147483647`).
 *
 * @param {string} profileName
 * @returns {number}
 */
function deriveAliasModeSeedInt(profileName) {
  const clean = String(profileName || '').trim().toLowerCase() || 'default';
  const digest = crypto.createHash('sha256').update(`aliasmode-seed-v1:${clean}`).digest();
  const raw = digest.readUInt32BE(0) & 0x7fffffff;
  return raw === 0 ? 1 : raw;
}

/**
 * Maps host or requested platform strings to AliasMode `--fingerprint-platform` values.
 *
 * @param {string} [raw]
 * @returns {'windows'|'macos'|'linux'}
 */
function normalizeAliasModePlatform(raw) {
  const val = String(raw || process.platform || 'win32').trim().toLowerCase();
  if (val === 'win32' || val === 'windows' || val === 'win') return 'windows';
  if (val === 'darwin' || val === 'mac' || val === 'macos' || val === 'osx') return 'macos';
  if (val === 'linux') return 'linux';
  return process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : 'windows';
}

/**
 * Parses `screenResolution` (e.g. `1920x1080`, `1920_1080`, or object) into coherent
 * screen + scaled window dimensions so `outerWidth <= availWidth` always holds.
 *
 * @param {number} seedInt
 * @param {string|{width:number,height:number}} [screenResolution]
 */
function pickAliasModeScreenAndWindow(seedInt, screenResolution) {
  let screenWidth = 1920;
  let screenHeight = 1080;

  if (typeof screenResolution === 'string' && screenResolution.trim()) {
    const parts = screenResolution.trim().split(/[x_*]/i).map((n) => Number.parseInt(n, 10));
    if (Number.isFinite(parts[0]) && parts[0] >= 800 && Number.isFinite(parts[1]) && parts[1] >= 600) {
      screenWidth = parts[0];
      screenHeight = parts[1];
    }
  } else if (screenResolution && typeof screenResolution === 'object') {
    const w = Number(screenResolution.width);
    const h = Number(screenResolution.height);
    if (Number.isFinite(w) && w >= 800 && Number.isFinite(h) && h >= 600) {
      screenWidth = Math.round(w);
      screenHeight = Math.round(h);
    }
  } else {
    const [w, h] = ALIASMODE_DESKTOP_SCREENS[Math.abs(seedInt) % ALIASMODE_DESKTOP_SCREENS.length];
    screenWidth = w;
    screenHeight = h;
  }

  const windowWidth = Math.min(screenWidth, Math.max(960, Math.round(screenWidth * DEFAULT_WINDOW_WIDTH_SCALE)));
  const windowHeight = Math.min(screenHeight - 40, Math.max(640, Math.round(screenHeight * DEFAULT_WINDOW_HEIGHT_SCALE)));

  return { screenWidth, screenHeight, windowWidth, windowHeight };
}

/**
 * Safely parses a proxy URL (`http://user:pass@host:port` or `socks5://...`) into
 * Playwright / Chromium fields without storing credentials in log output.
 *
 * @param {string|null|undefined} proxyUrl
 */
function parseProxyForChromium(proxyUrl) {
  const raw = String(proxyUrl || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase() || 'http';
    const host = parsed.hostname;
    const port = parsed.port || (scheme === 'https' ? '443' : scheme === 'socks5' ? '1080' : '80');
    if (!host) return null;
    const username = parsed.username ? decodeURIComponent(parsed.username) : '';
    const password = parsed.password ? decodeURIComponent(parsed.password) : '';
    return {
      server: `${scheme}://${host}:${port}`,
      scheme,
      host,
      port: Number.parseInt(port, 10),
      username: username || undefined,
      password: password || undefined,
      hasAuth: Boolean(username || password),
      maskedUrl: `${scheme}://${host}:${port}`,
    };
  } catch {
    return null;
  }
}

/**
 * Builds hardened AliasMode Chromium 155 launch flags + Playwright options matching
 * AliasMode Desktop (`aliasmode-sidecar.exe`) invariants and fixing:
 *  - deterministic uint31 `--fingerprint=<seed>` (matching `profiles.sqlite`)
 *  - OS-matched `--fingerprint-platform` (`windows`/`macos`/`linux`, never hardcoded linux on win32)
 *  - `--fingerprint-noise`, `--fingerprint-screen-width/height`, clamped `--fingerprint-hardware-concurrency`
 *  - `--fingerprint-device-memory`, geo-coherent `--fingerprint-timezone` & `--fingerprint-locale`
 *  - WebRTC leak lock + optional `--fingerprint-webrtc-ip=<exitIp>`
 *  - Win32 Direct3D11/DPI flags (`--ignore-gpu-blocklist`, `--force-device-scale-factor=1`)
 *  - coherent `--window-size` with `viewport: null` to avoid 1280x720 headless override
 *
 * @param {string} profileName
 * @param {object} [options={}]
 */
function buildAliasModeLaunchSpec(profileName, options = {}) {
  const executablePath = resolveAliasModeExecutable(options.executablePath);
  const isAliasMode = options.forceAliasMode === true || isAliasModeExecutable(executablePath);
  const platform = normalizeAliasModePlatform(options.platform || options.hostPlatform || process.platform);
  const guardHostPlatform = platform === 'windows' ? 'win32' : platform === 'macos' ? 'darwin' : 'linux';
  const proxyCountry = options.proxyCountry ? String(options.proxyCountry).trim().toUpperCase() : undefined;

  const seedInt = Number.isInteger(options.seedInt) && options.seedInt > 0
    ? options.seedInt
    : deriveAliasModeSeedInt(profileName);

  const fp = deriveDeterministicFingerprint(profileName, {
    hostPlatform: guardHostPlatform,
    proxyCountry,
    timezone: options.timezone,
    locale: options.locale,
    detectedChromeVersion: options.detectedChromeVersion || '155.0.8059.85',
  });

  const timezone = options.timezone
    ? String(options.timezone).trim()
    : (proxyCountry ? resolveGeoCoherentTimezone(proxyCountry, seedInt) : fp.timezone);
  const localeObj = proxyCountry ? resolveGeoCoherentLocale(proxyCountry, seedInt) : null;
  const locale = options.locale
    ? String(options.locale).trim()
    : (localeObj ? localeObj.locale : fp.locale);

  const hostCores = Math.max(2, os.cpus().length || 8);
  const hardwareConcurrency = Math.min(fp.hardwareConcurrency || 8, hostCores);
  const deviceMemory = Math.min(fp.deviceMemory || 8, 16);
  const screenDims = pickAliasModeScreenAndWindow(seedInt, options.screenResolution);

  const parsedProxy = options.proxy ? parseProxyForChromium(options.proxy) : null;
  const hasProxy = options.hasProxy !== undefined ? Boolean(options.hasProxy) : Boolean(parsedProxy);
  const expectedExitIp = options.expectedExitIp ? String(options.expectedExitIp).trim() : null;
  const headless = options.headless !== undefined ? Boolean(options.headless) : false;

  const includeAliasModeFlags = isAliasMode || !executablePath;
  const args = [
    ...(guardHostPlatform === 'linux' ? ['--no-sandbox'] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--disable-renderer-backgrounding',
    `--window-size=${screenDims.windowWidth},${screenDims.windowHeight}`,
    '--window-position=0,0',
    ...(includeAliasModeFlags
      ? [
          `--fingerprint=${seedInt}`,
          `--fingerprint-platform=${platform}`,
          `--fingerprint-screen-width=${screenDims.screenWidth}`,
          `--fingerprint-screen-height=${screenDims.screenHeight}`,
          `--fingerprint-hardware-concurrency=${hardwareConcurrency}`,
          `--fingerprint-device-memory=${deviceMemory}`,
          `--fingerprint-timezone=${timezone}`,
          `--fingerprint-locale=${locale}`,
          '--fingerprint-noise',
        ]
      : []),
    '--disable-features=DeviceBoundSessions,EnableBoundSessionCredentials',
    '--disk-cache-size=20971520',
    `--force-webrtc-ip-handling-policy=${hasProxy ? 'disable_non_proxied_udp' : 'default_public_interface_only'}`,
  ];

  if (expectedExitIp && includeAliasModeFlags) {
    args.push(`--fingerprint-webrtc-ip=${expectedExitIp}`);
  }
  if (platform === 'windows' && process.platform === 'win32') {
    args.push('--ignore-gpu-blocklist', '--force-device-scale-factor=1');
  } else if (process.platform === 'linux') {
    args.push('--password-store=basic');
  } else if (process.platform === 'darwin') {
    args.push('--use-mock-keychain');
  }
  if (options.useHeadlessNewFlag && headless) {
    args.push('--headless=new');
  }

  return {
    executablePath,
    isAliasMode,
    seedInt,
    platform,
    hostPlatform: guardHostPlatform,
    proxyCountry: proxyCountry || null,
    screenWidth: screenDims.screenWidth,
    screenHeight: screenDims.screenHeight,
    windowWidth: screenDims.windowWidth,
    windowHeight: screenDims.windowHeight,
    hardwareConcurrency,
    deviceMemory,
    timezone,
    locale,
    expectedExitIp,
    chromeMajor: fp.chromeMajor,
    chromeVersion: fp.chromeVersion,
    webglVendor: fp.webglVendor,
    webglRenderer: fp.webglRenderer,
    proxy: parsedProxy,
    viewport: null,
    ignoreDefaultArgs: [
      '--enable-automation',
      '--disable-component-update',
      '--disable-sync',
      '--use-mock-keychain',
    ],
    conflictingArgs: [
      '--disable-sync',
      '--use-mock-keychain',
      '--disable-blink-features=AutomationControlled',
      '--disable-extensions',
      '--disable-component-extensions-with-background-pages',
    ],
    args,
  };
}

/**
 * Ensures `Default/Preferences` in a persistent profile directory sets
 * `session.restore_on_startup = 1` and disables Chrome DICE `signin.allowed`
 * before launch so cold restarts never wipe non-persistent auth cookies.
 *
 * @param {string} userDataDir
 * @returns {boolean} True if Preferences existed and were updated or already clean
 */
function ensurePersistentPrefsClean(userDataDir) {
  if (!userDataDir) return false;
  const prefsPath = path.join(userDataDir, 'Default', 'Preferences');
  if (!fs.existsSync(prefsPath)) return false;

  let parsed;
  try {
    const obj = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    parsed = obj;
  } catch {
    return false;
  }

  const session = parsed.session && typeof parsed.session === 'object' ? parsed.session : {};
  const signin = parsed.signin && typeof parsed.signin === 'object' ? parsed.signin : {};

  if (
    session.restore_on_startup === 1 &&
    signin.allowed === false &&
    signin.allowed_on_next_startup === false
  ) {
    return true;
  }

  parsed.session = { ...session, restore_on_startup: 1 };
  parsed.signin = { ...signin, allowed: false, allowed_on_next_startup: false };

  const tmpPath = `${prefsPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(parsed), 'utf8');
    fs.renameSync(tmpPath, prefsPath);
    return true;
  } catch {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    return false;
  }
}

/**
 * Evaluates live fingerprint invariants on a Playwright/CDP page and checks coherence
 * against a `buildAliasModeLaunchSpec` spec (including screen/window bounds and WebGL).
 *
 * @param {import('playwright').Page} page
 * @param {ReturnType<typeof buildAliasModeLaunchSpec>} spec
 */
async function probeAndAuditAliasModePage(page, spec) {
  const probe = await page.evaluate(async () => {
    let webglVendor = null;
    let webglRenderer = null;
    try {
      const gl = document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl');
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        webglVendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
        webglRenderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      }
    } catch {
      // Ignore WebGL probe failure
    }
    let secChUaPlatform = null;
    if (navigator.userAgentData && navigator.userAgentData.platform) {
      secChUaPlatform = navigator.userAgentData.platform;
    }
    return {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      secChUaPlatform,
      webdriver: navigator.webdriver,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory ?? null,
      language: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      screenWidth: screen.width,
      screenHeight: screen.height,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      devicePixelRatio: window.devicePixelRatio,
      webglVendor,
      webglRenderer,
    };
  });

  const coherence = auditFingerprintCoherence(
    {
      chromeMajor: spec.chromeMajor,
      platform: spec.platform === 'windows' ? 'Win32' : spec.platform === 'macos' ? 'MacIntel' : 'Linux x86_64',
      hostPlatform: spec.hostPlatform,
      proxyCountry: spec.proxyCountry,
      timezone: spec.timezone,
      webglRenderer: spec.webglRenderer,
    },
    probe
  );

  const extraIssues = [];
  if (probe.webdriver !== false) {
    extraIssues.push('WEBDRIVER_EXPOSED');
  }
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

/**
 * Spawns raw AliasMode Chromium with `--remote-debugging-port=0` and returns its
 * loopback DevTools WebSocket URL without Playwright's `1280x720` screen override.
 *
 * @param {string} userDataDir
 * @param {ReturnType<typeof buildAliasModeLaunchSpec>} spec
 * @param {object} [options={}]
 */
async function spawnRawAliasModeForCdp(userDataDir, spec, options = {}) {
  if (!spec.executablePath || !fs.existsSync(spec.executablePath)) {
    throw new Error(`AliasMode Chromium executable not found: ${spec.executablePath || '(unset)'}`);
  }
  fs.mkdirSync(userDataDir, { recursive: true });
  ensurePersistentPrefsClean(userDataDir);

  const args = [
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`,
    ...spec.args.filter((a) => !a.startsWith('--headless')),
  ];
  if (options.headless) {
    args.push('--headless=new');
  }
  if (spec.proxy && !spec.proxy.hasAuth) {
    args.push(`--proxy-server=${spec.proxy.server}`);
  }
  if (options.startUrl) {
    args.push(options.startUrl);
  }

  const child = spawn(spec.executablePath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  });

  const timeoutMs = Number(options.timeoutMs) || 15000;
  const wsUrl = await new Promise((resolve, reject) => {
    const chunks = [];
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`AliasMode Chromium CDP startup timed out after ${timeoutMs}ms: ${Buffer.concat(chunks).toString('utf8').slice(0, 400)}`));
    }, timeoutMs);

    const onData = (buf) => {
      chunks.push(buf);
      const text = Buffer.concat(chunks).toString('utf8');
      const match = text.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        child.stderr.off('data', onData);
        resolve(match[1]);
      }
    };
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`AliasMode Chromium exited prematurely with code ${code}`));
    });
  });

  return {
    child,
    wsUrl,
    async close() {
      try { child.kill(); } catch { /* ignore */ }
    },
  };
}

/**
 * Spawns AliasMode Chromium 155 completely WITHOUT `--remote-debugging-port`
 * (zero CDP / zero DevTools protocol / zero Playwright / zero Patchright),
 * loading an isolated MV3 extension bridge and routing traffic through a
 * local loopback proxy relay when an upstream proxy is configured.
 *
 * @param {string} userDataDir
 * @param {ReturnType<typeof buildAliasModeLaunchSpec>} spec
 * @param {object} [options={}]
 */
function spawnZeroCdpAliasMode(userDataDir, spec, options = {}) {
  if (!spec.executablePath || !fs.existsSync(spec.executablePath)) {
    throw new Error(`AliasMode Chromium executable not found: ${spec.executablePath || '(unset)'}`);
  }
  fs.mkdirSync(userDataDir, { recursive: true });
  ensurePersistentPrefsClean(userDataDir);

  const args = [
    `--user-data-dir=${userDataDir}`,
    ...spec.args.filter((a) => !a.startsWith('--headless') && !a.startsWith('--remote-debugging')),
  ];

  if (options.headless) {
    args.push('--headless=new');
  }
  if (options.relayUrl) {
    args.push(`--proxy-server=${options.relayUrl}`, '--proxy-bypass-list=127.0.0.1,localhost');
  } else if (spec.proxy && !spec.proxy.hasAuth) {
    args.push(`--proxy-server=${spec.proxy.server}`, '--proxy-bypass-list=127.0.0.1,localhost');
  }
  if (options.extensionDir) {
    args.push(`--load-extension=${options.extensionDir}`, `--disable-extensions-except=${options.extensionDir}`);
  }
  if (options.startUrl) {
    args.push(options.startUrl);
  }

  const useProcessGroup = process.platform !== 'win32';
  const child = spawn(spec.executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: useProcessGroup,
  });

  const stderrTail = [];
  child.stderr.on('data', (chunk) => {
    stderrTail.push(chunk.toString('utf8'));
    if (stderrTail.length > 20) stderrTail.shift();
  });

  return {
    child,
    args,
    getStderrTail: () => stderrTail.join(''),
    async close() {
      if (child.exitCode === null && !child.killed) {
        try {
          // Send SIGTERM only to main browser PID so Chromium tells NetworkService to flush Cookies SQLite
          child.kill('SIGTERM');
        } catch {
          // Ignore kill failure
        }
        for (let i = 0; i < 60 && child.exitCode === null; i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      // Allow NetworkService to finish committing Cookies-journal before reaping lingering subprocesses
      const journalPath = path.join(userDataDir, 'Default', 'Cookies-journal');
      for (let i = 0; i < 40; i++) {
        try {
          if (!fs.existsSync(journalPath) || fs.statSync(journalPath).size === 0) break;
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      // Clean up any lingering subprocesses (e.g., chrome_crashpad_handler) holding stderr pipe
      try {
        if (useProcessGroup && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // Process group already exited
      }
      try {
        if (child.stderr && !child.stderr.destroyed) {
          child.stderr.destroy();
        }
      } catch {
        // Ignore stream destroy error
      }
      if (typeof child.unref === 'function') {
        child.unref();
      }
    },
  };
}

module.exports = {
  ALIASMODE_DESKTOP_SCREENS,
  isAliasModeExecutable,
  resolveAliasModeExecutable,
  deriveAliasModeSeedInt,
  normalizeAliasModePlatform,
  pickAliasModeScreenAndWindow,
  parseProxyForChromium,
  buildAliasModeLaunchSpec,
  ensurePersistentPrefsClean,
  probeAndAuditAliasModePage,
  spawnRawAliasModeForCdp,
  spawnZeroCdpAliasMode,
};
