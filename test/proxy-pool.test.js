'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { StaticProxyPool } = require('../src/lib/proxy-pool');
const {
  decryptSecret,
  encryptSecret,
  loadOrCreateSecretsKey,
  validateExternalProxyUrl,
} = require('../src/lib/secrets');
const { createApiServer } = require('../src/server');

describe('Static ISP Proxy Pool, Encryption & BYO Tenant Isolation', () => {
  it('encrypts secrets at rest and rejects SSRF proxy targets', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-sec-test-'));
    const key = loadOrCreateSecretsKey(tmpDir);
    const enc = encryptSecret('http://u:supersecretpass@1.2.3.4:8080', key);
    assert.equal(enc.startsWith('enc:v1:'), true);
    assert.equal(enc.includes('supersecretpass'), false);
    assert.equal(decryptSecret(enc, key), 'http://u:supersecretpass@1.2.3.4:8080');

    for (const bad of [
      'http://127.0.0.1:8080',
      'socks5://10.0.0.5:1080',
      'http://169.254.169.254:8080',
      'http://192.168.1.50:3128',
      'http://localhost:8888',
      'http://203.0.113.10:8888',
    ]) {
      assert.throws(
        () => validateExternalProxyUrl(bad, { blockedHosts: ['203.0.113.10'] }),
        /not allowed/i
      );
    }
    assert.throws(() => validateExternalProxyUrl('http://169.254.169.254:80'), /has no port/i);

    const ok = validateExternalProxyUrl('socks5h://bob:p%40ss@203.0.114.9:1080');
    assert.equal(ok.scheme, 'socks5');
    assert.equal(ok.hostPort, '203.0.114.9:1080');
    assert.equal(ok.maskedHost, 'socks5://203.0.114.9:1080');
  });

  it('enforces 1:1 ISP proxy pool pinning, deduplication, rollback on failed login, BYO proxy bypass, and tenant isolation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-byo-test-'));
    fs.writeFileSync(
      path.join(tmpDir, 'proxies.json'),
      JSON.stringify([
        { index: 1, proxy: 'http://poolu:poolp1@198.51.101.11:44456', country: 'US' },
        { index: 2, proxy: 'http://poolu:poolp2@198.51.101.12:44456', country: 'US' },
      ]),
      'utf8'
    );

    let simulateFailLogin = false;
    let fakeUidCounter = 9000;
    let overrideUid = null;

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'admin-token',
      secretsKey: 'unit-test-secrets-key',
      sessionFactory: async () => ({ async close() {} }),
      rpcFactory: () => ({
        async getCredits() {
          return { vipCredit: 100, giftCredit: 0, purchaseCredit: 0, totalCredits: 100, vipLevel: 'basic' };
        },
        async submitVideoGeneration() {
          return {
            submitId: 'sub-iso-1',
            taskId: 'task-iso-1',
            historyRecordId: 'hist-iso-1',
            durationSec: 5,
            resolution: '480p',
            aspectRatio: '16:9',
            modelReqKey: 'dreamina_seedance_45_pro',
          };
        },
        async pollTask() {
          return { videoUrl: 'https://cdn.example.invalid/iso.mp4', sizeBytes: 32 };
        },
        async downloadVideo(_u, destPath) {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          fs.writeFileSync(destPath, Buffer.from('ftypmp42'));
          return { destPath, bytes: 8 };
        },
      }),
      loginFn: async ({ profileId, email, proxy, proxyCountry }) => {
        if (simulateFailLogin) {
          const err = new Error('Captcha challenge required');
          err.statusCode = 422;
          err.code = 'CAPTCHA_REQUIRED';
          throw err;
        }
        fakeUidCounter += 1;
        return {
          profileId,
          email,
          proxy,
          proxyCountry,
          mwebOrigin: 'https://mweb-api-us.capcut.com',
          commerceOrigin: 'https://commerce-api-us.capcut.com',
          did: `did_${profileId}`,
          accountUid: overrideUid || String(fakeUidCounter),
          cookies: [{ name: 'sessionid', value: `sess_${profileId}` }],
          creditsRemaining: 500,
          maxConcurrency: 2,
          status: 'active',
        };
      },
    });

    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: 'Bearer admin-token',
      'Content-Type': 'application/json',
    };

    try {
      // Import existing operator account matching proxy 1 -> automatically pins proxy 1
      await fetch(`${base}/v1/accounts/import`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          accounts: [
            {
              id: 'dreamina_us_01',
              ownerId: 'operator',
              email: 'operator@example.com',
              proxy: 'http://poolu:poolp1@198.51.101.11:44456',
              proxyCountry: 'US',
              creditsRemaining: 5000,
              cookies: [{ name: 'sessionid', value: 'op_secret_cookie' }],
            },
          ],
        }),
      });

      const poolBefore = await (await fetch(`${base}/v1/proxies`, { headers })).json();
      assert.equal(poolBefore.total, 2);
      assert.equal(poolBefore.bound, 1);
      assert.equal(poolBefore.free, 1);
      assert.equal(JSON.stringify(poolBefore).includes('poolp1'), false);

      // Failed login / CAPTCHA must release the claimed proxy immediately
      simulateFailLogin = true;
      const failConnect = await fetch(`${base}/v1/accounts/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email: 'FailedLogin@Example.com',
          password: 'password123',
          ownerId: 'key_tenant_a',
        }),
      });
      assert.equal(failConnect.status, 422);
      const poolAfterFail = await (await fetch(`${base}/v1/proxies`, { headers })).json();
      assert.equal(poolAfterFail.free, 1);

      // Successful managed-IP connect binds the remaining free proxy
      simulateFailLogin = false;
      const connectA = await fetch(`${base}/v1/accounts/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email: 'Alice@Example.com',
          password: 'alice-secret-password',
          ownerId: 'key_tenant_a',
        }),
      });
      assert.equal(connectA.status, 201);
      const connectAJson = await connectA.json();
      assert.equal(connectAJson.account.ownerId, 'key_tenant_a');
      assert.equal(connectAJson.account.proxySource, 'pool');
      assert.equal(connectAJson.proxies.free, 0);

      // Verify accounts.json does NOT contain plaintext secrets on disk
      const diskRaw = fs.readFileSync(path.join(tmpDir, 'accounts.json'), 'utf8');
      assert.equal(diskRaw.includes('alice-secret-password'), false);
      assert.equal(diskRaw.includes('op_secret_cookie'), false);
      assert.equal(diskRaw.includes('poolp2'), false);
      assert.equal(diskRaw.includes('enc:v1:'), true);

      // Duplicate email (different casing) is blocked with 409
      const dupEmail = await fetch(`${base}/v1/accounts/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email: 'alice@example.com',
          password: 'another-password',
          ownerId: 'key_tenant_b',
        }),
      });
      assert.equal(dupEmail.status, 409);
      assert.equal((await dupEmail.json()).code, 'ACCOUNT_DUPLICATE');

      // Exhausted managed-IP pool returns 503 NO_FREE_PROXY
      const noProxyRes = await fetch(`${base}/v1/accounts/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email: 'bob@example.com',
          password: 'bob-password',
          ownerId: 'key_tenant_b',
        }),
      });
      assert.equal(noProxyRes.status, 503);
      assert.equal((await noProxyRes.json()).code, 'NO_FREE_PROXY');

      // BYO proxy user cannot steal an operator pool IP
      const hijackPoolIp = await fetch(`${base}/v1/accounts/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email: 'bob@example.com',
          password: 'bob-password',
          ownerId: 'key_tenant_b',
          proxyUrl: 'http://fake:pass@198.51.101.11:44456',
        }),
      });
      assert.equal(hijackPoolIp.status, 409);
      assert.equal((await hijackPoolIp.json()).code, 'PROXY_CONFLICT');

      // Duplicate underlying UID check even with fresh email + BYO proxy
      overrideUid = connectAJson.account.accountUid;
      const dupUidRes = await fetch(`${base}/v1/accounts/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email: 'alice+alias@example.com',
          password: 'alice-password',
          ownerId: 'key_tenant_b',
          proxyUrl: 'http://u:p@198.51.101.20:8080',
        }),
      });
      assert.equal(dupUidRes.status, 409);
      assert.equal((await dupUidRes.json()).code, 'ACCOUNT_DUPLICATE');
      overrideUid = null;

      // Clean BYO proxy connect skips waitlist even though managed pool has 0 free IPs!
      const byoConnect = await fetch(`${base}/v1/accounts/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email: 'bob@example.com',
          password: 'bob-password',
          ownerId: 'key_tenant_b',
          proxyUrl: 'http://bobu:bobp@198.51.101.20:8080',
        }),
      });
      assert.equal(byoConnect.status, 201);
      const byoJson = await byoConnect.json();
      assert.equal(byoJson.account.proxySource, 'byo');
      assert.equal(byoJson.account.proxyHost, 'http://198.51.101.20:8080');

      // Tenant isolation: key_tenant_b passing empty accountIds=[] OR trying to hijack Alice's accountId fails closed!
      const emptyScopeGen = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: 'Test strict empty scope',
          accountIds: [],
        }),
      });
      assert.equal(emptyScopeGen.status, 409);

      const hijackGen = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: 'Try operator account',
          accountId: 'dreamina_us_01',
          accountIds: [byoJson.account.id],
        }),
      });
      assert.equal(hijackGen.status, 409);

      // Scoped generation runs strictly on Bob's BYO account
      const bobGen = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: 'Cinematic mountain sunrise',
          accountIds: [byoJson.account.id],
          download: false,
        }),
      });
      assert.equal(bobGen.status, 200);
      assert.equal((await bobGen.json()).accountId, byoJson.account.id);

      // Deleting Alice's account with wrong ownerId fails 403; correct ownerId frees pool IP!
      const wrongDelete = await fetch(`${base}/v1/accounts/${connectAJson.account.id}?ownerId=key_tenant_b`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(wrongDelete.status, 403);

      const okDelete = await fetch(`${base}/v1/accounts/${connectAJson.account.id}?ownerId=key_tenant_a`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(okDelete.status, 200);
      const okDeleteJson = await okDelete.json();
      assert.equal(okDeleteJson.releasedProxies, 1);
      assert.equal(okDeleteJson.proxies.free, 1);
    } finally {
      await app.close();
    }
  });
});
