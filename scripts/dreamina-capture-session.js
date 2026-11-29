'use strict';

/**
 * Step 2 Operator CLI: Launch Zero-CDP AliasMode Chromium 155 for Dreamina
 * session seeding (cookies or clean manual login) and passive wire capture
 * of mweb/v1 + commerce/v1 RPC schemas via MV3 webRequest.
 *
 * Usage:
 *   node scripts/dreamina-capture-session.js \
 *     --profile dreamina_acc_01 \
 *     --proxy socks5://user:pass@host:port \
 *     --country DE \
 *     [--cookies ./cookies.json] \
 *     [--headed] \
 *     [--out ./captures/dreamina-wire.json]
 */

const fs = require('node:fs');
const path = require('node:path');

const { DreaminaBridgeSession } = require('../src/lib/dreamina-bridge-host');
const { loadEnvFile } = require('../src/server');
loadEnvFile();

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const profileId = String(args.profile || 'dreamina_acc_01').trim();
  let proxy = typeof args.proxy === 'string' ? args.proxy.trim() : null;
  let proxyCountry = typeof args.country === 'string' ? args.country.trim().toUpperCase() : undefined;
  let timezone = typeof args.timezone === 'string' ? args.timezone.trim() : undefined;

  if (!proxy && args['proxy-index'] !== undefined) {
    const dataDir = path.resolve(process.env.DREAMINA_DATA_DIR || path.join(process.cwd(), 'data'));
    const proxiesPath = path.join(dataDir, 'proxies.json');
    if (!fs.existsSync(proxiesPath)) {
      throw new Error(`--proxy-index specified but ${proxiesPath} does not exist. Run: node scripts/check-proxies.js --geo --save`);
    }
    const entries = JSON.parse(fs.readFileSync(proxiesPath, 'utf8'));
    const idx = Number.parseInt(String(args['proxy-index']), 10);
    const hit = entries.find((e) => e.index === idx) || entries[idx - 1];
    if (!hit || !hit.proxy) {
      throw new Error(`No verified proxy found at index ${idx} in ${proxiesPath}`);
    }
    proxy = hit.proxy;
    if (!proxyCountry && hit.country) proxyCountry = hit.country;
    if (!timezone && hit.timezone) timezone = hit.timezone;
  }
  const headed = Boolean(args.headed);
  const cookiesPath = typeof args.cookies === 'string' ? path.resolve(args.cookies) : null;
  const outPath = typeof args.out === 'string'
    ? path.resolve(args.out)
    : path.resolve(process.cwd(), 'data', 'dreamina-profiles', `${profileId}-capture.json`);

  const session = new DreaminaBridgeSession({
    profileId,
    proxy,
    proxyCountry,
    timezone,
    headless: !headed,
    captureEnabled: true,
    platform: typeof args.platform === 'string' ? args.platform : undefined,
    screenResolution: typeof args.screen === 'string' ? args.screen : '1920x1080',
  });

  const captured = [];
  session.onCapturedRequest((ev) => {
    captured.push(ev);
    const shortUrl = String(ev.url || '').split('?')[0];
    console.log(`[Capture] ${ev.method} ${shortUrl}`);
  });

  console.warn('[DreaminaCapture] DISCLAIMER (USE AT YOUR OWN RISK): Unofficial tool not affiliated with ByteDance/CapCut/Dreamina. Automation may violate platform ToS and cause account bans or lost credits.');
  console.log(`[DreaminaCapture] Starting Zero-CDP AliasMode Chromium 155 for profile="${profileId}" (headed=${headed})...`);
  const launchMetaPath = typeof args['prepare-launch'] === 'string' ? path.resolve(args['prepare-launch']) : null;
  const info = await session.start({
    skipProxyPreflight: !proxy,
    startupTimeoutMs: launchMetaPath ? 120000 : 20000,
    ...(launchMetaPath
      ? {
          startUrl: 'https://dreamina.capcut.com/ai-tool/generate',
          onPreparedLaunch: ({ executablePath, args: chromeArgs }) => {
            fs.mkdirSync(path.dirname(launchMetaPath), { recursive: true });
            fs.writeFileSync(launchMetaPath, JSON.stringify({ executablePath, args: chromeArgs }, null, 2), 'utf8');
            console.log(`[DreaminaCapture] Launch args ready at ${launchMetaPath}`);
          },
        }
      : {}),
  });
  console.log(`[DreaminaCapture] Started pid=${info.pid} | zeroCdp=${info.zeroCdp} | platform=${info.spec.platform} | tz=${info.spec.timezone} | locale=${info.spec.locale}`);

  if (cookiesPath) {
    const raw = JSON.parse(fs.readFileSync(cookiesPath, 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.cookies) ? raw.cookies : []);
    const res = await session.seedCookies(list);
    console.log(`[DreaminaCapture] Seeded ${res.setCount}/${res.total} cookies via chrome.cookies API`);
  }

  const nav = await session.navigateOrOpen(
    'https://dreamina.capcut.com/ai-tool/generate',
    'https://dreamina.capcut.com/*'
  );
  await new Promise((r) => setTimeout(r, 3500));

  const audit = await session.probeFingerprintAndAudit(nav.tabId);
  console.log('[DreaminaCapture] Pre-flight Fingerprint Audit:', JSON.stringify({
    passed: audit.passed,
    violations: audit.violations,
    platform: audit.probe.platform,
    webdriver: audit.probe.webdriver,
    timezone: audit.probe.timezone,
    language: audit.probe.language,
    screen: `${audit.probe.screenWidth}x${audit.probe.screenHeight}`,
    window: `${audit.probe.outerWidth}x${audit.probe.outerHeight}`,
    webglRenderer: audit.probe.webglRenderer,
  }));

  if (!audit.passed) {
    console.error('[DreaminaCapture] AUDIT FAILED â€” closing session before continuing.');
    await session.close();
    process.exit(1);
  }

  console.log('[DreaminaCapture] Live on https://dreamina.capcut.com/ai-tool/generate. Trigger 1 test generation in the window or press Ctrl+C to save captures and exit.');

  const shutdown = async () => {
    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(captured, null, 2), 'utf8');
      console.log(`[DreaminaCapture] Saved ${captured.length} captured API requests to ${outPath}`);
    } finally {
      await session.close();
      process.exit(0);
    }
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[DreaminaCapture] Fatal:', err.message);
  process.exit(1);
});
