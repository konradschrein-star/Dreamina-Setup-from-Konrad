'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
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
} = require('../src/lib/aliasmode-launch');

describe('aliasmode-launch: Hardened AliasMode Chromium 155 Fingerprint & Prefs', () => {
  it('recognizes both Linux aliasmode-chromium and Windows/macOS com.aliasmode.desktop binaries', () => {
    assert.equal(isAliasModeExecutable('/opt/aliasmode-chromium/chrome'), true);
    assert.equal(
      isAliasModeExecutable('C:\\Users\\alice\\AppData\\Roaming\\com.aliasmode.desktop\\runtimes\\chromium-155.0.8059.85-aliasmode.5\\chrome.exe'),
      true
    );
    assert.equal(isAliasModeExecutable('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'), false);
    assert.equal(isAliasModeExecutable(''), false);
  });

  it('derives deterministic positive 31-bit integer seed matching AliasMode SQLite schema', () => {
    const s1 = deriveAliasModeSeedInt('dreamina_acc_01');
    const s2 = deriveAliasModeSeedInt('  DREAMINA_ACC_01 ');
    const s3 = deriveAliasModeSeedInt('other_account');

    assert.equal(s1, s2);
    assert.equal(Number.isInteger(s1), true);
    assert.ok(s1 >= 1 && s1 <= 0x7fffffff);
    assert.notEqual(s1, s3);
  });

  it('builds coherent Win32/DE AliasMode Chromium flags without hardcoded linux or viewport mismatch', () => {
    const spec = buildAliasModeLaunchSpec('dreamina_acc_01', {
      hostPlatform: 'win32',
      proxyCountry: 'DE',
      expectedExitIp: '194.36.24.10',
      proxy: 'http://user1:pass1@194.36.24.10:8080',
      screenResolution: '1920x1080',
    });

    assert.equal(spec.platform, 'windows');
    assert.equal(spec.timezone, 'Europe/Berlin');
    assert.equal(spec.locale, 'de-DE');
    assert.equal(spec.viewport, null);
    assert.ok(spec.hardwareConcurrency <= Math.max(2, os.cpus().length || 8));
    assert.ok(spec.windowWidth <= spec.screenWidth);
    assert.ok(spec.windowHeight <= spec.screenHeight);

    assert.ok(spec.args.includes(`--fingerprint=${spec.seedInt}`));
    assert.ok(spec.args.includes('--fingerprint-platform=windows'));
    assert.ok(spec.args.includes('--fingerprint-screen-width=1920'));
    assert.ok(spec.args.includes('--fingerprint-screen-height=1080'));
    assert.ok(spec.args.includes('--fingerprint-timezone=Europe/Berlin'));
    assert.ok(spec.args.includes('--fingerprint-locale=de-DE'));
    assert.ok(spec.args.includes('--fingerprint-noise'));
    assert.ok(spec.args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
    assert.ok(spec.args.includes('--fingerprint-webrtc-ip=194.36.24.10'));
    assert.ok(spec.args.includes(`--window-size=${spec.windowWidth},${spec.windowHeight}`));

    assert.equal(spec.proxy.server, 'http://194.36.24.10:8080');
    assert.equal(spec.proxy.username, 'user1');
    assert.equal(spec.proxy.password, 'pass1');
    assert.equal(spec.proxy.hasAuth, true);
  });

  it('normalizes Preferences with restore_on_startup=1 and signin.allowed=false', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-prefs-'));
    try {
      const defDir = path.join(tmpDir, 'Default');
      fs.mkdirSync(defDir, { recursive: true });
      const prefPath = path.join(defDir, 'Preferences');
      fs.writeFileSync(prefPath, JSON.stringify({ theme: 'dark', signin: { allowed: true } }), 'utf8');

      assert.equal(ensurePersistentPrefsClean(tmpDir), true);
      const updated = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
      assert.equal(updated.session.restore_on_startup, 1);
      assert.equal(updated.signin.allowed, false);
      assert.equal(updated.signin.allowed_on_next_startup, false);
      assert.equal(updated.theme, 'dark');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves US/CA screen & geo-coherence when targeting Dreamina US/CA', () => {
    const usSpec = buildAliasModeLaunchSpec('dreamina_us_acc', { proxyCountry: 'US', hostPlatform: 'win32' });
    assert.equal(usSpec.locale, 'en-US');
    assert.ok(['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'].includes(usSpec.timezone));

    const caSpec = buildAliasModeLaunchSpec('dreamina_ca_acc', { proxyCountry: 'CA', hostPlatform: 'win32' });
    assert.equal(caSpec.locale, 'en-CA');
    assert.ok(caSpec.timezone.startsWith('America/'));
  });
});
