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

/**
 * Builds the verified `POST /mweb/v1/aigc_draft/generate` JSON body across supported Dreamina models.
 */
function buildGeneratePayload(params = {}) {
  if (
    (Array.isArray(params.referenceImages) && params.referenceImages.length > 0) ||
    params.firstFrame ||
    params.lastFrame ||
    params.imageUrl
  ) {
    throw new DreaminaRpcError(
      'UNSUPPORTED_REFERENCE_IMAGE',
      'Image-to-video / reference-image upload is not enabled yet until verified ImageX upload token schema is wired.'
    );
  }
  const prompt = String(params.prompt || '').trim();
  if (!prompt) {
    throw new DreaminaRpcError('INVALID_PROMPT', 'prompt must be a non-empty string');
  }
  const cost = estimateGenerationCost({
    model: params.model || 'seedance-2.5',
    resolution: params.resolution || '480p',
    duration: params.duration || 5,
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
  const seed = Number.isInteger(params.seed) ? params.seed : (crypto.randomInt(100_000_000, 2_147_000_000));
  const nowMsStr = String(Date.now());

  const sceneOptions = [
    {
      type: 'video',
      scene: 'BasicVideoGenerateButton',
      resolution,
      modelReqKey,
      videoDuration: durationSec,
      batchNumber: 1,
      inputVideoDuration: 0,
      chargeInputVideoDuration: true,
      isLongVideo: false,
      hasInputVideo: false,
      hasReferenceImage: false,
      useSeedanceFast5sFreeTrial: false,
      reportParams: {
        enterSource: 'generate',
        vipSource: 'generate',
        extraVipFunctionKey: `${modelReqKey}-${resolution}`,
        useVipFunctionDetailsReporterHoc: true,
        cashierBusinessExtra: {},
      },
      materialTypes: [],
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
    functionMode: 'omni_reference',
    generatorFeature: 'omniReference',
    sceneOptions: JSON.stringify(sceneOptions),
    batchNumber: 1,
    submitGroupId,
    hasRejectedAudit: 0,
  };
  const metricsExtra = JSON.stringify(metricsExtraObj);

  const draftContentObj = {
    type: 'draft',
    id: draftId,
    min_version: '3.0.5',
    min_features: ['AIGC_Video_Seedance25ResultAction'],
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
              video_gen_inputs: [
                {
                  type: '',
                  id: crypto.randomUUID(),
                  min_version: '3.0.5',
                  prompt,
                  video_mode: 2,
                  fps: 24,
                  duration_ms: durationSec * 1000,
                  resolution,
                  idip_meta_list: [],
                },
              ],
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

  if (ret === '1000' || ret === '401' || lower.includes('login') || lower.includes('not logged') || lower.includes('unauth')) {
    throw new DreaminaRpcError('AUTH_EXPIRED', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      authExpired: true,
      retryable: false,
    });
  }
  if (lower.includes('credit') || lower.includes('insufficient') || lower.includes('balance') || ret === '1006') {
    throw new DreaminaRpcError('INSUFFICIENT_CREDITS', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      retryable: false,
    });
  }
  if (
    lower.includes('ban') ||
    lower.includes('suspend') ||
    lower.includes('disabled') ||
    lower.includes('frozen') ||
    lower.includes('blocked') ||
    lower.includes('abnormal') ||
    lower.includes('restrict') ||
    lower.includes('locked') ||
    lower.includes('terminated')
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
  if (lower.includes('too many') || lower.includes('rate') || lower.includes('busy') || lower.includes('queue') || ret === '429') {
    throw new DreaminaRpcError('RATE_LIMITED', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      retryable: true,
    });
  }
  if (lower.includes('sensitive') || lower.includes('safety') || lower.includes('policy') || lower.includes('violat')) {
    throw new DreaminaRpcError('SAFETY_REJECTED', `[DreaminaRpc:${contextLabel}] ${msg}`, {
      ret,
      retryable: false,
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

  async submitVideoGeneration(params = {}) {
    if (!this.workspaceId && !params.workspaceId) {
      await this.createWorkspace().catch(() => null);
    }
    const built = buildGeneratePayload({
      ...params,
      workspaceId: params.workspaceId || this.workspaceId,
      did: this.did,
      livePricingIndex: params.livePricingIndex || this._livePricingIndex || null,
    });

    const babiParam = JSON.stringify({
      feature_entrance: 'makesame',
      feature_entrance_detail: 'makesame-text_to_video',
      feature_key: 'text_to_video',
      scenario: 'image_video_generation',
      edit_type: 'gstream',
      tool_id: 'gstream_manual',
      sub_tool_id: 'tool_video',
      tab_name: 'tool',
      enter_from: 'tool',
      template_id: '',
      scene_lv1: 'tool',
      scene_lv2: 'tool_video',
      extra_param: { model_id: built.modelReqKey, generate_type: 't2v' },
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
      estimatedCredits: built.estimatedCredits,
    };
  }

  async pollTask({
    submitId,
    historyRecordId = null,
    timeoutMs = 300000,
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

      // Gentle step-up backoff after 60s so long renders stay super low-frequency
      const elapsed = Date.now() - startedAt;
      const stepFactor = elapsed > 120000 ? 1.6 : elapsed > 60000 ? 1.3 : 1.0;
      const nextWait = Math.min(jittered(baseInterval * stepFactor), Math.max(0, deadline - Date.now()));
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
  buildGeneratePayload,
  classifyDreaminaResponse,
  extractVideoResultFromHistoryEntry,
};
