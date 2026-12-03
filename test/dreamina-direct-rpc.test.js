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

  it('builds valid T2V, First/End Frame, Omni Reference Images/Videos/Audios, Start/End Video & Video Edit payloads', () => {
    assert.throws(
      () => buildGeneratePayload({ prompt: '   ' }),
      (err) => err instanceof DreaminaRpcError && err.code === 'INVALID_PROMPT'
    );
    assert.throws(
      () => buildGeneratePayload({ prompt: 'test', firstFrame: 'https://example.com/a.png' }),
      (err) => err instanceof DreaminaRpcError && err.code === 'MEDIA_UPLOAD_REQUIRED'
    );

    // 1. Standard T2V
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

    // 2. Start + End Frame Interpolation (`first_last_frames`)
    const flf = buildGeneratePayload({
      prompt: 'Smooth morph between start and end frame',
      duration: 5,
      resolution: '720p',
      uploadedFirstFrame: { uri: 'tos-us/start.png', width: 1280, height: 720, format: 'png' },
      uploadedLastFrame: { uri: 'tos-us/end.png', width: 1280, height: 720, format: 'png' },
    });
    assert.equal(flf.functionMode, 'first_last_frames');
    assert.equal(flf.hasReferenceImage, true);
    assert.equal(flf.hasInputVideo, false);
    const flfInput = JSON.parse(flf.body.draft_content).component_list[0].abilities.gen_video.text_to_video_params.video_gen_inputs[0];
    assert.equal(flfInput.first_frame_image.image_uri, 'tos-us/start.png');
    assert.equal(flfInput.end_frame_image.image_uri, 'tos-us/end.png');

    // 3. Omni Reference (Reference Images + Reference Video + Reference Audio with @tags) -> switches benefit_type!
    const omni = buildGeneratePayload({
      prompt: 'Animate @image1 walking with motion from @video1 synced to @audio1',
      duration: 5,
      resolution: '720p',
      uploadedReferenceImages: [{ uri: 'tos-us/hero.png', width: 1024, height: 1024, format: 'png' }],
      uploadedReferenceVideos: [{ vid: 'v09044g4ref', width: 1280, height: 720, duration: 4, durationMs: 4000 }],
      uploadedReferenceAudios: [{ vid: 'a09044g4bgm', duration: 5, durationMs: 5000 }],
    });
    assert.equal(omni.functionMode, 'omni_reference');
    assert.equal(omni.hasInputVideo, true);
    assert.equal(omni.materialCount, 3);
    assert.equal(omni.benefitType, 'seedance_25_720p_output');
    const omniDraft = JSON.parse(omni.body.draft_content);
    assert.ok(omniDraft.min_features.includes('AIGC_Video_UnifiedEdit'));
    const omniEdit = omniDraft.component_list[0].abilities.gen_video.text_to_video_params.video_gen_inputs[0].unified_edit_input;
    assert.equal(omniEdit.material_list.length, 3);
    assert.equal(omniEdit.material_list[0].material_type, 'image');
    assert.equal(omniEdit.material_list[1].material_type, 'video');
    assert.equal(omniEdit.material_list[1].video_info.vid, 'v09044g4ref');
    assert.equal(omniEdit.material_list[2].material_type, 'audio');
    assert.equal(omniEdit.material_list[2].audio_info.vid, 'a09044g4bgm');
    assert.ok(omniEdit.meta_list.some((m) => m.meta_type === 'image' && m.material_ref.material_idx === 0));
    assert.ok(omniEdit.meta_list.some((m) => m.meta_type === 'video' && m.material_ref.material_idx === 1));
    assert.ok(omniEdit.meta_list.some((m) => m.meta_type === 'audio' && m.material_ref.material_idx === 2));

    // 4. Start Video Continuation (`extend_input`) & Start + End Video Bridge & Edit Video (`edit_input`)
    const ext = buildGeneratePayload({
      prompt: 'Continue camera forward into the neon tunnel',
      duration: 5,
      resolution: '480p',
      uploadedStartVideo: { vid: 'v_start_clip', width: 1280, height: 720, duration: 4, durationMs: 4000 },
    });
    const extEdit = JSON.parse(ext.body.draft_content).component_list[0].abilities.gen_video.text_to_video_params.video_gen_inputs[0].unified_edit_input;
    assert.deepEqual(extEdit.extend_input, { enable: true, extend_from_material_idx: 0 });
    assert.equal(ext.benefitType, 'seedance_25_480p_output');

    const startEnd = buildGeneratePayload({
      prompt: 'Cinematic whip pan connecting both clips',
      duration: 5,
      resolution: '480p',
      uploadedStartVideo: { vid: 'v_start', width: 1280, height: 720, duration: 3, durationMs: 3000 },
      uploadedEndVideo: { vid: 'v_end', width: 1280, height: 720, duration: 3, durationMs: 3000 },
    });
    const seEdit = JSON.parse(startEnd.body.draft_content).component_list[0].abilities.gen_video.text_to_video_params.video_gen_inputs[0].unified_edit_input;
    assert.equal(seEdit.material_list.length, 2);
    assert.equal(seEdit.extend_input, undefined);
    assert.ok(seEdit.meta_list.some((m) => m.meta_type === 'video' && m.material_ref.material_idx === 0));
    assert.ok(seEdit.meta_list.some((m) => m.meta_type === 'video' && m.material_ref.material_idx === 1));

    const edited = buildGeneratePayload({
      prompt: 'Replace the sky with northern lights',
      duration: 5,
      resolution: '480p',
      uploadedEditVideo: { vid: 'v_edit', width: 1280, height: 720, duration: 5, durationMs: 5000 },
      editStartMs: 1000,
      editEndMs: 4000,
    });
    const edObj = JSON.parse(edited.body.draft_content).component_list[0].abilities.gen_video.text_to_video_params.video_gen_inputs[0].unified_edit_input;
    assert.deepEqual(edObj.edit_input, {
      enable: true,
      edit_from_material_idx: 0,
      start_timestamp_ms: 1000,
      end_timestamp_ms: 4000,
    });

    const flash = buildGeneratePayload({ prompt: 'Fast test', model: 'seedance-2.5-flash', duration: 99 });
    assert.equal(flash.modelReqKey, 'dreamina_seedance_45_flash');
    assert.equal(flash.durationSec, 30);
    assert.equal(flash.estimatedCredits, 210);

    const veoFast = buildGeneratePayload({ prompt: 'Drone shot', model: 'veo-3.1-fast', resolution: '720p', duration: 8 });
    assert.equal(veoFast.modelReqKey, 'dreamina_veo31_fast_generate_video');
    assert.equal(veoFast.benefitType, 'dreamina_veo_31_fast_720p_output');
    assert.equal(veoFast.estimatedCredits, 176);

    // 5. Unlimited mode payload (`enable_unlimited: true`, sceneOptions.enableUnlimited: true, 0 estimated credits)
    const unlim = buildGeneratePayload({
      prompt: 'Zero-credit unlimited mode test',
      model: 'seedance-2.5',
      resolution: '720p',
      duration: 4,
      enableUnlimited: true,
    });
    assert.equal(unlim.enableUnlimited, true);
    assert.equal(unlim.unlimitedEligible, true);
    assert.equal(unlim.estimatedCredits, 0);
    assert.equal(unlim.body.enable_unlimited, true);
    assert.equal(unlim.body.extend.m_video_commerce_info.benefit_type, 'seedance_25_720p_no_input_video_output');
    assert.equal(unlim.body.extend.m_video_commerce_info.amount, 4);
    const unlimMetrics = JSON.parse(unlim.body.metrics_extra);
    const unlimScene = JSON.parse(unlimMetrics.sceneOptions);
    assert.equal(unlimScene[0].enableUnlimited, true);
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
    // Regression: "Can't generate..." contains "rate" substring and MUST NOT trigger RATE_LIMITED
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '5000', errmsg: "Can't generate this video due to prompt restrictions" } }, 'test'),
      (e) => e.code === 'SAFETY_REJECTED'
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '5001', errmsg: 'Failed to generate video with invalid aspect' } }, 'test'),
      (e) => e.code === 'API_ERROR'
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '429', errmsg: 'Rate limit exceeded, too many requests' } }, 'test'),
      (e) => e.code === 'RATE_LIMITED'
    );
    // Regression: ret='1000' ("invalid parameter") is a 400 bad request, NOT AUTH_EXPIRED
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '1000', errmsg: 'invalid parameter' } }, 'test'),
      (e) => e.code === 'INVALID_PARAMETER' && e.authExpired === false
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '1015', errmsg: 'user not logged in' } }, 'test'),
      (e) => e.code === 'AUTH_EXPIRED' && e.authExpired === true
    );
    // Regression: "Unlimited generations have ended. Future generations will use credits." (ret=1311)
    // contains the word "credits" and MUST classify as UNLIMITED_UNAVAILABLE, NEVER INSUFFICIENT_CREDITS!
    assert.throws(
      () =>
        classifyDreaminaResponse(
          { ok: true, json: { ret: '1311', errmsg: 'Unlimited generations have ended. Future generations will use credits.' } },
          'test'
        ),
      (e) => e.code === 'UNLIMITED_UNAVAILABLE'
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '1312', errmsg: 'unlimited concurrency exceeded' } }, 'test'),
      (e) => e.code === 'UNLIMITED_CONCURRENCY_EXCEEDED' && e.retryable === true
    );
    assert.throws(
      () => classifyDreaminaResponse({ ok: true, json: { ret: '-6', errmsg: 'shark not pass reject' } }, 'test'),
      (e) => e.code === 'SHARK_REJECTED' && e.retryable === true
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
