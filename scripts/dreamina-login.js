'use strict';

/**
 * Automated Zero-CDP CapCut/Dreamina Email Sign-In & Profile Initializer.
 *
 * Signs a dedicated Dreamina account natively inside its bound AliasMode Chromium 155
 * profile + proxy (avoiding cross-OS cookie portability breakage) and fails closed
 * immediately if a CAPTCHA / risk challenge appears.
 *
 * Usage:
 *   DREAMINA_EMAIL=... DREAMINA_PASSWORD=... node scripts/dreamina-login.js \
 *     --profile dreamina_us_01 --proxy-index 7 [--max-concurrency 2]
 */

const fs = require('node:fs');
const path = require('node:path');

const { loginDreaminaAccount } = require('../src/lib/dreamina-auth');
const { DreaminaAccountStore } = require('../src/server');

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
  const dataDir = path.resolve(process.env.DREAMINA_DATA_DIR || path.join(process.cwd(), 'data'));
  const profileId = String(args.profile || '').trim();
  const email = String(args.email || process.env.DREAMINA_EMAIL || '').trim();
  const password = String(args.password || process.env.DREAMINA_PASSWORD || '');

  if (!profileId) throw new Error('--profile is required');
  if (!email || !password) throw new Error('--email/--password (or DREAMINA_EMAIL/DREAMINA_PASSWORD) required');

  const store = new DreaminaAccountStore(dataDir);
  const existing = store.get(profileId) || {};
  let proxy = typeof args.proxy === 'string' ? args.proxy.trim() : existing.proxy || null;
  let proxyCountry = typeof args.country === 'string' ? args.country.trim().toUpperCase() : existing.proxyCountry;

  if (!proxy && args['proxy-index'] !== undefined) {
    const proxiesPath = path.join(dataDir, 'proxies.json');
    if (!fs.existsSync(proxiesPath)) {
      throw new Error(`Missing ${proxiesPath}.`);
    }
    const list = JSON.parse(fs.readFileSync(proxiesPath, 'utf8'));
    const idx = Number.parseInt(String(args['proxy-index']), 10);
    const hit = list.find((e) => e.index === idx) || list[idx - 1];
    if (!hit || !hit.proxy) throw new Error(`Proxy index ${idx} not found in ${proxiesPath}`);
    proxy = hit.proxy;
    if (!proxyCountry && hit.country) proxyCountry = hit.country;
  }

  console.log(`[DreaminaLogin] Starting Zero-CDP session for "${profileId}" (country=${proxyCountry || 'auto'})...`);
  const result = await loginDreaminaAccount({
    dataDir,
    profileId,
    email,
    password,
    proxy,
    proxyCountry,
    maxConcurrency: Number(args['max-concurrency']) || existing.maxConcurrency || 2,
  });

  store.upsertMany([
    {
      ...result,
      id: profileId,
      ownerId: existing.ownerId || 'operator',
      proxySource: existing.proxySource || 'pool',
      lastError: null,
    },
  ]);

  console.log(
    JSON.stringify({
      ok: true,
      profileId,
      mwebOrigin: result.mwebOrigin,
      commerceOrigin: result.commerceOrigin,
      totalCredits: result.creditsRemaining,
      vipLevel: result.vipLevel,
    })
  );
}

main().catch((err) => {
  console.error('[DreaminaLogin] Fatal:', err.message);
  process.exit(1);
});
