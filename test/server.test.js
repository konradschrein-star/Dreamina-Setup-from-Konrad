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
      minJobGapMs: 0,
      initialPollDelayMs: 0,
      pollIntervalMs: 5,
      sessionFactory: async () => ({
        async close() {},
      }),
      rpcFactory: (account) => ({
        async uploadImage(input) {
          return { kind: 'image', uri: 'tos-us/preuploaded.png', imageUri: 'tos-us/preuploaded.png', width: 1280, height: 720, format: 'png', inputSeen: Boolean(input) };
        },
        async uploadVideo(input) {
          return { kind: 'video', vid: 'v09044preup', uri: 'tos-us/preup.mp4', width: 1280, height: 720, duration: 4, durationMs: 4000, inputSeen: Boolean(input) };
        },
        async uploadAudio(input) {
          return { kind: 'audio', vid: 'a09044preup', uri: 'tos-us/preup.mp3', duration: 5, durationMs: 5000, inputSeen: Boolean(input) };
        },
        async getCredits() {
          return {
            vipCredit: 320,
            giftCredit: 30,
            purchaseCredit: 0,
            totalCredits: 350,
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
      assert.equal(creditsJson.totalCredits, 350);

      // Reject >9 reference images cleanly with TOO_MANY_MATERIALS
      const tooManyRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          prompt: 'Too many refs',
          referenceImages: Array.from({ length: 10 }, (_, i) => `https://example.com/${i}.png`),
        }),
      });
      assert.equal(tooManyRes.status, 400);
      assert.equal((await tooManyRes.json()).code, 'TOO_MANY_MATERIALS');

      // Multimodal generation (start/end frame + reference image/video) forwards cleanly
      const i2vRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          prompt: 'Animate @image1 into @video1',
          duration: 4,
          resolution: '480p',
          firstFrame: { imageUri: 'tos-us/f1.png', width: 1280, height: 720 },
          lastFrame: { imageUri: 'tos-us/f2.png', width: 1280, height: 720 },
          referenceImages: [{ imageUri: 'tos-us/ref1.png', width: 1024, height: 1024 }],
          startVideo: { vid: 'v09044start', duration: 4 },
          endVideo: { vid: 'v09044end', duration: 4 },
        }),
      });
      assert.equal(i2vRes.status, 200);
      const i2vJson = await i2vRes.json();
      assert.equal(i2vJson.ok, true);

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

      // Standalone media pre-upload endpoints (image, video, audio)
      const upImg = await fetch(`${base}/v1/media/upload-image`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ dataUri: `data:image/png;base64,${Buffer.from('IMG').toString('base64')}` }),
      }).then((r) => r.json());
      assert.equal(upImg.ok, true);
      assert.equal(upImg.asset.uri, 'tos-us/preuploaded.png');

      const upVid = await fetch(`${base}/v1/media/upload-video`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ dataUri: `data:video/mp4;base64,${Buffer.from('VID').toString('base64')}` }),
      }).then((r) => r.json());
      assert.equal(upVid.ok, true);
      assert.equal(upVid.asset.vid, 'v09044preup');

      const upAud = await fetch(`${base}/v1/media/upload-audio`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ dataUri: `data:audio/mpeg;base64,${Buffer.from('AUD').toString('base64')}` }),
      }).then((r) => r.json());
      assert.equal(upAud.ok, true);
      assert.equal(upAud.asset.vid, 'a09044preup');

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
      minJobGapMs: 0,
      initialPollDelayMs: 0,
      pollIntervalMs: 5,
      creditRefreshIntervalMs: 0,
      autoUnlimited: false,
      sessionFactory: async () => ({ async close() {} }),
      rpcFactory: (account) => ({
        async uploadImage(input) {
          return { kind: 'image', uri: 'tos-us/preuploaded.png', imageUri: 'tos-us/preuploaded.png', width: 1280, height: 720, format: 'png', inputSeen: Boolean(input) };
        },
        async uploadVideo(input) {
          return { kind: 'video', vid: 'v09044preup', uri: 'tos-us/preup.mp4', width: 1280, height: 720, duration: 4, durationMs: 4000, inputSeen: Boolean(input) };
        },
        async uploadAudio(input) {
          return { kind: 'audio', vid: 'a09044preup', uri: 'tos-us/preup.mp3', duration: 5, durationMs: 5000, inputSeen: Boolean(input) };
        },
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

  it('enforces Safe Passive Mode defaults (concurrency=1, hourly cap, workspaceId persistence, ACCOUNT_BANNED circuit breaker)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-safe-mode-'));
    let sessionCloses = 0;
    let triggerBan = false;

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'safe-secret',
      minJobGapMs: 0,
      initialPollDelayMs: 0,
      pollIntervalMs: 5,
      maxJobsPerHour: 2,
      sessionFactory: async () => ({
        async close() {
          sessionCloses += 1;
        },
      }),
      rpcFactory: (account) => {
        const rpcObj = {
          workspaceId: account.workspaceId || null,
          did: account.did || '7700112233',
          mwebOrigin: 'https://mweb-api-sg.capcut.com',
          commerceOrigin: 'https://commerce-api-sg.capcut.com',
          async getCredits() {
            return { vipCredit: 500, giftCredit: 0, purchaseCredit: 0, totalCredits: 500, vipLevel: 'ultra' };
          },
          async submitVideoGeneration() {
            if (triggerBan) {
              throw new DreaminaRpcError('ACCOUNT_BANNED', 'account suspended due to abnormal activity');
            }
            rpcObj.workspaceId = 987654321;
            return {
              submitId: `sub-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
              taskId: 't-safe',
              historyRecordId: 'h-safe',
              durationSec: 4,
              resolution: '480p',
              aspectRatio: '16:9',
              modelReqKey: 'dreamina_seedance_45_pro',
            };
          },
          async pollTask({ submitId }) {
            return { videoUrl: `https://cdn.example.invalid/${submitId}.mp4`, sizeBytes: 24 };
          },
          async downloadVideo(_url, destPath) {
            fs.mkdirSync(path.dirname(destPath), { recursive: true });
            const fakeMp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(16)]);
            fs.writeFileSync(destPath, fakeMp4);
            return { destPath, bytes: fakeMp4.length };
          },
        };
        return rpcObj;
      },
    });

    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const hdrs = { Authorization: 'Bearer safe-secret', 'Content-Type': 'application/json' };

    try {
      assert.equal(app.jobLedger.defaultMaxConcurrency, 1);

      await fetch(`${base}/v1/accounts/import`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          accounts: [
            { id: 'acc_safe', status: 'active', creditsRemaining: 500 },
            { id: 'acc_ban', status: 'active', creditsRemaining: 500 },
          ],
        }),
      });

      const acc1 = app.store.get('acc_safe');
      assert.equal(acc1.maxConcurrency, 1);

      // Job 1 succeeds and persists workspaceId + did + mwebOrigin back to account store
      const g1 = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ accountId: 'acc_safe', prompt: 'Gentle waves', duration: 4 }),
      });
      assert.equal(g1.status, 200);
      assert.equal(app.store.get('acc_safe').workspaceId, 987654321);
      assert.equal(app.store.get('acc_safe').did, '7700112233');

      // Job 2 succeeds (reaches maxJobsPerHour=2)
      const g2 = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ accountId: 'acc_safe', prompt: 'Forest mist', duration: 4 }),
      });
      assert.equal(g2.status, 200);

      // Job 3 is blocked by passive hourly pace guardrail (429 ACCOUNT_PACE_LIMIT)
      const g3 = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ accountId: 'acc_safe', prompt: 'Too fast', duration: 4 }),
      });
      assert.equal(g3.status, 429);
      const g3Json = await g3.json();
      assert.equal(g3Json.code, 'ACCOUNT_PACE_LIMIT');
      assert.ok(g3Json.retryAfterSec > 0);

      // ACCOUNT_BANNED circuit breaker immediately marks account banned & closes active session
      triggerBan = true;
      const b1 = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ accountId: 'acc_ban', prompt: 'Should trip ban guard', duration: 4 }),
      });
      assert.equal(b1.status, 403);
      assert.equal((await b1.json()).code, 'ACCOUNT_BANNED');
      assert.equal(app.store.get('acc_ban').status, 'banned');
      assert.equal(app.activeSessions.has('acc_ban'), false);
      assert.ok(sessionCloses >= 1);
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('queues concurrent async jobs strictly FIFO with concurrency=1, supports DELETE cancel, enforces webhook SSRF guard, and delivers webhooks', async () => {
    const http = require('node:http');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-queue-wh-'));

    // Local mock webhook receiver
    const receivedWebhooks = [];
    const webhookServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        receivedWebhooks.push({ eventHeader: req.headers['x-dreamina-event'], body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((r) => webhookServer.listen(0, '127.0.0.1', r));
    const webhookPort = webhookServer.address().port;
    const webhookUrl = `http://127.0.0.1:${webhookPort}/hook`;

    let seq = 0;
    let activeNow = 0;
    let maxObservedConcurrency = 0;
    const dispatchedPrompts = [];
    let releaseFirstPoll;
    const firstPollGate = new Promise((r) => {
      releaseFirstPoll = r;
    });

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'queue-secret',
      minJobGapMs: 0,
      initialPollDelayMs: 0,
      pollIntervalMs: 5,
      queuePollMs: 25,
      maxQueueDepth: 5,
      allowPrivateWebhooks: true,
      webhookRetryDelayMs: 10,
      sessionFactory: async () => ({ async close() {} }),
      rpcFactory: () => ({
        async getCredits() {
          return { vipCredit: 1000, giftCredit: 0, purchaseCredit: 0, totalCredits: 1000, vipLevel: 'ultra' };
        },
        async submitVideoGeneration(params) {
          seq += 1;
          activeNow += 1;
          maxObservedConcurrency = Math.max(maxObservedConcurrency, activeNow);
          dispatchedPrompts.push(params.prompt);
          return {
            submitId: `sub-q-${seq}`,
            taskId: `task-q-${seq}`,
            historyRecordId: `hist-q-${seq}`,
            durationSec: params.duration || 4,
            resolution: params.resolution || '480p',
            aspectRatio: params.aspectRatio || '16:9',
            model: params.model || 'seedance-2.5',
            modelReqKey: 'dreamina_seedance_45_pro',
            estimatedCredits: 60,
          };
        },
        async pollTask({ submitId }) {
          if (submitId === 'sub-q-1') {
            await firstPollGate;
          }
          activeNow = Math.max(0, activeNow - 1);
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

    // Separate server with default allowPrivateWebhooks=false to test SSRF rejection
    const tmpSsrfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-ssrf-wh-'));
    const ssrfApp = createApiServer({
      dataDir: tmpSsrfDir,
      apiKey: 'ssrf-secret',
    });

    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    await new Promise((r) => ssrfApp.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const ssrfBase = `http://127.0.0.1:${ssrfApp.server.address().port}`;
    const hdrs = { Authorization: 'Bearer queue-secret', 'Content-Type': 'application/json' };

    try {
      // Private loopback webhook URL must be rejected when allowPrivateWebhooks is false
      const ssrfRes = await fetch(`${ssrfBase}/v1/video/generate`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ssrf-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Test SSRF', webhookUrl: 'http://127.0.0.1:9999/internal' }),
      });
      assert.equal(ssrfRes.status, 400);
      assert.equal((await ssrfRes.json()).code, 'INVALID_WEBHOOK_URL');

      // Import single concurrency=1 account
      await fetch(`${base}/v1/accounts/import`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          accounts: [{ id: 'acc_fifo', status: 'active', creditsRemaining: 1000, maxConcurrency: 1 }],
        }),
      });

      // Job 1 starts immediately (running)
      const r1 = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ prompt: 'First clip', duration: 4, resolution: '480p', wait: false, webhookUrl }),
      });
      assert.equal(r1.status, 202);
      const j1 = await r1.json();
      assert.equal(j1.status, 'running');

      // Explicit queue:false fails fast with 409 SLOTS_BUSY
      const failFast = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ prompt: 'Fail fast', duration: 4, resolution: '480p', wait: false, queue: false }),
      });
      assert.equal(failFast.status, 409);

      // Job 2 and Job 3 auto-queue cleanly in FIFO order
      const r2 = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ prompt: 'Second clip', duration: 4, resolution: '480p', wait: false, webhookUrl }),
      });
      assert.equal(r2.status, 202);
      const j2 = await r2.json();
      assert.equal(j2.status, 'queued');
      assert.equal(j2.queuePosition, 1);

      const r3 = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ prompt: 'Third clip (cancel me)', duration: 4, resolution: '480p', wait: false, webhookUrl }),
      });
      assert.equal(r3.status, 202);
      const j3 = await r3.json();
      assert.equal(j3.status, 'queued');
      assert.equal(j3.queuePosition, 2);

      // /health and /v1/jobs/:id reflect queue state
      const health = await fetch(`${base}/health`).then((r) => r.json());
      assert.equal(health.queuedJobs, 2);
      const j2Check = await fetch(`${base}/v1/jobs/${j2.jobId}`, { headers: hdrs }).then((r) => r.json());
      assert.equal(j2Check.job.queuePosition, 1);

      // Cancel Job 3 while queued
      const cancelRes = await fetch(`${base}/v1/jobs/${j3.jobId}`, { method: 'DELETE', headers: hdrs });
      assert.equal(cancelRes.status, 200);
      const cancelJson = await cancelRes.json();
      assert.equal(cancelJson.status, 'cancelled');
      assert.equal(cancelJson.job.errorCode, 'CANCELLED');

      // Release Job 1 -> Job 2 should automatically drain and complete strictly after Job 1
      releaseFirstPoll();
      let job1Done;
      let job2Done;
      for (let i = 0; i < 40; i++) {
        job1Done = await fetch(`${base}/v1/jobs/${j1.jobId}`, { headers: hdrs }).then((r) => r.json());
        job2Done = await fetch(`${base}/v1/jobs/${j2.jobId}`, { headers: hdrs }).then((r) => r.json());
        if (job1Done.job.status === 'completed' && job2Done.job.status === 'completed' && receivedWebhooks.length >= 2) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.equal(job1Done.job.status, 'completed');
      assert.equal(job2Done.job.status, 'completed');
      assert.equal(maxObservedConcurrency, 1);
      assert.deepEqual(dispatchedPrompts, ['First clip', 'Second clip']);
      assert.equal(receivedWebhooks.length, 2);
      assert.equal(receivedWebhooks[0].eventHeader, 'job.completed');
      assert.equal(receivedWebhooks[0].body.jobId, j1.jobId);
      assert.equal(receivedWebhooks[1].body.jobId, j2.jobId);
      assert.ok(receivedWebhooks[1].body.mediaUrl.startsWith('/v1/media/'));
    } finally {
      await app.close();
      await ssrfApp.close();
      await new Promise((r) => webhookServer.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(tmpSsrfDir, { recursive: true, force: true });
    }
  });

  it('recovers previously POLL_TIMEOUT jobs via /v1/jobs/recover and delivers the finished MP4', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-timeout-rec-'));
    let pollCalls = 0;

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'rec-secret',
      minJobGapMs: 0,
      initialPollDelayMs: 0,
      pollIntervalMs: 5,
      recoveryThrottleMs: 0,
      sessionFactory: async () => ({ async close() {} }),
      rpcFactory: () => ({
        async getCredits() {
          return { vipCredit: 500, giftCredit: 0, purchaseCredit: 0, totalCredits: 500, vipLevel: 'ultra' };
        },
        async submitVideoGeneration() {
          return {
            submitId: 'sub-timeout-recover-1',
            taskId: 'task-rec-1',
            historyRecordId: 'hist-rec-1',
            durationSec: 30,
            resolution: '480p',
            aspectRatio: '16:9',
            model: 'seedance-2.5',
            modelReqKey: 'dreamina_seedance_45_pro',
            estimatedCredits: 600,
          };
        },
        async pollTask() {
          pollCalls += 1;
          if (pollCalls === 1) {
            throw new DreaminaRpcError('POLL_TIMEOUT', 'timed out first time', { retryable: true });
          }
          return {
            videoUrl: 'https://cdn.example.invalid/recovered.mp4',
            coverUrl: null,
            videoId: 'vid-rec-1',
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
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const hdrs = { Authorization: 'Bearer rec-secret', 'Content-Type': 'application/json' };

    try {
      await fetch(`${base}/v1/accounts/import`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          accounts: [{ id: 'acc_rec', status: 'active', creditsRemaining: 1000, maxConcurrency: 1 }],
        }),
      });

      const gen = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ prompt: 'Long 30s clip', duration: 30, resolution: '480p', wait: false }),
      }).then((r) => r.json());
      assert.equal(gen.ok, true);

      // Wait until first poll times out -> POLL_TIMEOUT
      let timedOutJob;
      for (let i = 0; i < 20; i++) {
        timedOutJob = await fetch(`${base}/v1/jobs/${gen.jobId}`, { headers: hdrs }).then((r) => r.json());
        if (timedOutJob.job.status === 'failed' && timedOutJob.job.errorCode === 'POLL_TIMEOUT') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(timedOutJob.job.errorCode, 'POLL_TIMEOUT');

      // Explicit recovery (or automatic recovery triggered on GET) finishes and delivers the MP4!
      await fetch(`${base}/v1/jobs/recover`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ includeTimedOut: true }),
      });

      let recovered;
      for (let i = 0; i < 30; i++) {
        recovered = await fetch(`${base}/v1/jobs/${gen.jobId}`, { headers: hdrs }).then((r) => r.json());
        if (recovered.job.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(recovered.job.status, 'completed');
      assert.equal(recovered.job.errorCode, null);
      assert.equal(recovered.job.mediaUrl, '/v1/media/sub-timeout-recover-1.mp4');
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-enables unlimited mode on eligible jobs, respects explicit enableUnlimited=false, rejects unlimitedOnly on 1080p/30s, and refreshes live credits on unlimited completion', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-unlimited-test-'));
    const submittedParams = [];
    let getCreditsCalls = 0;
    let liveCredits = 45902;

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'unlim-secret',
      minJobGapMs: 0,
      initialPollDelayMs: 0,
      pollIntervalMs: 5,
      // Long refresh interval to prove unlimited completion bypasses throttle
      creditRefreshIntervalMs: 60 * 60 * 1000,
      sessionFactory: async () => ({ async close() {} }),
      rpcFactory: () => ({
        async getCredits() {
          getCreditsCalls += 1;
          return { vipCredit: liveCredits, giftCredit: 0, purchaseCredit: 0, totalCredits: liveCredits, vipLevel: 'ultra' };
        },
        async submitVideoGeneration(params) {
          submittedParams.push({ ...params });
          return {
            submitId: `sub-u-${submittedParams.length}`,
            taskId: `task-u-${submittedParams.length}`,
            historyRecordId: `hist-u-${submittedParams.length}`,
            durationSec: params.duration,
            resolution: params.resolution,
            aspectRatio: params.aspectRatio || '16:9',
            model: params.model,
            modelReqKey: 'dreamina_seedance_45_pro',
            enableUnlimited: Boolean(params.enableUnlimited),
            upstreamEnableUnlimited: Boolean(params.enableUnlimited),
            estimatedCredits: params.enableUnlimited ? 0 : 128,
          };
        },
        async pollTask({ submitId }) {
          return { videoUrl: `https://cdn.example.invalid/${submitId}.mp4`, sizeBytes: 40 };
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
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const hdrs = { Authorization: 'Bearer unlim-secret', 'Content-Type': 'application/json' };

    try {
      await fetch(`${base}/v1/accounts/import`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          accounts: [{ id: 'acc_ultra', status: 'active', creditsRemaining: 45902, maxConcurrency: 1 }],
        }),
      });

      // 1. unlimitedOnly rejects 1080p and 30s with HTTP 400 UNLIMITED_NOT_ELIGIBLE without submitting
      const rej1080 = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ prompt: 'HD shot', model: 'seedance-2.5', resolution: '1080p', duration: 5, unlimitedOnly: true }),
      });
      assert.equal(rej1080.status, 400);
      assert.equal((await rej1080.json()).code, 'UNLIMITED_NOT_ELIGIBLE');

      const rej30s = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ prompt: 'Long shot', model: 'seedance-2.5', resolution: '720p', duration: 30, unlimited_only: true }),
      });
      assert.equal(rej30s.status, 400);
      assert.equal((await rej30s.json()).code, 'UNLIMITED_NOT_ELIGIBLE');
      assert.equal(submittedParams.length, 0);

      // 2. Default autoUnlimited=true enables unlimited automatically for seedance-2.5 720p 4s
      const autoRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ prompt: 'Auto unlimited 720p', model: 'seedance-2.5', resolution: '720p', duration: 4 }),
      });
      assert.equal(autoRes.status, 200);
      const autoJson = await autoRes.json();
      assert.equal(autoJson.enableUnlimited, true);
      assert.equal(autoJson.unlimitedEligible, true);
      assert.equal(autoJson.estimatedCredits, 0);
      assert.equal(autoJson.creditsSpent, 0);
      assert.equal(autoJson.creditsRemainingAfter, 45902);
      assert.equal(submittedParams[0].enableUnlimited, true);
      assert.equal(getCreditsCalls, 1);

      // 3. Explicit enableUnlimited=false opts out and bills normal credits
      const paidRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          prompt: 'Explicit paid 720p',
          model: 'seedance-2.5',
          resolution: '720p',
          duration: 4,
          enable_unlimited: false,
        }),
      });
      assert.equal(paidRes.status, 200);
      const paidJson = await paidRes.json();
      assert.equal(paidJson.enableUnlimited, false);
      assert.equal(paidJson.estimatedCredits, 128);
      assert.equal(submittedParams[1].enableUnlimited, false);
      // Throttled for paid job because last refresh was just done
      assert.equal(getCreditsCalls, 1);

      // 4. Unlimited job on 0-credit active account never flips account to exhausted when balance stays 0
      app.store.updateAccount('acc_ultra', { creditsRemaining: 0, status: 'active' });
      liveCredits = 0;
      const zeroRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          prompt: 'Zero balance unlimited',
          model: 'seedance-2.0',
          resolution: '720p',
          duration: 5,
          enable_unlimited: true,
          unlimited_only: true,
        }),
      });
      assert.equal(zeroRes.status, 200);
      const zeroJson = await zeroRes.json();
      assert.equal(zeroJson.enableUnlimited, true);
      assert.equal(zeroJson.creditsSpent, 0);
      assert.equal(getCreditsCalls, 2);
      assert.equal(app.store.get('acc_ultra').status, 'active');
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles UNLIMITED_UNAVAILABLE (ret=1311) without exhausting account: rejects unlimitedOnly with 409 and falls back to paid for autoUnlimited', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-unlim-1311-'));
    const calls = [];

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'unlim-1311-secret',
      minJobGapMs: 0,
      initialPollDelayMs: 0,
      pollIntervalMs: 5,
      creditRefreshIntervalMs: 0,
      sessionFactory: async () => ({ async close() {} }),
      rpcFactory: () => ({
        async getCredits() {
          return { vipCredit: 45950, giftCredit: 0, purchaseCredit: 0, totalCredits: 45950, vipLevel: 'ultra' };
        },
        async getUnlimitedBenefitCards({ history }) {
          return { cards: history ? [{ card_id: 'old_1', model_name: 'Seedance 2.5', status: 'expired' }] : [] };
        },
        async getRawBenefitMetadata() {
          return { metadata_list: [] };
        },
        async submitVideoGeneration(params) {
          calls.push({ enableUnlimited: Boolean(params.enableUnlimited) });
          if (params.enableUnlimited) {
            throw new DreaminaRpcError(
              'UNLIMITED_UNAVAILABLE',
              '[DreaminaRpc:aigc_draft/generate] Unlimited generations have ended. Future generations will use credits.',
              { ret: '1311' }
            );
          }
          return {
            submitId: 'sub-paid-fb-1',
            taskId: 'task-paid-fb-1',
            historyRecordId: 'hist-paid-fb-1',
            durationSec: params.duration,
            resolution: params.resolution,
            aspectRatio: '16:9',
            model: params.model,
            modelReqKey: 'dreamina_seedance_45_pro',
            enableUnlimited: false,
            estimatedCredits: 128,
          };
        },
        async pollTask({ submitId }) {
          return { videoUrl: `https://cdn.example.invalid/${submitId}.mp4`, sizeBytes: 40 };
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
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const hdrs = { Authorization: 'Bearer unlim-1311-secret', 'Content-Type': 'application/json' };

    try {
      await fetch(`${base}/v1/accounts/import`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          accounts: [{ id: 'acc_expired_unlim', status: 'active', creditsRemaining: 45950, maxConcurrency: 1 }],
        }),
      });

      // 1. GET /v1/accounts/:id/unlimited exposes live cards
      const uInfo = await fetch(`${base}/v1/accounts/acc_expired_unlim/unlimited`, { headers: hdrs }).then((r) => r.json());
      assert.equal(uInfo.ok, true);
      assert.equal(uInfo.activeCards.length, 0);
      assert.equal(uInfo.historyCards.length, 1);

      // 2. unlimitedOnly:true fails fast with 409 UNLIMITED_UNAVAILABLE and NEVER zeroes credits or marks exhausted!
      const strictRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          prompt: 'Strict unlimited only',
          model: 'seedance-2.5',
          resolution: '720p',
          duration: 4,
          enableUnlimited: true,
          unlimitedOnly: true,
        }),
      });
      assert.equal(strictRes.status, 409);
      assert.equal((await strictRes.json()).code, 'UNLIMITED_UNAVAILABLE');
      assert.equal(app.store.get('acc_expired_unlim').status, 'active');
      assert.equal(app.store.get('acc_expired_unlim').creditsRemaining, 45950);
      assert.equal(calls.length, 1);

      // 2b. Second strict unlimitedOnly request hits fast-path 1311 cooldown cache (no duplicate upstream RPC)
      const strictCachedRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          prompt: 'Strict unlimited cached',
          model: 'seedance-2.5',
          resolution: '720p',
          duration: 4,
          enableUnlimited: true,
          unlimitedOnly: true,
        }),
      });
      assert.equal(strictCachedRes.status, 409);
      const strictCachedJson = await strictCachedRes.json();
      assert.equal(strictCachedJson.code, 'UNLIMITED_UNAVAILABLE');
      assert.equal(strictCachedJson.cached, true);
      assert.equal(calls.length, 1);

      // 3. Default autoUnlimited (without unlimitedOnly) skips doomed unlimited call via cooldown and goes straight to paid
      const autoFbRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          prompt: 'Auto fallback to paid',
          model: 'seedance-2.5',
          resolution: '720p',
          duration: 4,
        }),
      });
      assert.equal(autoFbRes.status, 200);
      const autoFbJson = await autoFbRes.json();
      assert.equal(autoFbJson.enableUnlimited, false);
      assert.equal(autoFbJson.estimatedCredits, 128);
      assert.deepEqual(calls, [{ enableUnlimited: true }, { enableUnlimited: false }]);
      assert.equal(app.store.get('acc_expired_unlim').status, 'active');

      // 4. Clearing cooldown via /unlimited lets autoUnlimited probe unlimited once and fall back inline on 1311
      await fetch(`${base}/v1/accounts/acc_expired_unlim/unlimited`, { headers: hdrs });
      const inlineFbRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          prompt: 'Inline 1311 fallback to paid',
          model: 'seedance-2.5',
          resolution: '720p',
          duration: 4,
        }),
      });
      assert.equal(inlineFbRes.status, 200);
      const inlineFbJson = await inlineFbRes.json();
      assert.equal(inlineFbJson.enableUnlimited, false);
      assert.deepEqual(calls, [
        { enableUnlimited: true },
        { enableUnlimited: false },
        { enableUnlimited: true },
        { enableUnlimited: false },
      ]);
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
