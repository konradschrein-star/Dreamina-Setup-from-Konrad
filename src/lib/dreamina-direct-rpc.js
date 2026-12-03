'use strict';

/**
 * Dreamina Direct-RPC Client (Zero-CDP, Browser-Hosted via MV3 Extension Bridge).
 *
 * Executes authenticated CapCut/Dreamina API calls inside a persistent AliasMode
 * Chromium 155 tab (`world: "MAIN"` `window.fetch()`) so ByteDance `webmssdk`
 * automatically attaches `msToken`, `X-Bogus`, and `X-Gnarly` while this module
 * constructs the authentic CapCut app-layer `sign` header and Seedance 2.5
 * `aigc_draft/generate` / `get_history_by_ids` payloads.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');

const { estimateGenerationCost, indexLiveBenefitPricing } = require('./dreamina-pricing');
const { uploadImageToDreamina, uploadVodMediaToDreamina } = require('./dreamina-uploader');
const { parseHttpResponse } = require('./egress');
const { startLocalProxyRelay } = require('./local-proxy-relay');

const DREAMINA_APP_ID = '513641';
const DREAMINA_APP_VERSION = '8.4.0';
const DREAMINA_SDK_VERSION = '48.0.0';
const DREAMINA_PLATFORM_CODE = '7';
const DREAMINA_SIGN_VERSION = '1';
const DREAMINA_WEB_VERSION = '7.5.0';
const DREAMINA_DA_VERSION = '3.3.40';

const MODEL_REQ_KEYS = Object.freeze({
  'seedance-2.5': 'dreamina_seedance_45_pro',
  'seedance-2.5-pro': 'dreamina_seedance_45_pro',
  'dreamina_seedance_45_pro': 'dreamina_seedance_45_pro',
  'seedance-2.5-flash': 'dreamina_seedance_45_flash',
  'dreamina_seedance_45_flash': 'dreamina_seedance_45_flash',
  'seedance-2.5-draft': 'dreamina_seedance_45_pro',
});

const BENEFIT_TYPES_BY_RESOLUTION = Object.freeze({
  '480p': 'seedance_25_480p_no_input_video_output',
  '720p': 'seedance_25_720p_no_input_video_output',
  '1080p': 'seedance_25_1080p_no_input_video_output',
  '4k': 'seedance_25_4k_no_input_video_output',
});

const REGION_HOSTS = Object.freeze({
  US: {
    mwebOrigin: 'https://dreamina-api-us-ttp2.us.capcut.com',
    commerceOrigin: 'https://commerce-us-ttp2.us.capcut.com',
    region: 'US',
  },
  CA: {
    mwebOrigin: 'https://dreamina-api-us-ttp2.us.capcut.com',
    commerceOrigin: 'https://commerce-us-ttp2.us.capcut.com',
    region: 'CA',
  },
  DEFAULT: {
    mwebOrigin: 'https://mweb-api-sg.capcut.com',
    commerceOrigin: 'https://commerce-api-sg.capcut.com',
    region: 'DE',
  },
});

class DreaminaRpcError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'DreaminaRpcError';
    this.code = code;
    this.ret = meta.ret ?? null;
    this.status = meta.status ?? null;
    this.retryable = Boolean(meta.retryable);
    this.authExpired = Boolean(meta.authExpired);
  }
}

/**
 * Resolves Dreamina API origins for a given region code (`US`, `CA`, `DE`, etc.).
 */
function normalizeDreaminaOsQuery(raw) {
  const s = String(raw || process.platform || 'windows').trim().toLowerCase();
  if (s.includes('mac') || s === 'darwin' || s === 'osx') return 'mac';
  if (s.includes('linux') || s.includes('x11')) return 'linux';
  return 'windows';
}

function resolveRegionalEndpoints(countryCode = 'US') {
  const cc = String(countryCode || 'US').trim().toUpperCase();
  if (cc === 'US' || cc === 'CA') {
    return { ...REGION_HOSTS[cc] };
  }
  return { ...REGION_HOSTS.DEFAULT, region: cc || 'DE' };
}

/**
 * Computes CapCut/Dreamina's exact `sign-ver: 1` MD5 signature verified from
 * `byted-image.*.js`: `md5("9e2c|" + pathname.slice(-7) + "|7|8.4.0|" + deviceTime + "|" + tdid + "|11ac")`.
 */
function computeDreaminaSignHeader(pathname, opts = {}) {
  const pf = String(opts.pf || DREAMINA_PLATFORM_CODE);
  const appvr = String(opts.appvr || DREAMINA_APP_VERSION);
  const tdid = String(opts.tdid || '');
  const deviceTime = Number.isInteger(opts.deviceTime) ? opts.deviceTime : Math.floor(Date.now() / 1000);
  const tail = String(pathname || '').length >= 7 ? String(pathname).slice(-7) : String(pathname || '');
  const raw = `9e2c|${tail}|${pf}|${appvr}|${deviceTime}|${tdid}|11ac`;
  const sign = crypto.createHash('md5').update(raw).digest('hex').toLowerCase();
  return { sign, deviceTime, pf, appvr, tdid };
}

function buildDreaminaHeaders(pathname, opts = {}) {
  const { sign, deviceTime, pf, appvr, tdid } = computeDreaminaSignHeader(pathname, opts);
  const loc = String(opts.region || 'US').toUpperCase();
  const headers = {
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'app-sdk-version': DREAMINA_SDK_VERSION,
    appid: DREAMINA_APP_ID,
    appvr,
    'device-time': String(deviceTime),
    'device-type': 'web',
    lan: 'en',
    ...(opts.omitLoc ? {} : { loc }),
    pf,
    sign,
    'sign-ver': DREAMINA_SIGN_VERSION,
    'store-country-code': loc.toLowerCase(),
    'store-country-code-src': 'uid',
    tdid,
  };
  if (opts.did) headers.did = String(opts.did);
  return headers;
}

function buildDaImageResource(uploaded) {
  if (!uploaded) return undefined;
  const uri = String(uploaded.imageUri || uploaded.image_uri || uploaded.uri || '');
  if (!uri) return undefined;
  return {
    type: 'image',
    id: crypto.randomUUID(),
    source_from: 'upload',
    platform_type: 1,
    name: '',
    image_uri: uri,
    uri,
    width: Number(uploaded.width) || 0,
    height: Number(uploaded.height) || 0,
    format: String(uploaded.format || ''),
  };
}

function buildDaVideoResource(uploaded) {
  if (!uploaded || !uploaded.vid) return undefined;
  const durMs = Number(uploaded.durationMs) || Math.round((Number(uploaded.duration) || 0) * 1000);
  return {
    type: 'video',
    id: crypto.randomUUID(),
    source_from: 'upload',
    name: '',
    vid: String(uploaded.vid),
    fps: Number(uploaded.fps) || 0,
    width: Number(uploaded.width) || 0,
    height: Number(uploaded.height) || 0,
    duration: durMs,
  };
}

function buildDaAudioResource(uploaded) {
  if (!uploaded || !uploaded.vid) return undefined;
  const durMs = Number(uploaded.durationMs) || Math.round((Number(uploaded.duration) || 0) * 1000);
  return {
    type: 'audio',
    id: crypto.randomUUID(),
    source_from: 'upload',
    name: '',
    vid: String(uploaded.vid),
    duration: durMs,
  };
}

/**
 * Parses an Omni Reference prompt containing `@image1` / `@video1` / `@audio1`
 * (or `@image_file_1`, `@start_video`, `@end_video`, etc.) into Dreamina's
 * alternating `meta_list` structure referencing `material_list` indices.
 */
function parseOmniPromptToMetaList(prompt, materialEntries = []) {
  const cleanPrompt = String(prompt || '').trim();
  const aliasMap = new Map();
  let imgSeq = 0;
  let vidSeq = 0;
  let audSeq = 0;

  for (const entry of materialEntries) {
    if (entry.type === 'image') {
      imgSeq += 1;
      for (const k of [`image${imgSeq}`, `image_${imgSeq}`, `image_file_${imgSeq}`, `img${imgSeq}`]) {
        aliasMap.set(k.toLowerCase(), entry);
      }
      if (imgSeq === 1) aliasMap.set('image_file', entry);
    } else if (entry.type === 'video') {
      vidSeq += 1;
      for (const k of [`video${vidSeq}`, `video_${vidSeq}`, `video_file_${vidSeq}`, `vid${vidSeq}`]) {
        aliasMap.set(k.toLowerCase(), entry);
      }
      if (vidSeq === 1) aliasMap.set('video_file', entry);
    } else if (entry.type === 'audio') {
      audSeq += 1;
      for (const k of [`audio${audSeq}`, `audio_${audSeq}`, `audio_file_${audSeq}`]) {
        aliasMap.set(k.toLowerCase(), entry);
      }
      if (audSeq === 1) aliasMap.set('audio_file', entry);
    }
    if (entry.role) {
      aliasMap.set(String(entry.role).toLowerCase(), entry);
    }
  }

  const keys = Array.from(aliasMap.keys())
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  const metaList = [];
  let matchedAnyRef = false;

  if (keys.length > 0 && cleanPrompt) {
    const re = new RegExp(`@(${keys.join('|')})\\b`, 'gi');
    let lastIdx = 0;
    let m;
    while ((m = re.exec(cleanPrompt)) !== null) {
      if (m.index > lastIdx) {
        metaList.push({ meta_type: 'text', text: cleanPrompt.slice(lastIdx, m.index) });
      }
      const entry = aliasMap.get(m[1].toLowerCase());
      if (entry) {
        matchedAnyRef = true;
        metaList.push({
          meta_type: entry.type,
          text: '',
          material_ref: { material_idx: entry.idx },
        });
      }
      lastIdx = re.lastIndex;
    }
    if (lastIdx < cleanPrompt.length) {
      metaList.push({ meta_type: 'text', text: cleanPrompt.slice(lastIdx) });
    }
  }

  if (!matchedAnyRef) {
    // Auto-anchor explicit start_video / end_video roles when user wrote a plain prompt without @tags
    const startEntry = materialEntries.find((e) => e.role === 'start_video');
    const endEntry = materialEntries.find((e) => e.role === 'end_video');
    if (startEntry && endEntry) {
      return [
        { meta_type: 'text', text: 'Smoothly transition from ' },
        { meta_type: 'video', text: '', material_ref: { material_idx: startEntry.idx } },
        { meta_type: 'text', text: ' as the start video to ' },
        { meta_type: 'video', text: '', material_ref: { material_idx: endEntry.idx } },
        { meta_type: 'text', text: cleanPrompt ? ` as the end video. ${cleanPrompt}` : ' as the end video.' },
      ];
    }
    if (endEntry) {
      return [
        { meta_type: 'text', text: cleanPrompt ? `${cleanPrompt} Ending seamlessly into ` : 'Lead seamlessly into ' },
        { meta_type: 'video', text: '', material_ref: { material_idx: endEntry.idx } },
        { meta_type: 'text', text: ' as the end video.' },
      ];
    }
    if (metaList.length === 0 && cleanPrompt) {
      metaList.push({ meta_type: 'text', text: cleanPrompt });
    }
  }

  return metaList;
}

/**
 * Builds the verified `POST /mweb/v1/aigc_draft/generate` JSON body across:
 *   - Text-to-Video
 *   - First Frame / End Frame / Start + End Frame Interpolation (`first_last_frames`)
 *   - Omni Reference (`unified_edit_input`: reference images, reference videos,
 *     reference audios, start/extend video, end video, start+end video, video edit)
 */
function buildGeneratePayload(params = {}) {
  const prompt = String(params.prompt || '').trim();
  const uploadedFirstFrame = params.uploadedFirstFrame || null;
  const uploadedLastFrame = params.uploadedLastFrame || null;
  const uploadedReferenceImages = Array.isArray(params.uploadedReferenceImages) ? params.uploadedReferenceImages : [];
  const uploadedReferenceVideos = Array.isArray(params.uploadedReferenceVideos) ? params.uploadedReferenceVideos : [];
  const uploadedReferenceAudios = Array.isArray(params.uploadedReferenceAudios) ? params.uploadedReferenceAudios : [];
  const uploadedStartVideo = params.uploadedStartVideo || null;
  const uploadedEndVideo = params.uploadedEndVideo || null;
  const uploadedEditVideo = params.uploadedEditVideo || null;

  // Fail closed if raw (un-uploaded) media URLs were passed directly to pure payload builder
  const hasRawUnuploadedMedia =
    (!uploadedFirstFrame && Boolean(params.firstFrame || params.startFrame || params.imageUrl)) ||
    (!uploadedLastFrame && Boolean(params.lastFrame || params.endFrame)) ||
    (uploadedReferenceImages.length === 0 && Array.isArray(params.referenceImages) && params.referenceImages.length > 0) ||
    (uploadedReferenceVideos.length === 0 && Array.isArray(params.referenceVideos) && params.referenceVideos.length > 0) ||
    (uploadedReferenceAudios.length === 0 && Array.isArray(params.referenceAudios) && params.referenceAudios.length > 0) ||
    (!uploadedStartVideo && Boolean(params.startVideo || params.extendVideo)) ||
    (!uploadedEndVideo && Boolean(params.endVideo)) ||
    (!uploadedEditVideo && Boolean(params.editVideo));

  if (hasRawUnuploadedMedia) {
    throw new DreaminaRpcError(
      'MEDIA_UPLOAD_REQUIRED',
      'Raw media inputs must be uploaded first via rpc.submitVideoGeneration() or rpc.uploadImage()/uploadVideo()/uploadAudio().'
    );
  }

  const hasOmniMaterials =
    uploadedReferenceImages.length > 0 ||
    uploadedReferenceVideos.length > 0 ||
    uploadedReferenceAudios.length > 0 ||
    Boolean(uploadedStartVideo) ||
    Boolean(uploadedEndVideo) ||
    Boolean(uploadedEditVideo) ||
    params.functionMode === 'omni_reference';

  const hasFrameImages = Boolean(uploadedFirstFrame || uploadedLastFrame);

  if (!prompt && !hasFrameImages && !hasOmniMaterials) {
    throw new DreaminaRpcError('INVALID_PROMPT', 'prompt must be a non-empty string');
  }

  // Assemble Omni material_list when any reference/video/audio material is present
  const materialList = [];
  const materialEntries = [];
  const materialTypes = [];
  let totalInputVideoDurationSec = 0;
  let extendFromIdx = null;
  let editFromIdx = null;

  if (hasOmniMaterials) {
    for (const img of uploadedReferenceImages) {
      const info = buildDaImageResource(img);
      if (!info) continue;
      const idx = materialList.length;
      materialList.push({ type: '', id: crypto.randomUUID(), material_type: 'image', image_info: info });
      materialEntries.push({ idx, type: 'image', role: img.role || null });
      materialTypes.push(1);
    }

    const pushVideo = (vidObj, role = null) => {
      const info = buildDaVideoResource(vidObj);
      if (!info) return null;
      const idx = materialList.length;
      materialList.push({ type: '', id: crypto.randomUUID(), material_type: 'video', video_info: info });
      materialEntries.push({ idx, type: 'video', role: role || vidObj.role || null });
      materialTypes.push(2);
      totalInputVideoDurationSec += Number(vidObj.duration) || (Number(info.duration) / 1000) || 0;
      return idx;
    };

    if (uploadedStartVideo) {
      const idx = pushVideo(uploadedStartVideo, 'start_video');
      if (idx !== null && !uploadedEndVideo) {
        extendFromIdx = idx;
      }
    }
    if (uploadedEndVideo) {
      pushVideo(uploadedEndVideo, 'end_video');
    }
    if (uploadedEditVideo) {
      editFromIdx = pushVideo(uploadedEditVideo, 'edit_video');
    }
    for (const vid of uploadedReferenceVideos) {
      pushVideo(vid, vid.role || null);
    }

    for (const aud of uploadedReferenceAudios) {
      const info = buildDaAudioResource(aud);
      if (!info) continue;
      const idx = materialList.length;
      materialList.push({ type: '', id: crypto.randomUUID(), material_type: 'audio', audio_info: info });
      materialEntries.push({ idx, type: 'audio', role: aud.role || null });
      materialTypes.push(3);
    }
  }

  const hasInputVideo = materialTypes.includes(2);
  const hasReferenceImage = hasFrameImages || materialTypes.includes(1);
  const functionMode = hasOmniMaterials
    ? 'omni_reference'
    : hasFrameImages
    ? 'first_last_frames'
    : 'omni_reference';

  const cost = estimateGenerationCost({
    model: params.model || 'seedance-2.5',
    resolution: params.resolution || '480p',
    duration: params.duration || 5,
    hasInputVideo,
    inputVideoDurationSec: totalInputVideoDurationSec,
    livePricingIndex: params.livePricingIndex || null,
  });
  const durationSec = cost.durationSec;
  const resolution = cost.resolution;
  const aspectRatio = String(params.aspectRatio || '16:9').trim();
  const modelReqKey = cost.modelReqKey;
  const benefitType = cost.benefitType;

  const submitId = params.submitId || crypto.randomUUID();
  const submitGroupId = crypto.randomUUID();
  const draftId = crypto.randomUUID();
  const mainComponentId = crypto.randomUUID();
  const seed = Number.isInteger(params.seed) ? params.seed : crypto.randomInt(100_000_000, 2_147_000_000);
  const nowMsStr = String(Date.now());

  const sceneOptions = [
    {
      type: 'video',
      scene: 'BasicVideoGenerateButton',
      resolution,
      modelReqKey,
      videoDuration: durationSec,
      batchNumber: 1,
      inputVideoDuration: hasInputVideo ? Math.round(totalInputVideoDurationSec) : 0,
      chargeInputVideoDuration: true,
      isLongVideo: durationSec >= 16,
      hasInputVideo,
      hasReferenceImage,
      useSeedanceFast5sFreeTrial: false,
      reportParams: {
        enterSource: 'generate',
        vipSource: 'generate',
        extraVipFunctionKey: `${modelReqKey}-${resolution}`,
        useVipFunctionDetailsReporterHoc: true,
        cashierBusinessExtra: {},
      },
      materialTypes,
      enableUnlimited: Boolean(params.enableUnlimited),
    },
  ];

  const metricsExtraObj = {
    isDefaultSeed: Number.isInteger(params.seed) ? 0 : 1,
    originSubmitId: submitId,
    isRegenerate: false,
    enterFrom: 'click',
    position: 'page_bottom_box',
    hasTrimmedMaterial: 0,
    hasCroppedMaterial: 0,
    promptType: 'original_prompt',
    functionMode,
    generatorFeature: functionMode === 'first_last_frames' ? 'firstLastFrames' : 'omniReference',
    sceneOptions: JSON.stringify(sceneOptions),
    batchNumber: 1,
    submitGroupId,
    hasRejectedAudit: 0,
  };
  const metricsExtra = JSON.stringify(metricsExtraObj);

  const videoGenInput = {
    type: '',
    id: crypto.randomUUID(),
    min_version: hasOmniMaterials ? '3.3.9' : '3.0.5',
    prompt: hasOmniMaterials ? '' : prompt,
    video_mode: 2,
    fps: 24,
    duration_ms: durationSec * 1000,
    resolution,
    idip_meta_list: [],
  };

  if (uploadedFirstFrame) {
    videoGenInput.first_frame_image = buildDaImageResource(uploadedFirstFrame);
  }
  if (uploadedLastFrame) {
    videoGenInput.end_frame_image = buildDaImageResource(uploadedLastFrame);
  }

  if (hasOmniMaterials) {
    const unifiedEditInput = {
      type: '',
      id: crypto.randomUUID(),
      material_list: materialList,
      meta_list: parseOmniPromptToMetaList(prompt, materialEntries),
    };
    if (extendFromIdx !== null) {
      unifiedEditInput.extend_input = {
        enable: true,
        extend_from_material_idx: extendFromIdx,
      };
    }
    if (editFromIdx !== null) {
      unifiedEditInput.edit_input = {
        enable: true,
        edit_from_material_idx: editFromIdx,
        ...(Number.isFinite(Number(params.editStartMs)) ? { start_timestamp_ms: Math.max(0, Math.round(Number(params.editStartMs))) } : {}),
        ...(Number.isFinite(Number(params.editEndMs)) ? { end_timestamp_ms: Math.max(0, Math.round(Number(params.editEndMs))) } : {}),
      };
    }
    videoGenInput.unified_edit_input = unifiedEditInput;
  }

  const minFeatures = hasOmniMaterials
    ? ['AIGC_Video_UnifiedEdit', 'AIGC_Video_Seedance25ResultAction']
    : ['AIGC_Video_Seedance25ResultAction'];

  const draftContentObj = {
    type: 'draft',
    id: draftId,
    min_version: hasOmniMaterials ? '3.3.9' : '3.0.5',
    min_features: minFeatures,
    is_from_tsn: true,
    version: DREAMINA_DA_VERSION,
    main_component_id: mainComponentId,
    component_list: [
      {
        type: 'video_base_component',
        id: mainComponentId,
        min_version: '1.0.0',
        aigc_mode: 'workbench',
        metadata: {
          type: '',
          id: crypto.randomUUID(),
          created_platform: 3,
          created_platform_version: '',
          created_time_in_ms: nowMsStr,
          created_did: params.did ? String(params.did) : '',
        },
        generate_type: 'gen_video',
        abilities: {
          type: '',
          id: crypto.randomUUID(),
          gen_video: {
            type: '',
            id: crypto.randomUUID(),
            text_to_video_params: {
              type: '',
              id: crypto.randomUUID(),
              video_gen_inputs: [videoGenInput],
              video_aspect_ratio: aspectRatio,
              seed,
              model_req_key: modelReqKey,
              priority: 0,
            },
            video_task_extra: metricsExtra,
          },
        },
        process_type: 1,
      },
    ],
  };

  const commerceInfo = {
    amount: durationSec,
    benefit_type: benefitType,
    resource_id: 'generate_video',
    resource_id_type: 'str',
    resource_sub_type: 'aigc',
  };

  const extend = {
    root_model: modelReqKey,
    m_video_commerce_info: commerceInfo,
    m_video_commerce_info_list: [commerceInfo],
  };
  if (params.workspaceId) {
    extend.workspace_id = Number(params.workspaceId);
  }

  return {
    submitId,
    durationSec,
    resolution,
    aspectRatio,
    model: cost.model,
    modelReqKey,
    benefitType,
    functionMode,
    hasInputVideo,
    hasReferenceImage,
    materialCount: materialList.length,
    enableUnlimited: Boolean(params.enableUnlimited),
    unlimitedEligible: Boolean(cost.unlimitedEligible),
    estimatedCredits: params.enableUnlimited ? 0 : cost.creditsRequired,
    creditsPerSecond: cost.creditsPerSecond,
    body: {
      extend,
      submit_id: submitId,
      metrics_extra: metricsExtra,
      draft_content: JSON.stringify(draftContentObj),
      enable_unlimited: Boolean(params.enableUnlimited),
      is_regenerate: false,
      http_common_info: { aid: Number(DREAMINA_APP_ID) },
    },
  };
}

/**
 * Classifies CapCut/Dreamina HTTP and `ret` error responses into fail-closed DreaminaRpcError codes.
 */
function classifyDreaminaResponse(rpcRes, contextLabel = 'rpc') {
  if (!rpcRes || !rpcRes.ok) {
    const status = rpcRes ? rpcRes.status : 0;
    const authExpired = status === 401 || status === 403;
    const retryable = status === 429 || status >= 500 || status === 0;
    const detail = rpcRes && rpcRes.error ? `: ${rpcRes.error}` : '';
    throw new DreaminaRpcError(
      authExpired ? 'AUTH_EXPIRED' : (status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR'),
      `[DreaminaRpc:${contextLabel}] HTTP ${status}${detail}`,
      { status, authExpired, retryable }
    );
  }

  const json = rpcRes.json;
  if (!json || typeof json !== 'object') {
    throw new DreaminaRpcError('INVALID_JSON', `[DreaminaRpc:${contextLabel}] Non-JSON response`);
  }

  const ret = json.ret !== undefined ? String(json.ret) : '0';
  if (ret === '0') {
    return json;
  }

  const msg = String(json.errmsg || json.message || `ret=${ret}`);
  const lower = msg.toLowerCase();

  // Note: ret === '1000' on Dreamina mweb/v1 means "invalid parameter" (400 bad request),
  // NOT expired auth. Only classify as AUTH_EXPIRED on explicit auth codes/messages.
  if (
    ret === '401' ||
    ret === '1015' ||
    lower.includes('login') ||
    lower.includes('not logged') ||
    lower.includes('unauth') ||
    lower.includes('session expired')
  ) {
    throw new DreaminaRpcError('AUTH_EXPIRED', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      authExpired: true,
      retryable: false,
    });
  }
  if (ret === '1000' || lower.includes('invalid param')) {
    throw new DreaminaRpcError('INVALID_PARAMETER', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      authExpired: false,
      retryable: false,
    });
  }
  if (
    ret === '1311' ||
    lower.includes('unlimited generations have ended') ||
    lower.includes('unlimited benefit') ||
    lower.includes('unlimited unavailable')
  ) {
    throw new DreaminaRpcError('UNLIMITED_UNAVAILABLE', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      authExpired: false,
      retryable: false,
    });
  }
  if (ret === '1312' || lower.includes('unlimited concurrency')) {
    throw new DreaminaRpcError('UNLIMITED_CONCURRENCY_EXCEEDED', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      authExpired: false,
      retryable: true,
    });
  }
  if (ret === '-6' || lower.includes('shark not pass')) {
    throw new DreaminaRpcError('SHARK_REJECTED', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      authExpired: false,
      retryable: true,
    });
  }
  if (lower.includes('credit') || lower.includes('insufficient') || lower.includes('balance') || ret === '1006') {
    throw new DreaminaRpcError('INSUFFICIENT_CREDITS', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      retryable: false,
    });
  }
  // Check content/prompt rejection BEFORE account-ban or rate-limit checks so
  // bad-request messages like "Can't generate..." or "content blocked" never bench an account.
  if (
    lower.includes('sensitive') ||
    lower.includes('safety') ||
    lower.includes('policy') ||
    lower.includes('violat') ||
    lower.includes('inappropriate') ||
    lower.includes("can't generate") ||
    lower.includes('cannot generate') ||
    lower.includes('unable to generate') ||
    lower.includes('content blocked') ||
    lower.includes('not compliant')
  ) {
    throw new DreaminaRpcError('SAFETY_REJECTED', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      retryable: false,
    });
  }
  if (
    /\b(account|user)\b.{0,24}\b(ban\w*|suspend\w*|disabl\w*|froz\w*|block\w*|abnormal|restrict\w*|lock\w*|terminat\w*)/i.test(lower) ||
    /\b(banned|suspended|account frozen|account abnormal|account disabled|account locked|account terminated)\b/i.test(lower)
  ) {
    throw new DreaminaRpcError('ACCOUNT_BANNED', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      retryable: false,
    });
  }
  if (lower.includes('captcha') || lower.includes('verify') || lower.includes('risk') || lower.includes('security')) {
    throw new DreaminaRpcError('RISK_CHALLENGE', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      retryable: false,
    });
  }
  if (
    ret === '429' ||
    /\brate[\s_-]?limit/i.test(lower) ||
    lower.includes('too many') ||
    lower.includes('too frequent') ||
    lower.includes('throttl') ||
    lower.includes('system busy') ||
    lower.includes('server busy') ||
    lower.includes('try again later')
  ) {
    throw new DreaminaRpcError('RATE_LIMITED', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      retryable: true,
    });
  }

  throw new DreaminaRpcError('API_ERROR', `[DreaminaRpc:${contextLabel}] ${msg} (ret=${ret})`, {
    ret,
    retryable: false,
  });
}

function extractVideoResultFromHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const item = Array.isArray(entry.item_list) && entry.item_list.length > 0 ? entry.item_list[0] : null;
  const transcoded = item?.video?.transcoded_video?.origin;
  const videoUrl = transcoded?.video_url || item?.video?.origin_video?.video_url || null;
  if (!videoUrl) return null;
  return {
    videoUrl,
    videoId: item?.video?.video_id || null,
    durationMs: item?.video?.duration_ms || null,
    sizeBytes: transcoded?.size || null,
    md5: transcoded?.md5 || null,
    coverUrl: item?.video?.cover_url || item?.common_attr?.cover_url || null,
  };
}

class DreaminaDirectRpc {
  /**
   * @param {object} options
   * @param {import('./dreamina-bridge-host').DreaminaBridgeSession} options.session
   * @param {number|null} [options.tabId]
   * @param {string} [options.region='US']
   * @param {string|null} [options.did]
   */
  constructor(options = {}) {
    if (!options.session) {
      throw new Error('[DreaminaDirectRpc] session (DreaminaBridgeSession) is required');
    }
    this.session = options.session;
    this.tabId = options.tabId ?? null;
    const ep = resolveRegionalEndpoints(options.region || options.session.proxyCountry || 'US');
    this.mwebOrigin = options.mwebOrigin || ep.mwebOrigin;
    this.commerceOrigin = options.commerceOrigin || ep.commerceOrigin;
    this.region = ep.region;
    this._pinnedOrigins = Boolean(options.mwebOrigin || options.commerceOrigin);
    this._pinnedRegion = Boolean(options.region);
    this.did = options.did || null;
    this.workspaceId = options.workspaceId || null;
    this.proxyUrl = options.proxyUrl || null;
    this.uploadHttpRequest = typeof options.uploadHttpRequest === 'function' ? options.uploadHttpRequest : null;
    this.platformOs = normalizeDreaminaOsQuery(
      options.os || options.session?._spec?.platform || options.session?.platform || process.platform
    );
    this._metaSynced = false;
  }

  async syncWebMeta(tabId) {
    if (this._metaSynced) return;
    let meta = null;
    try {
      if (typeof this.session.getWebMeta === 'function') {
        meta = await this.session.getWebMeta(tabId);
      } else if (typeof this.session.execInPage === 'function') {
        meta = await this.session.execInPage(tabId, 'get_web_meta');
      } else if (typeof this.session.call === 'function') {
        meta = await this.session.call('exec_main', { tabId, action: 'get_web_meta' });
      }
    } catch {
      return;
    }
    this._metaSynced = true;
    if (!meta || typeof meta !== 'object') return;
    if (!this.did && meta.did) {
      this.did = String(meta.did);
    }
    if (meta.platform) {
      this.platformOs = normalizeDreaminaOsQuery(meta.platform);
    }
    if (!this._pinnedRegion) {
      const reg = meta.detectedRegion || meta.locationCountryCode || meta.storeCountryCode;
      if (reg) {
        this.region = String(reg).trim().toUpperCase();
        if (!this._pinnedOrigins) {
          const updatedEp = resolveRegionalEndpoints(this.region);
          this.mwebOrigin = updatedEp.mwebOrigin;
          this.commerceOrigin = updatedEp.commerceOrigin;
        }
      }
    }
    if (!this._pinnedOrigins) {
      if (meta.mwebOrigin) this.mwebOrigin = String(meta.mwebOrigin);
      if (meta.commerceOrigin) this.commerceOrigin = String(meta.commerceOrigin);
      if (!meta.mwebOrigin && typeof this.session.fetchInPage === 'function') {
        try {
          const infoRes = await this.session.fetchInPage(tabId, {
            url: 'https://dreamina.capcut.com/passport/web/account/info/',
            method: 'GET',
          });
          const idc = String(infoRes?.json?.data?.biz_target_idc || '').toLowerCase();
          if (idc.includes('sg') || idc === 'alisg') {
            this.mwebOrigin = REGION_HOSTS.DEFAULT.mwebOrigin;
            this.commerceOrigin = REGION_HOSTS.DEFAULT.commerceOrigin;
            if (!this._pinnedRegion && this.region === 'US') {
              this.region = 'SG';
            }
          }
        } catch {
          // Optional account IDC check; ignore if unsupported by mock or offline
        }
      }
    }
  }

  async ensureTabReady() {
    if (!Number.isInteger(this.tabId)) {
      const nav = await this.session.navigateOrOpen(
        'https://dreamina.capcut.com/ai-tool/generate',
        'https://dreamina.capcut.com/*'
      );
      this.tabId = nav.tabId;
    }
    await this.syncWebMeta(this.tabId);
    return this.tabId;
  }

  async _postJson(serviceKind, pathname, queryObj, bodyObj, label, opts = {}) {
    const tabId = await this.ensureTabReady();
    const origin = serviceKind === 'commerce' ? this.commerceOrigin : this.mwebOrigin;
    const qs = opts.skipDefaultQuery
      ? new URLSearchParams(queryObj || {})
      : new URLSearchParams({
          aid: DREAMINA_APP_ID,
          device_platform: 'web',
          region: this.region,
          da_version: DREAMINA_DA_VERSION,
          web_version: DREAMINA_WEB_VERSION,
          aigc_features: 'app_lip_sync',
          ...queryObj,
        });
    if (!opts.skipDefaultQuery && this.did && !qs.has('webId')) {
      qs.set('webId', String(this.did));
    }
    const qsStr = qs.toString();
    const url = qsStr ? `${origin}${pathname}?${qsStr}` : `${origin}${pathname}`;
    const headers = buildDreaminaHeaders(pathname, {
      region: this.region,
      did: this.did,
      omitLoc: Boolean(opts.omitLoc),
    });

    const rpcRes = await this.session.fetchInPage(tabId, {
      url,
      method: 'POST',
      headers,
      body: bodyObj,
    });
    return classifyDreaminaResponse(rpcRes, label);
  }

  async getCredits() {
    const json = await this._postJson(
      'commerce',
      '/commerce/v1/benefits/user_credit',
      {},
      {},
      'user_credit',
      { skipDefaultQuery: true, omitLoc: true }
    );
    const credit = json.data?.credit || {};
    const vipCredit = Number(credit.vip_credit || 0);
    const giftCredit = Number(credit.gift_credit || 0);
    const purchaseCredit = Number(credit.purchase_credit || 0);
    const vipList = json.data?.credits_detail?.vip_credits || [];
    const vipLevel = vipList[0]?.vip_level || null;
    return {
      vipCredit,
      giftCredit,
      purchaseCredit,
      totalCredits: vipCredit + giftCredit + purchaseCredit,
      vipLevel,
      raw: json.data,
    };
  }

  async getBenefitMetadata() {
    const json = await this._postJson(
      'commerce',
      '/commerce/v3/resource/benefit_metadata',
      {},
      {
        query_list: [
          { resource_type: 'aigc', resource_id: 'get_all', benefit_type_list: [] },
          { resource_type: 'normal_func', resource_id: 'get_all', benefit_type_list: [] },
        ],
      },
      'benefit_metadata'
    );
    const index = indexLiveBenefitPricing(json.data);
    this._livePricingIndex = index;
    return index;
  }

  async getRawBenefitMetadata() {
    const json = await this._postJson(
      'commerce',
      '/commerce/v3/resource/benefit_metadata',
      {},
      {
        query_list: [
          { resource_type: 'aigc', resource_id: 'get_all', benefit_type_list: [] },
          { resource_type: 'normal_func', resource_id: 'get_all', benefit_type_list: [] },
        ],
      },
      'benefit_metadata'
    );
    return json.data || {};
  }

  async getUnlimitedBenefitCards({ history = false, limit = 50 } = {}) {
    const json = await this._postJson(
      'commerce',
      '/commerce/v3/benefits/query_unlimited_benefit_cards',
      {},
      { history: Boolean(history), limit: Math.max(1, Math.min(50, Number(limit) || 50)) },
      'query_unlimited_benefit_cards',
      { skipDefaultQuery: true, omitLoc: true }
    );
    const cards = Array.isArray(json.data?.cards) ? json.data.cards : [];
    return {
      cards,
      nextCursor: json.data?.next_cursor || null,
      raw: json.data || {},
    };
  }

  async createWorkspace(name = 'Untitled chat') {
    const json = await this._postJson(
      'mweb',
      '/mweb/v1/workspace/create',
      {},
      { name, scene: 'generate' },
      'workspace/create'
    );
    const id = json.data?.workspace_id || null;
    if (id) this.workspaceId = id;
    return id;
  }

  /**
   * Fetches a short-lived ByteDance STS upload token via the signed browser tab.
   * `scene = 2` -> ImageX (images), `scene = 1` -> VOD (videos & audios).
   */
  async getUploadToken(scene = 2) {
    const json = await this._postJson(
      'mweb',
      '/mweb/v1/get_upload_token',
      {},
      { scene: Number(scene) || 2 },
      'get_upload_token'
    );
    return json.data || {};
  }

  async uploadImage(input, opts = {}) {
    return uploadImageToDreamina({
      rpc: this,
      input,
      proxyUrl: opts.proxyUrl !== undefined ? opts.proxyUrl : this.proxyUrl,
      allowLocalFiles: opts.allowLocalFiles !== false,
      allowPrivateUrls: Boolean(opts.allowPrivateUrls),
      fetchImpl: opts.fetchImpl || null,
      httpRequest: opts.httpRequest || this.uploadHttpRequest,
    });
  }

  async uploadVideo(input, opts = {}) {
    return uploadVodMediaToDreamina({
      rpc: this,
      input,
      fileType: 'video',
      maxDurationSec: opts.maxDurationSec !== undefined ? opts.maxDurationSec : 15,
      proxyUrl: opts.proxyUrl !== undefined ? opts.proxyUrl : this.proxyUrl,
      allowLocalFiles: opts.allowLocalFiles !== false,
      allowPrivateUrls: Boolean(opts.allowPrivateUrls),
      fetchImpl: opts.fetchImpl || null,
      httpRequest: opts.httpRequest || this.uploadHttpRequest,
    });
  }

  async uploadAudio(input, opts = {}) {
    return uploadVodMediaToDreamina({
      rpc: this,
      input,
      fileType: 'audio',
      maxDurationSec: 0,
      proxyUrl: opts.proxyUrl !== undefined ? opts.proxyUrl : this.proxyUrl,
      allowLocalFiles: opts.allowLocalFiles !== false,
      allowPrivateUrls: Boolean(opts.allowPrivateUrls),
      fetchImpl: opts.fetchImpl || null,
      httpRequest: opts.httpRequest || this.uploadHttpRequest,
    });
  }

  async submitVideoGeneration(params = {}) {
    if (!this.workspaceId && !params.workspaceId) {
      await this.createWorkspace().catch(() => null);
    }

    const uploadOpts = {
      proxyUrl: params.proxyUrl !== undefined ? params.proxyUrl : this.proxyUrl,
      allowLocalFiles: params.allowLocalFiles !== false,
      allowPrivateUrls: Boolean(params.allowPrivateUrls),
      fetchImpl: params.fetchImpl || null,
      httpRequest: params.uploadHttpRequest || this.uploadHttpRequest,
    };
    const uploadGapMs = params.uploadGapMs !== undefined ? Math.max(0, Number(params.uploadGapMs) || 0) : 600;
    let uploadedCount = 0;
    const paceUpload = async () => {
      if (uploadedCount > 0 && uploadGapMs > 0) {
        const jitter = crypto.randomInt(0, Math.max(1, Math.round(uploadGapMs * 0.5)));
        await new Promise((r) => setTimeout(r, uploadGapMs + jitter));
      }
      uploadedCount += 1;
    };

    const rawFirstFrame = params.firstFrame || params.startFrame || params.imageUrl || null;
    const rawLastFrame = params.lastFrame || params.endFrame || null;
    const rawRefImages = Array.isArray(params.referenceImages) ? params.referenceImages.filter(Boolean) : [];
    const rawRefVideos = Array.isArray(params.referenceVideos) ? params.referenceVideos.filter(Boolean) : [];
    const rawRefAudios = Array.isArray(params.referenceAudios) ? params.referenceAudios.filter(Boolean) : [];
    const rawStartVideo = params.startVideo || params.extendVideo || null;
    const rawEndVideo = params.endVideo || null;
    const rawEditVideo = params.editVideo || null;

    if (rawRefImages.length > 9) {
      throw new DreaminaRpcError('TOO_MANY_MATERIALS', 'Dreamina supports up to 9 referenceImages per generation.');
    }
    const totalVideoInputs = rawRefVideos.length + (rawStartVideo ? 1 : 0) + (rawEndVideo ? 1 : 0) + (rawEditVideo ? 1 : 0);
    if (totalVideoInputs > 3) {
      throw new DreaminaRpcError('TOO_MANY_MATERIALS', 'Dreamina supports up to 3 input videos per generation.');
    }
    if (rawRefAudios.length > 3) {
      throw new DreaminaRpcError('TOO_MANY_MATERIALS', 'Dreamina supports up to 3 referenceAudios per generation.');
    }

    let uploadedFirstFrame = params.uploadedFirstFrame || null;
    if (!uploadedFirstFrame && rawFirstFrame) {
      await paceUpload();
      uploadedFirstFrame = await this.uploadImage(rawFirstFrame, uploadOpts);
    }

    let uploadedLastFrame = params.uploadedLastFrame || null;
    if (!uploadedLastFrame && rawLastFrame) {
      await paceUpload();
      uploadedLastFrame = await this.uploadImage(rawLastFrame, uploadOpts);
    }

    const uploadedReferenceImages = Array.isArray(params.uploadedReferenceImages)
      ? params.uploadedReferenceImages.slice()
      : [];
    if (uploadedReferenceImages.length === 0 && rawRefImages.length > 0) {
      for (const item of rawRefImages) {
        await paceUpload();
        uploadedReferenceImages.push(await this.uploadImage(item, uploadOpts));
      }
    }

    let totalInputVideoSec = 0;
    const uploadCheckedVideo = async (rawItem) => {
      await paceUpload();
      const res = await this.uploadVideo(rawItem, uploadOpts);
      totalInputVideoSec += Number(res.duration) || 0;
      if (totalInputVideoSec > 15.05) {
        throw new DreaminaRpcError(
          'VIDEO_DURATION_EXCEEDED',
          `Total input video duration (${totalInputVideoSec.toFixed(2)}s) exceeds Dreamina's 15s limit.`
        );
      }
      return res;
    };

    let uploadedStartVideo = params.uploadedStartVideo || null;
    if (!uploadedStartVideo && rawStartVideo) {
      uploadedStartVideo = await uploadCheckedVideo(rawStartVideo);
    }
    let uploadedEndVideo = params.uploadedEndVideo || null;
    if (!uploadedEndVideo && rawEndVideo) {
      uploadedEndVideo = await uploadCheckedVideo(rawEndVideo);
    }
    let uploadedEditVideo = params.uploadedEditVideo || null;
    if (!uploadedEditVideo && rawEditVideo) {
      uploadedEditVideo = await uploadCheckedVideo(rawEditVideo);
    }

    const uploadedReferenceVideos = Array.isArray(params.uploadedReferenceVideos)
      ? params.uploadedReferenceVideos.slice()
      : [];
    if (uploadedReferenceVideos.length === 0 && rawRefVideos.length > 0) {
      for (const item of rawRefVideos) {
        uploadedReferenceVideos.push(await uploadCheckedVideo(item));
      }
    }

    const uploadedReferenceAudios = Array.isArray(params.uploadedReferenceAudios)
      ? params.uploadedReferenceAudios.slice()
      : [];
    if (uploadedReferenceAudios.length === 0 && rawRefAudios.length > 0) {
      for (const item of rawRefAudios) {
        await paceUpload();
        uploadedReferenceAudios.push(await this.uploadAudio(item, uploadOpts));
      }
    }

    const built = buildGeneratePayload({
      ...params,
      uploadedFirstFrame,
      uploadedLastFrame,
      uploadedReferenceImages,
      uploadedReferenceVideos,
      uploadedReferenceAudios,
      uploadedStartVideo,
      uploadedEndVideo,
      uploadedEditVideo,
      workspaceId: params.workspaceId || this.workspaceId,
      did: this.did,
      livePricingIndex: params.livePricingIndex || this._livePricingIndex || null,
    });

    const generateType = built.hasInputVideo ? 'v2v' : built.hasReferenceImage ? 'i2v' : 't2v';
    const babiParam = JSON.stringify({
      feature_entrance: 'makesame',
      feature_entrance_detail: `makesame-${generateType === 't2v' ? 'text_to_video' : 'image_to_video'}`,
      feature_key: generateType === 't2v' ? 'text_to_video' : 'image_to_video',
      scenario: 'image_video_generation',
      edit_type: 'gstream',
      tool_id: 'gstream_manual',
      sub_tool_id: 'tool_video',
      tab_name: 'tool',
      enter_from: 'tool',
      template_id: '',
      scene_lv1: 'tool',
      scene_lv2: 'tool_video',
      extra_param: { model_id: built.modelReqKey, generate_type: generateType },
    });

    const json = await this._postJson(
      'mweb',
      '/mweb/v1/aigc_draft/generate',
      {
        os: this.platformOs || 'windows',
        web_component_open_flag: '1',
        generate_id: `gen-${crypto.randomUUID()}`,
        babi_param: babiParam,
        commerce_with_input_video: '1',
      },
      built.body,
      'aigc_draft/generate'
    );

    const aigcData = json.data?.aigc_data || {};
    const task = aigcData.task || {};
    return {
      submitId: built.submitId,
      historyRecordId: aigcData.history_record_id || task.history_id || null,
      taskId: task.task_id || null,
      status: task.status ?? 20,
      durationSec: built.durationSec,
      resolution: built.resolution,
      aspectRatio: built.aspectRatio,
      model: built.model,
      modelReqKey: built.modelReqKey,
      benefitType: built.benefitType,
      functionMode: built.functionMode,
      hasInputVideo: built.hasInputVideo,
      hasReferenceImage: built.hasReferenceImage,
      materialCount: built.materialCount,
      enableUnlimited: built.enableUnlimited,
      unlimitedEligible: built.unlimitedEligible,
      upstreamEnableUnlimited: typeof aigcData.enable_unlimited === 'boolean' ? aigcData.enable_unlimited : null,
      estimatedCredits: built.estimatedCredits,
    };
  }

  async pollTask({
    submitId,
    historyRecordId = null,
    timeoutMs = 1800000,
    pollIntervalMs = 12000,
    initialDelayMs = 18000,
    jitterRatio = 0.3,
  }) {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const baseInterval = Math.max(5, Number(pollIntervalMs) || 12000);
    const safeInitialDelay = Math.max(0, Number(initialDelayMs) || 0);
    const jittered = (ms) => {
      if (ms <= 50 || jitterRatio <= 0) return ms;
      const spread = ms * jitterRatio;
      const offset = (crypto.randomInt(0, 1000) / 1000) * 2 * spread - spread;
      return Math.max(50, Math.round(ms + offset));
    };

    // Wait passively before the first poll (videos never finish in <18s; 0ms immediate polling is a bot tell)
    if (safeInitialDelay > 0 && Date.now() < deadline) {
      const firstWait = Math.min(jittered(safeInitialDelay), Math.max(0, deadline - Date.now()));
      if (firstWait > 0) {
        await new Promise((r) => setTimeout(r, firstWait));
      }
    }

    let attempt = 0;
    while (Date.now() < deadline) {
      attempt += 1;
      const json = await this._postJson(
        'mweb',
        '/mweb/v1/get_history_by_ids',
        {},
        { submit_ids: [submitId] },
        'get_history_by_ids'
      );
      const entry = json.data?.[submitId] || (historyRecordId ? json.data?.[historyRecordId] : null);
      const videoResult = extractVideoResultFromHistoryEntry(entry);
      if (videoResult) {
        return videoResult;
      }

      const taskStatus = entry?.task?.status;
      if (taskStatus === 30 || taskStatus === 40 || taskStatus === -1) {
        throw new DreaminaRpcError('GENERATION_FAILED', `[DreaminaRpc] Task failed with status=${taskStatus}`, {
          retryable: false,
        });
      }

      // Gentle step-up backoff so 15-30m renders stay ultra low-frequency
      const elapsed = Date.now() - startedAt;
      const stepFactor = elapsed > 300000 ? 2.5 : elapsed > 120000 ? 1.8 : elapsed > 60000 ? 1.3 : 1.0;
      const nextWait = Math.min(jittered(Math.min(35000, baseInterval * stepFactor)), Math.max(0, deadline - Date.now()));
      if (nextWait <= 0) break;
      await new Promise((r) => setTimeout(r, nextWait));
    }

    throw new DreaminaRpcError('POLL_TIMEOUT', `[DreaminaRpc] Video generation timed out after ${timeoutMs}ms (submitId=${submitId})`, {
      retryable: true,
    });
  }

  async downloadVideo(videoUrl, destPath, proxyUrl = null) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    let buf;
    if (proxyUrl) {
      buf = await fetchBufferViaRelay(videoUrl, proxyUrl);
    } else {
      const res = await fetch(videoUrl);
      if (!res.ok) {
        throw new DreaminaRpcError('DOWNLOAD_FAILED', `[DreaminaRpc] MP4 download returned HTTP ${res.status}`, {
          status: res.status,
          retryable: true,
        });
      }
      buf = Buffer.from(await res.arrayBuffer());
    }
    if (buf.length < 16 || !buf.subarray(4, 8).toString('latin1').includes('ftyp')) {
      throw new DreaminaRpcError('INVALID_MP4', '[DreaminaRpc] Downloaded file is not a valid MP4 (missing ftyp box)');
    }
    fs.writeFileSync(destPath, buf);
    return { destPath, bytes: buf.length };
  }
}

async function fetchOnceViaRelay(targetUrl, relayPort, timeoutMs = 60000) {
  const u = new URL(targetUrl);
  const port = Number(u.port) || 443;
  const sock = net.connect(relayPort, '127.0.0.1');
  sock.setTimeout(timeoutMs);
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
    sock.once('timeout', () => reject(new DreaminaRpcError('DOWNLOAD_TIMEOUT', 'Proxy relay connect timeout', { retryable: true })));
  });

  sock.write(`CONNECT ${u.hostname}:${port} HTTP/1.1\r\nHost: ${u.hostname}:${port}\r\n\r\n`);
  const connectResp = await new Promise((resolve, reject) => {
    sock.once('data', resolve);
    sock.once('error', reject);
    sock.once('timeout', () => reject(new DreaminaRpcError('DOWNLOAD_TIMEOUT', 'Proxy relay CONNECT timeout', { retryable: true })));
  });
  if (!/^HTTP\/1\.[01] 200\b/i.test(connectResp.toString('latin1'))) {
    sock.destroy();
    throw new DreaminaRpcError('DOWNLOAD_FAILED', 'Proxy CONNECT tunnel rejected', { retryable: true });
  }

  const tsock = await new Promise((resolve, reject) => {
    const t = tls.connect({ socket: sock, servername: u.hostname }, () => resolve(t));
    t.once('error', reject);
  });
  tsock.setTimeout(timeoutMs);
  tsock.write(
    `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.hostname}\r\nUser-Agent: Mozilla/5.0\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`
  );
  const chunks = [];
  for await (const c of tsock) chunks.push(c);
  return parseHttpResponse(Buffer.concat(chunks));
}

async function fetchBufferViaRelay(targetUrl, proxyUrl, maxRedirects = 3) {
  const relay = await startLocalProxyRelay(proxyUrl, { timeoutMs: 20000 });
  try {
    let currentUrl = targetUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const resp = await fetchOnceViaRelay(currentUrl, relay.port);
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        currentUrl = new URL(resp.headers.location, currentUrl).toString();
        continue;
      }
      if (resp.statusCode < 200 || resp.statusCode >= 300) {
        throw new DreaminaRpcError(
          'DOWNLOAD_FAILED',
          `[DreaminaRpc] MP4 download via relay returned HTTP ${resp.statusCode}`,
          { status: resp.statusCode, retryable: resp.statusCode >= 500 || resp.statusCode === 429 }
        );
      }
      return resp.body;
    }
    throw new DreaminaRpcError('DOWNLOAD_FAILED', '[DreaminaRpc] Too many redirects downloading MP4', {
      retryable: false,
    });
  } finally {
    await relay.close();
  }
}

module.exports = {
  DREAMINA_APP_ID,
  DREAMINA_APP_VERSION,
  MODEL_REQ_KEYS,
  BENEFIT_TYPES_BY_RESOLUTION,
  DreaminaRpcError,
  DreaminaDirectRpc,
  resolveRegionalEndpoints,
  computeDreaminaSignHeader,
  buildDreaminaHeaders,
  buildDaImageResource,
  buildDaVideoResource,
  buildDaAudioResource,
  parseOmniPromptToMetaList,
  buildGeneratePayload,
  classifyDreaminaResponse,
  extractVideoResultFromHistoryEntry,
};
