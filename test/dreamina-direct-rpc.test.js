'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  DreaminaRpcError,
  DreaminaDirectRpc,
  resolveRegionalEndpoints,
  computeDreaminaSignHeader,
  buildGeneratePayload,
  classifyDreaminaResponse,
  extractVideoResultFromHistoryEntry,
} = require('../src/lib/dreamina-direct-rpc');

describe('dreamina-direct-rpc: Signature, Payloads & Direct-RPC Client', () => {
  it('computes authentic CapCut sign header matching captured Dreamina HAR vector', () => {
    const res = computeDreaminaSignHeader('/mweb/v1/aigc_draft/generate', {
      deviceTime: 1795644119,
      tdid: '',
    });
    assert.equal(res.sign, '39a8b54067c209958344b12157fcdbd3');
    assert.equal(res.pf, '7');
    assert.equal(res.appvr, '8.4.0');
  });

  it('resolves regional mweb & commerce origins for US/CA vs ROW/DE', () => {
    const us = resolveRegionalEndpoints('US');
    assert.equal(us.mwebOrigin, 'https://dreamina-api-us-ttp2.us.capcut.com');
    assert.equal(us.commerceOrigin, 'https://commerce-us-ttp2.us.capcut.com');

    const sg = resolveRegionalEndpoints('DE');
    assert.equal(sg.mwebOrigin, 'https://mweb-api-sg.capcut.com');
    assert.equal(sg.commerceOrigin, 'https://commerce-api-sg.capcut.com');
  });

  it('builds valid Seedance 2.5 Pro/Flash payloads and rejects empty prompt or unsupported reference images', () => {
    assert.throws(
      () => buildGeneratePayload({ prompt: '   ' }),
      (err) => err instanceof DreaminaRpcError && err.code === 'INVALID_PROMPT'
    );
    assert.throws(
      () => buildGeneratePayload({ prompt: 'test', firstFrame: 'https://example.com/a.png' }),
      (err) => err instanceof DreaminaRpcError && err.code === 'UNSUPPORTED_REFERENCE_IMAGE'
    );

    const pro = buildGeneratePayload({
      prompt: 'Ocean waves at golden hour',
      duration: 4,
      resolution: '720p',
      aspectRatio: '16:9',
      model: 'seedance-2.5',
      workspaceId: 998877,
    });
    assert.equal(pro.modelReqKey, 'dreamina_seedance_45_pro');
    assert.equal(pro.durationSec, 4);
    assert.equal(pro.resolution, '720p');
    assert.equal(pro.body.extend.workspace_id, 998877);
    assert.equal(pro.body.extend.m_video_commerce_info.benefit_type, 'seedance_25_720p_no_input_video_output');

    const draft = JSON.parse(pro.body.draft_content);
    assert.equal(draft.component_list[0].abilities.gen_video.text_to_video_params.video_gen_inputs[0].duration_ms, 4000);

    const flash = buildGeneratePayload({ prompt: 'Fast test', model: 'seedance-2.5-flash', duration: 99 });
    assert.equal(flash.modelReqKey, 'dreamina_seedance_45_flash');
    assert.equal(flash.durationSec, 30);
    assert.equal(flash.estimatedCredits, 210);

    const veoFast = buildGeneratePayload({ prompt: 'Drone shot', model: 'veo-3.1-fast', resolution: '720p', duration: 8 });
    assert.equal(veoFast.modelReqKey, 'dreamina_veo31_fast_generate_video');
    assert.equal(veoFast.benefitType, 'dreamina_veo_31_fast_720p_output');
    assert.equal(veoFast.estimatedCredits, 176);
  });

  it('classifies HTTP and ret error codes accurately', () => {
    assert.throws(
      () => classifyDreaminaResponse({ ok: false, status: 401 }, 'test'),
      (e) => e.code === 'AUTH_EXPIRED' && e.authExpired === true
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '1006', errmsg: 'insufficient credit balance' } }, 'test'),
      (e) => e.code === 'INSUFFICIENT_CREDITS'
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '5001', errmsg: 'too many requests' } }, 'test'),
      (e) => e.code === 'RATE_LIMITED' && e.retryable === true
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '6001', errmsg: 'security captcha verify' } }, 'test'),
      (e) => e.code === 'RISK_CHALLENGE'
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '6002', errmsg: 'account suspended for abnormal behavior' } }, 'test'),
      (e) => e.code === 'ACCOUNT_BANNED' && e.retryable === false
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '7001', errmsg: 'safety policy violation' } }, 'test'),
      (e) => e.code === 'SAFETY_REJECTED'
    );
  });

  it('extracts video URL and metadata from history entry and runs mocked Direct-RPC lifecycle', async () => {
    const calls = [];
    const fakeMp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(32)]);
    const cdn = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fakeMp4.length });
      res.end(fakeMp4);
    });
    await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
    const cdnUrl = `http://127.0.0.1:${cdn.address().port}/video.mp4`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreamina-rpc-test-'));
    try {
      const mockSession = {
        proxyCountry: 'US',
        async navigateOrOpen() {
          return { tabId: 42 };
        },
        async execInPage(tabId, action) {
          assert.equal(tabId, 42);
          if (action === 'get_web_meta') {
            return {
              did: '7709639306532652545',
              mwebOrigin: 'https://mweb-api-sg.capcut.com',
              commerceOrigin: 'https://commerce-api-sg.capcut.com',
              detectedRegion: 'SG',
              platform: 'MacIntel',
            };
          }
          return null;
        },
        async fetchInPage(tabId, reqOpts) {
          assert.equal(tabId, 42);
          calls.push(reqOpts);
          if (reqOpts.url.includes('/commerce/v1/benefits/user_credit')) {
            return {
              ok: true,
              status: 200,
              json: {
                ret: '0',
                data: {
                  credit: { vip_credit: 100, gift_credit: 25, purchase_credit: 5 },
                  credits_detail: { vip_credits: [{ vip_level: 'plus' }] },
                },
              },
            };
          }
          if (reqOpts.url.includes('/mweb/v1/workspace/create')) {
            return { ok: true, status: 200, json: { ret: '0', data: { workspace_id: 123456 } } };
          }
          if (reqOpts.url.includes('/mweb/v1/aigc_draft/generate')) {
            return {
              ok: true,
              status: 200,
              json: {
                ret: '0',
                data: {
                  aigc_data: {
                    history_record_id: 'hist-1',
                    task: { task_id: 'task-1', status: 20 },
                  },
                },
              },
            };
          }
          if (reqOpts.url.includes('/mweb/v1/get_history_by_ids')) {
            const submitId = reqOpts.body.submit_ids[0];
            return {
              ok: true,
              status: 200,
              json: {
                ret: '0',
                data: {
                  [submitId]: {
                    task: { status: 50 },
                    item_list: [
                      {
                        video: {
                          video_id: 'vid-abc',
                          duration_ms: 4000,
                          cover_url: 'https://cdn.example/cover.jpg',
                          transcoded_video: { origin: { video_url: cdnUrl, size: fakeMp4.length, md5: 'abc' } },
                        },
                      },
                    ],
                  },
                },
              },
            };
          }
          throw new Error(`Unexpected URL: ${reqOpts.url}`);
        },
      };

      const rpc = new DreaminaDirectRpc({ session: mockSession });
      const credits = await rpc.getCredits();
      assert.equal(credits.totalCredits, 130);
      assert.equal(credits.vipLevel, 'plus');
      assert.equal(rpc.did, '7709639306532652545');
      assert.equal(rpc.mwebOrigin, 'https://mweb-api-sg.capcut.com');

      const submitted = await rpc.submitVideoGeneration({ prompt: 'A calm sunset over the ocean', duration: 4 });
      assert.equal(submitted.taskId, 'task-1');
      assert.ok(calls.some((c) => c.url.includes('https://mweb-api-sg.capcut.com/mweb/v1/aigc_draft/generate') && c.url.includes('webId=7709639306532652545') && c.url.includes('os=mac')));

      const polled = await rpc.pollTask({ submitId: submitted.submitId, initialDelayMs: 0, pollIntervalMs: 5, timeoutMs: 2000 });
      assert.equal(polled.videoId, 'vid-abc');

      const dest = path.join(tmpDir, 'out.mp4');
      const dl = await rpc.downloadVideo(polled.videoUrl, dest);
      assert.equal(dl.bytes, fakeMp4.length);
      assert.equal(fs.existsSync(dest), true);

      assert.equal(extractVideoResultFromHistoryEntry(null), null);
    } finally {
      await new Promise((r) => cdn.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
