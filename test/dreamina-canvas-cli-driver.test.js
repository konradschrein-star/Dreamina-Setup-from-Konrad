'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  classifyCanvasCliError,
  resolveCanvasCliModel,
  rewritePromptRefsForCanvasCli,
} = require('../src/lib/dreamina-canvas-cli-driver');
const { createApiServer } = require('../src/server');

describe('dreamina-canvas-cli-driver: Official Dreamina CLI Alternative Backend', () => {
  it('rewrites @image/@video/@audio/@start_video placeholders and resolves live CLI models & errors', () => {
    const rewritten = rewritePromptRefsForCanvasCli(
      'Have @image1 walk from @start_video to @end_video with @video1 motion and @audio1 sound',
      {
        images: [{ resourceId: '11111111-1111-1111-1111-111111111111' }],
        videos: [{ resourceId: '22222222-2222-2222-2222-222222222222' }],
        audios: [{ resourceId: '33333333-3333-3333-3333-333333333333' }],
        startVideo: { resourceId: '44444444-4444-4444-4444-444444444444' },
        endVideo: { resourceId: '55555555-5555-5555-5555-555555555555' },
      }
    );
    assert.equal(
      rewritten,
      'Have {{res:11111111-1111-1111-1111-111111111111}} walk from {{res:44444444-4444-4444-4444-444444444444}} to {{res:55555555-5555-5555-5555-555555555555}} with {{res:22222222-2222-2222-2222-222222222222}} motion and {{res:33333333-3333-3333-3333-333333333333}} sound'
    );

    const resolved = resolveCanvasCliModel('seedance-2.5', '720p', 't2v', [
      {
        model: 'seedance_2_5_pro',
        displayName: 'Seedance 2.5',
        aliases: ['seedance-2.5'],
        modes: [{ name: 't2v', flags: [{ flag: 'resolution', values: ['480P', '720P', '1080P'] }] }],
      },
    ]);
    assert.equal(resolved.canonicalModel, 'seedance_2_5_pro');
    assert.equal(resolved.resolvedResolution, '720P');

    assert.equal(classifyCanvasCliError(11, { error: { code: 40011, message: 'Login required' } }, '').code, 'AUTH_EXPIRED');
    assert.equal(
      classifyCanvasCliError(1, { error: { code: 10000, reason: 'vip_membership_required', message: 'VIP needed' } }, '').code,
      'VIP_MEMBERSHIP_REQUIRED'
    );
    assert.equal(classifyCanvasCliError(13, { error: { message: 'Safety policy block' } }, '').code, 'SAFETY_REJECTED');
    assert.equal(classifyCanvasCliError(20, { error: { message: 'Timed out' } }, '').code, 'POLL_TIMEOUT');
  });

  it('runs official OAuth device flow and full multimodal video generation through canvas-cli with zero Chromium', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-cli-backend-'));
    const calls = [];
    let loggedIn = false;

    const cliExecFn = async (_bin, args) => {
      // Strip global flags (--format json --non-interactive --profile <p>)
      const profileIdx = args.indexOf('--profile');
      const sub = args.slice(profileIdx + 2);
      calls.push(sub);

      const cmd = sub.slice(0, 2).join(' ');
      if (sub[0] === 'version') {
        return { exitCode: 0, stdout: JSON.stringify({ schemaVersion: '2', ok: true, data: { version: '1.4.0' } }), stderr: '' };
      }
      if (cmd === 'auth status') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: { status: loggedIn ? 'logged_in' : 'not_logged_in', state: { loggedIn } },
          }),
          stderr: '',
        };
      }
      if (cmd === 'auth login') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: {
              status: 'authorization_required',
              challenge: {
                deviceCode: 'dev_code_xyz',
                userCode: 'ABCD-1234',
                verificationUri: 'https://dreamina.capcut.com/auth/device',
                verificationUriComplete: 'https://dreamina.capcut.com/auth/device?code=ABCD-1234',
              },
            },
          }),
          stderr: '',
        };
      }
      if (cmd === 'auth wait') {
        loggedIn = true;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ schemaVersion: '2', ok: true, data: { status: 'logged_in', state: { loggedIn: true } } }),
          stderr: '',
        };
      }
      if (cmd === 'auth account') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: { displayName: 'Konrad', availableCredits: '4200', isVip: true, vipLevel: 'ultra', userId: 12345 },
          }),
          stderr: '',
        };
      }
      if (cmd === 'canvas ls') {
        return { exitCode: 0, stdout: JSON.stringify({ schemaVersion: '2', ok: true, data: { items: [] } }), stderr: '' };
      }
      if (cmd === 'canvas create') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: { project: { projectId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', name: 'Dreamina API Workspace' } },
          }),
          stderr: '',
        };
      }
      if (cmd === 'model list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: {
              items: [
                {
                  model: 'seedance_2_5',
                  displayName: 'Seedance 2.5',
                  aliases: ['seedance-2.5'],
                  modes: [{ name: 'm2v', flags: [{ flag: 'resolution', values: ['480P', '720P'] }] }],
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (cmd === 'resource upload') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: { resourceId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', mediaType: 'image' },
          }),
          stderr: '',
        };
      }
      if (sub.slice(0, 3).join(' ') === 'node create video') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ schemaVersion: '2', ok: true, data: { node: { nodeId: 'node_video_01' } } }),
          stderr: '',
        };
      }
      if (cmd === 'node quote') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: { totalMaxCredits: 60, confirmationRequired: true },
          }),
          stderr: '',
        };
      }
      if (cmd === 'node confirm') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: { creditConfirmationToken: 'tok_approved_60', creditCeiling: 60 },
          }),
          stderr: '',
        };
      }
      if (cmd === 'node run') {
        const sidIdx = sub.indexOf('--submit-id');
        const sid = sidIdx >= 0 ? sub[sidIdx + 1] : 'cccccccc-cccc-cccc-cccc-cccccccccccc';
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: { items: [{ nodeId: 'node_video_01', submitId: sid, state: 'accepted' }] },
          }),
          stderr: '',
        };
      }
      if (cmd === 'operation wait') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: {
              state: 'succeeded',
              resources: [{ resourceId: 'dddddddd-dddd-dddd-dddd-dddddddddddd', state: 'succeeded', width: 854, height: 480 }],
            },
          }),
          stderr: '',
        };
      }
      if (cmd === 'resource download') {
        const outIdx = sub.indexOf('--output');
        const dest = sub[outIdx + 1];
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const fakeMp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(16)]);
        fs.writeFileSync(dest, fakeMp4);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: { resourceId: 'dddddddd-dddd-dddd-dddd-dddddddddddd', path: dest, size: fakeMp4.length },
          }),
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: JSON.stringify({ ok: false, error: { message: `Unhandled mock CLI call: ${sub.join(' ')}` } }), stderr: '' };
    };

    const app = createApiServer({
      dataDir: tmpDir,
      apiKey: 'cli-test-secret',
      backend: 'canvas-cli',
      cliExecFn,
      minJobGapMs: 0,
      initialPollDelayMs: 0,
      pollIntervalMs: 5,
    });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const hdrs = { Authorization: 'Bearer cli-test-secret', 'Content-Type': 'application/json' };

    try {
      const health = await fetch(`${base}/health`).then((r) => r.json());
      assert.equal(health.defaultBackend, 'canvas-cli');

      const stBefore = await fetch(`${base}/v1/cli/status`, { headers: hdrs }).then((r) => r.json());
      assert.equal(stBefore.installed, true);
      assert.equal(stBefore.version, '1.4.0');
      assert.equal(stBefore.loggedIn, false);

      // OAuth Device Flow via REST API
      const login = await fetch(`${base}/v1/cli/auth/login`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ profile: 'default' }),
      }).then((r) => r.json());
      assert.equal(login.ok, true);
      assert.equal(login.challenge.deviceCode, 'dev_code_xyz');

      const waited = await fetch(`${base}/v1/cli/auth/wait`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ profile: 'default', deviceCode: 'dev_code_xyz' }),
      }).then((r) => r.json());
      assert.equal(waited.ok, true);
      assert.equal(waited.account.backend, 'canvas-cli');
      assert.equal(waited.account.creditsRemaining, 4200);
      assert.equal(waited.account.cliProjectId, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');

      // Generate multimodal video via official canvas-cli (zero Chromium sessions opened!)
      const genRes = await fetch(`${base}/v1/video/generate`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          model: 'seedance-2.5',
          prompt: 'Animate @image1 walking down a sunlit street',
          resolution: '480p',
          duration: 4,
          referenceImages: ['https://example.com/char.png'],
        }),
      });
      assert.equal(genRes.status, 200);
      const genJson = await genRes.json();
      assert.equal(genJson.ok, true);
      assert.equal(genJson.status, 'completed');
      assert.ok(genJson.mediaUrl.startsWith('/v1/media/'));
      assert.equal(app.activeSessions.size, 0);

      // Verify exact CLI call sequence included m2v prompt placeholder + quote + confirm + run + wait + download
      const createCall = calls.find((c) => c.slice(0, 3).join(' ') === 'node create video');
      assert.ok(createCall, 'expected node create video call');
      assert.ok(createCall.includes('--mode') && createCall.includes('m2v'));
      assert.ok(createCall.includes('Animate {{res:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb}} walking down a sunlit street'));
      assert.ok(calls.some((c) => c.slice(0, 2).join(' ') === 'node confirm'));
      assert.ok(calls.some((c) => c.slice(0, 2).join(' ') === 'resource download'));

      const mp4Res = await fetch(`${base}${genJson.mediaUrl}`, { headers: { Authorization: 'Bearer cli-test-secret' } });
      assert.equal(mp4Res.status, 200);
      const mp4Buf = Buffer.from(await mp4Res.arrayBuffer());
      assert.equal(mp4Buf.subarray(4, 8).toString('latin1'), 'ftyp');
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
