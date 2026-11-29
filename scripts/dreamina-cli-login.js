#!/usr/bin/env node
'use strict';

/**
 * Interactive Official Dreamina Canvas CLI Login Helper (`backend: "canvas-cli"`).
 *
 * Uses ByteDance/CapCut's official OAuth Device Flow (`dreamina-canvas auth login` +
 * `auth wait`) with zero browser automation, then registers the account into
 * `data/accounts.json` with `backend: "canvas-cli"` so `npm start` serves it over
 * the REST API, FIFO queue, and webhooks immediately.
 */

const path = require('node:path');
const { loadEnvFile, DreaminaAccountStore } = require('../src/server');
const { DreaminaCanvasCliDriver, resolveCanvasCliBinary } = require('../src/lib/dreamina-canvas-cli-driver');

function parseArgs(argv) {
  const out = { profile: 'default', accountId: null, country: 'US', proxy: null, force: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile' && argv[i + 1]) out.profile = argv[++i];
    else if (a === '--account-id' && argv[i + 1]) out.accountId = argv[++i];
    else if (a === '--country' && argv[i + 1]) out.country = argv[++i].toUpperCase();
    else if (a === '--proxy' && argv[i + 1]) out.proxy = argv[++i];
    else if (a === '--force') out.force = true;
  }
  return out;
}

async function main() {
  loadEnvFile();
  const args = parseArgs(process.argv);
  const bin = resolveCanvasCliBinary();

  if (!bin.found) {
    console.error('[DreaminaCLI] Official dreamina-canvas binary is not installed yet.');
    console.error(`[DreaminaCLI] Install it first:\n  ${bin.installHint}`);
    process.exit(1);
  }

  const driver = new DreaminaCanvasCliDriver({
    binaryPath: bin.path,
    profile: args.profile,
    proxyUrl: args.proxy || null,
  });

  console.log(`[DreaminaCLI] Using official binary: ${bin.path} (profile=${args.profile})`);
  const status = await driver.getAuthStatus();

  if (!status.loggedIn || args.force) {
    console.log('[DreaminaCLI] Starting official CapCut/Dreamina OAuth Device Flow...');
    const login = await driver.startAuthLogin({ noBrowser: false, force: args.force });
    if (login.status === 'authorization_required' && login.challenge) {
      const url = login.challenge.verificationUriComplete || login.challenge.verificationUri;
      console.log(`\nOpen this official authorization URL in your browser and approve:\n  ${url}`);
      if (login.challenge.userCode) {
        console.log(`  User code: ${login.challenge.userCode}`);
      }
      console.log('\nWaiting up to 5 minutes for authorization...');
      await driver.waitAuthLogin({ deviceCode: login.challenge.deviceCode, timeout: '5m' });
    }
  } else {
    console.log('[DreaminaCLI] Existing official OAuth login is already active.');
  }

  const credits = await driver.getCredits();
  const projectId = await driver.ensureProjectId();
  const dataDir = path.resolve(process.env.DREAMINA_DATA_DIR || path.join(process.cwd(), 'data'));
  const store = new DreaminaAccountStore(dataDir);
  const accountId = args.accountId || `dreamina_cli_${args.profile}`;

  store.upsertMany([
    {
      id: accountId,
      backend: 'canvas-cli',
      cliProfile: args.profile,
      cliProjectId: projectId,
      proxy: args.proxy || null,
      proxyCountry: args.country,
      creditsRemaining: credits.totalCredits,
      maxConcurrency: 1,
      status: credits.totalCredits > 0 ? 'active' : 'exhausted',
      lastError: null,
    },
  ]);

  console.log(`\n[DreaminaCLI] Ready! Saved official CLI account "${accountId}" to ${path.join(dataDir, 'accounts.json')}`);
  console.log(`  Account: ${credits.displayName || '(authenticated)'} | VIP: ${credits.vipLevel} | Credits: ${credits.totalCredits}`);
  console.log(`  Canvas Workspace Project ID: ${projectId}`);
  console.log('  Next: start the server with `npm start` (set DREAMINA_BACKEND=canvas-cli in .env if desired).');
}

main().catch((err) => {
  console.error('[DreaminaCLI] Error:', err.message || err);
  process.exit(1);
});
