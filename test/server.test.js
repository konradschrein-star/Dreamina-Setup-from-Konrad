'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DreaminaRpcError } = require('../src/lib/dreamina-direct-rpc');
const { createApiServer } = require('../src/server');

describe('Seedance Dreamina HTTP API Server', () => {
  it('enforces Bearer API key auth, masks credentials on import/status, and completes full Direct-RPC video generation & auth rotation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-api-test-'));
    let simulateAuthExpired = false;

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'test-secret-token',
      sessionFactory: async () => ({
        async close() {},
      }),
      rpcFactory: (account) => ({
        async getCredits() {
          return {
            vipCredit: 120,
            giftCredit: 30,
            purchaseCredit: 0,
            totalCredits: 150,
            vipLevel: 'standard',
          };
        },
        async submitVideoGeneration(params) {
          if (simulateAuthExpired) {
            throw new DreaminaRpcError('AUTH_EXPIRED', 'session expired', { authExpired: true });
          }
          return {
            submitId: 'sub-test-123',
            taskId: 'task-test-123',
            historyRecordId: 'hist-test-123',
            durationSec: params.duration || 5,
            resolution: params.resolution || '480p',
            aspectRatio: params.aspectRatio || '16:9',
            modelReqKey: 'dreamina_seedance_45_pro',
          };
        },
        async pollTask() {
          return {
            videoUrl: 'https://cdn.example.invalid/sub-test-123.mp4',
            coverUrl: 'https://cdn.example.invalid/cover.jpg',
            videoId: 'vid-test-123',
            sizeBytes: 32,
          };
        },
        async downloadVideo(_url, destPath) {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const fakeMp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(20)]);
          fs.writeFileSync(destPath, fakeMp4);
          return { destPath, bytes: fakeMp4.length };
        },
      }),
    });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: 'Bearer test-secret-token',
      'Content-Type': 'application/json',
    };

    try {
      const healthRes = await fetch(`${base}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.zeroCdp, true);

      // Unauthenticated request rejected
      const unauth = await fetch(`${base}/v1/status`);
      assert.equal(unauth.status, 401);

      // Empty pool fails closed with NO_ELIGIBLE_ACCOUNT
      const emptyGen = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: 'A cinematic slow motion ocean wave' }),
      });
      assert.equal(emptyGen.status, 409);
      assert.equal((await emptyGen.json()).code, 'NO_ELIGIBLE_ACCOUNT');

      // Import account with secret proxy & cookies -> output must NOT echo proxy password or cookies
      const importRes = await fetch(`${base}/v1/accounts/import`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          accounts: [
            {
              id: 'dreamina_acc_1',
              proxy: 'socks5://u:supersecret@194.36.24.10:1080',
              proxyCountry: 'DE',
              cookies: [{ name: 'sessionid', value: 'raw_secret_cookie' }],
              creditsRemaining: 1575,
            },
          ],
        }),
      });
      assert.equal(importRes.status, 200);
      const importJson = await importRes.json();
      assert.equal(importJson.added, 1);

      const listRes = await fetch(`${base}/v1/accounts`, {
        headers: { Authorization: 'Bearer test-secret-token' },
      });
      const listJson = await listRes.json();
      assert.equal(listJson.accounts.length, 1);
      assert.equal(listJson.accounts[0].hasProxy, true);
      assert.equal(listJson.accounts[0].hasCookies, true);
      const serialized = JSON.stringify(listJson);
      assert.equal(serialized.includes('supersecret'), false);
      assert.equal(serialized.includes('raw_secret_cookie'), false);

      // Refresh credits via Direct-RPC
      const creditsRes = await fetch(`${base}/v1/accounts/dreamina_acc_1/credits`, {
        headers: { Authorization: 'Bearer test-secret-token' },
      });
      assert.equal(creditsRes.status, 200);
      const creditsJson = await creditsRes.json();
      assert.equal(creditsJson.totalCredits, 150);

      // Reject unsupported I2V reference images fail-closed
      const i2vRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: 'Animate this image', firstFrame: 'https://example.com/a.png' }),
      });
      assert.equal(i2vRes.status, 400);
      assert.equal((await i2vRes.json()).code, 'UNSUPPORTED_REFERENCE_IMAGE');

      // Full Direct-RPC generate + media endpoint
      const genRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: 'A cinematic slow motion ocean wave', duration: 4, resolution: '480p' }),
      });
      assert.equal(genRes.status, 200);
      const genJson = await genRes.json();
      assert.equal(genJson.ok, true);
      assert.equal(genJson.submitId, 'sub-test-123');
      assert.equal(genJson.mediaUrl, '/v1/media/sub-test-123.mp4');

      const mediaRes = await fetch(`${base}${genJson.mediaUrl}`, {
        headers: { Authorization: 'Bearer test-secret-token' },
      });
      assert.equal(mediaRes.status, 200);
      assert.equal(mediaRes.headers.get('content-type'), 'video/mp4');
      const mediaBuf = Buffer.from(await mediaRes.arrayBuffer());
      assert.equal(mediaBuf.subarray(4, 8).toString('latin1'), 'ftyp');

      // Simulate AUTH_EXPIRED -> returns 401 and marks account auth_expired
      simulateAuthExpired = true;
      const expiredRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: 'Another test' }),
      });
      assert.equal(expiredRes.status, 401);
      assert.equal((await expiredRes.json()).code, 'AUTH_EXPIRED');

      const noEligibleAfter = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: 'Should fail closed now' }),
      });
      assert.equal(noEligibleAfter.status, 409);
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks multi-account concurrency, credit estimation, supply summary, and async durable jobs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-supply-test-'));
    const balances = new Map([
      ['acc_1', 200],
      ['acc_2', 200],
    ]);
    let seq = 0;
    let releasePoll;
    const pollGate = new Promise((resolve) => {
      releasePoll = resolve;
    });

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'supply-secret',
      sessionFactory: async () => ({ async close() {} }),
      rpcFactory: (account) => ({
        async getCredits() {
          const bal = balances.get(account.id) || 0;
          return { vipCredit: bal, giftCredit: 0, purchaseCredit: 0, totalCredits: bal, vipLevel: 'ultra' };
        },
        async submitVideoGeneration(params) {
          seq++;
          const submitId = `sub-${account.id}-${seq}`;
          return {
            submitId,
            taskId: `task-${seq}`,
            historyRecordId: `hist-${seq}`,
            durationSec: params.duration || 4,
            resolution: params.resolution || '480p',
            aspectRatio: params.aspectRatio || '16:9',
            model: params.model || 'seedance-2.5',
            modelReqKey: 'dreamina_seedance_45_pro',
            estimatedCredits: 60,
          };
        },
        async pollTask({ submitId }) {
          await pollGate;
          balances.set(account.id, Math.max(0, (balances.get(account.id) || 0) - 60));
          return {
            videoUrl: `https://cdn.example.invalid/${submitId}.mp4`,
            coverUrl: null,
            videoId: `vid-${submitId}`,
            sizeBytes: 32,
          };
        },
        async downloadVideo(_url, destPath) {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const fakeMp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(16)]);
          fs.writeFileSync(destPath, fakeMp4);
          return { destPath, bytes: fakeMp4.length };
        },
      }),
    });

    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: 'Bearer supply-secret',
      'Content-Type': 'application/json',
    };

    try {
      const modelsRes = await fetch(`${base}/v1/models`, { headers: { Authorization: 'Bearer supply-secret' } });
      assert.equal(modelsRes.status, 200);
      const modelsJson = await modelsRes.json();
      assert.ok(modelsJson.models.some((m) => m.id === 'seedance-2.5'));
      assert.ok(modelsJson.models.some((m) => m.id === 'veo-3.1-fast'));

      const estRes = await fetch(`${base}/v1/models/estimate?model=seedance-2.5&resolution=480p&duration=4`, {
        headers: { Authorization: 'Bearer supply-secret' },
      });
      assert.equal(estRes.status, 200);
      const estJson = await estRes.json();
      assert.equal(estJson.estimate.creditsRequired, 60);

      await fetch(`${base}/v1/accounts/import`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          accounts: [
            { id: 'acc_1', status: 'active', creditsRemaining: 200, maxConcurrency: 2 },
            { id: 'acc_2', status: 'active', creditsRemaining: 200, maxConcurrency: 2 },
          ],
        }),
      });

      // Fire two concurrent async jobs -> should spread 1 onto acc_1 and 1 onto acc_2
      const [r1, r2] = await Promise.all([
        fetch(`${base}/v1/video/generate`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ prompt: 'Clip A', duration: 4, resolution: '480p', wait: false }),
        }).then((r) => r.json()),
        fetch(`${base}/v1/video/generate`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ prompt: 'Clip B', duration: 4, resolution: '480p', wait: false }),
        }).then((r) => r.json()),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.notEqual(r1.accountId, r2.accountId);

      // Supply summary right away sees both active jobs & 120 reserved credits
      const sumDuring = await fetch(`${base}/v1/supply/summary`, {
        headers: { Authorization: 'Bearer supply-secret' },
      }).then((r) => r.json());
      assert.equal(sumDuring.totalCredits, 400);
      assert.equal(sumDuring.activeJobs, 2);
      assert.equal(sumDuring.reservedCredits, 120);
      assert.equal(sumDuring.availableCredits, 280);

      releasePoll();

      // Wait for async jobs to complete and verify durable ledger + updated balances
      let job1;
      let job2;
      for (let i = 0; i < 20; i++) {
        job1 = await fetch(`${base}/v1/jobs/${r1.jobId}`, { headers: { Authorization: 'Bearer supply-secret' } }).then((r) => r.json());
        job2 = await fetch(`${base}/v1/jobs/${r2.jobId}`, { headers: { Authorization: 'Bearer supply-secret' } }).then((r) => r.json());
        if (job1.job.status === 'completed' && job2.job.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(job1.job.status, 'completed');
      assert.equal(job2.job.status, 'completed');
      assert.equal(job1.job.creditsSpent, 60);

      const jobsList = await fetch(`${base}/v1/jobs?status=completed`, {
        headers: { Authorization: 'Bearer supply-secret' },
      }).then((r) => r.json());
      assert.equal(jobsList.jobs.length, 2);

      const sumAfter = await fetch(`${base}/v1/supply/summary`, {
        headers: { Authorization: 'Bearer supply-secret' },
      }).then((r) => r.json());
      assert.equal(sumAfter.activeJobs, 0);
      assert.equal(sumAfter.totalCredits, 280);
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent session opens and closes session on probe error without leaking', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-open-dedup-'));
    let openCalls = 0;
    let closeCalls = 0;
    let failAudit = false;

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'dedup-secret',
      sessionFactory: async () => {
        openCalls++;
        await new Promise((r) => setTimeout(r, 30));
        return {
          async navigateOrOpen() {
            if (failAudit) throw new Error('Simulated tab navigation error');
            return { tabId: 1 };
          },
          async probeFingerprintAndAudit() {
            return { passed: true, violations: [] };
          },
          async close() {
            closeCalls++;
          },
        };
      },
      rpcFactory: () => ({
        async getCredits() {
          return { vipCredit: 100, giftCredit: 0, purchaseCredit: 0, totalCredits: 100, vipLevel: 'ultra' };
        },
      }),
    });

    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const hdrs = { Authorization: 'Bearer dedup-secret', 'Content-Type': 'application/json' };

    try {
      await fetch(`${base}/v1/accounts/import`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          accounts: [
            { id: 'acc_dedup', status: 'active', creditsRemaining: 100 },
            { id: 'acc_fail', status: 'active', creditsRemaining: 100 },
          ],
        }),
      });

      const [c1, c2] = await Promise.all([
        fetch(`${base}/v1/accounts/acc_dedup/credits`, { headers: hdrs }).then((r) => r.json()),
        fetch(`${base}/v1/accounts/acc_dedup/credits`, { headers: hdrs }).then((r) => r.json()),
      ]);
      assert.equal(c1.ok, true);
      assert.equal(c2.ok, true);
      assert.equal(openCalls, 1);

      failAudit = true;
      const failRes = await fetch(`${base}/v1/accounts/acc_fail/credits`, { headers: hdrs });
      assert.equal(failRes.status, 500);
      assert.equal(closeCalls, 1);
      assert.equal(app.activeSessions.has('acc_fail'), false);
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
