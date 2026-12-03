'use strict';

/**
 * Dreamina Multi-Model Catalog & Authoritative Credit Estimator.
 *
 * Maps user-friendly model aliases and CapCut `model_req_key` values to
 * server-verified `benefit_type` billing keys and per-second credit rates
 * sourced from `/mweb/v1/video_generate/get_common_config` and
 * `/commerce/v3/resource/benefit_metadata`.
 */

const MODEL_CATALOG = Object.freeze({
  'seedance-2.5': {
    id: 'seedance-2.5',
    displayName: 'Dreamina Seedance 2.5',
    modelReqKey: 'dreamina_seedance_45_pro',
    aliases: ['seedance-2.5-pro', 'dreamina_seedance_45_pro'],
    minDurationSec: 4,
    maxDurationSec: 30,
    longVideoThresholdSec: 16,
    unlimited: {
      resolutions: ['480p', '720p'],
      minDurationSec: 4,
      maxDurationSec: 15,
    },
    benefits: {
      '480p': { benefitType: 'seedance_25_480p_no_input_video_output', creditsPerSec: 15 },
      '720p': { benefitType: 'seedance_25_720p_no_input_video_output', creditsPerSec: 32 },
      '1080p': { benefitType: 'seedance_25_1080p_no_input_video_output', creditsPerSec: 78 },
      '4k': { benefitType: 'seedance_25_4k_no_input_video_output', creditsPerSec: 121 },
    },
    withInputVideoBenefits: {
      '480p': { benefitType: 'seedance_25_480p_output', creditsPerSec: 15 },
      '720p': { benefitType: 'seedance_25_720p_output', creditsPerSec: 32 },
      '1080p': { benefitType: 'seedance_25_1080p_output', creditsPerSec: 78 },
      '4k': { benefitType: 'seedance_25_4k_output', creditsPerSec: 121 },
    },
    longVideoBenefits: {
      '480p': { benefitType: 'seedance_25_long_video_480p_no_input_video_output', creditsPerSec: 20 },
      '720p': { benefitType: 'seedance_25_long_video_720p_no_input_video_output', creditsPerSec: 39 },
      '1080p': { benefitType: 'seedance_25_long_video_1080p_no_input_video_output', creditsPerSec: 87 },
      '4k': { benefitType: 'seedance_25_long_video_4k_no_input_video_output', creditsPerSec: 133 },
    },
    longVideoWithInputVideoBenefits: {
      '480p': { benefitType: 'seedance_25_long_video_480p_output', creditsPerSec: 20 },
      '720p': { benefitType: 'seedance_25_long_video_720p_output', creditsPerSec: 39 },
      '1080p': { benefitType: 'seedance_25_long_video_1080p_output', creditsPerSec: 87 },
      '4k': { benefitType: 'seedance_25_long_video_4k_output', creditsPerSec: 133 },
    },
  },
  'seedance-2.5-flash': {
    id: 'seedance-2.5-flash',
    displayName: 'Dreamina Seedance 2.5 Flash',
    modelReqKey: 'dreamina_seedance_45_flash',
    aliases: ['dreamina_seedance_45_flash'],
    minDurationSec: 4,
    maxDurationSec: 30,
    benefits: {
      '480p': { benefitType: 'seedance_25_flash_480p_no_input_video', creditsPerSec: 7 },
      '720p': { benefitType: 'seedance_25_flash_720p_no_input_video', creditsPerSec: 15 },
    },
    withInputVideoBenefits: {
      '480p': { benefitType: 'seedance_25_flash_480p_output', creditsPerSec: 7 },
      '720p': { benefitType: 'seedance_25_flash_720p_output', creditsPerSec: 15 },
    },
  },
  'seedance-2.5-draft': {
    id: 'seedance-2.5-draft',
    displayName: 'Dreamina Seedance 2.5 Draft',
    modelReqKey: 'dreamina_seedance_45_pro_draft',
    aliases: ['dreamina_seedance_45_pro_draft'],
    minDurationSec: 4,
    maxDurationSec: 30,
    benefits: {
      '480p': { benefitType: 'seedance_25_draft_480p_no_input_video_output', creditsPerSec: 12 },
      '1080p': { benefitType: 'seedance_25_draft_1080p_no_input_video_output', creditsPerSec: 78 },
      '4k': { benefitType: 'seedance_25_draft_4k_no_input_video_output', creditsPerSec: 121 },
    },
    withInputVideoBenefits: {
      '480p': { benefitType: 'seedance_25_draft_480p_output', creditsPerSec: 12 },
      '1080p': { benefitType: 'seedance_25_draft_1080p_output', creditsPerSec: 78 },
      '4k': { benefitType: 'seedance_25_draft_4k_output', creditsPerSec: 121 },
    },
  },
  'seedance-2.0': {
    id: 'seedance-2.0',
    displayName: 'Dreamina Seedance 2.0',
    modelReqKey: 'dreamina_seedance_40_pro',
    aliases: ['dreamina_seedance_40_pro'],
    minDurationSec: 4,
    maxDurationSec: 15,
    unlimited: {
      resolutions: ['720p'],
      minDurationSec: 4,
      maxDurationSec: 15,
    },
    benefits: {
      '480p': { benefitType: 'seedance_20_pro_480p_output', creditsPerSec: 7 },
      '720p': { benefitType: 'seedance_20_pro_720p_output', creditsPerSec: 15 },
      '1080p': { benefitType: 'seedance_20_pro_1080p_output', creditsPerSec: 36 },
      '4k': { benefitType: 'seedance_20_pro_4k_output', creditsPerSec: 84 },
    },
    withInputVideoBenefits: {
      '480p': { benefitType: 'dreamina_video_seedance_20_video_add', creditsPerSec: 7 },
      '720p': { benefitType: 'dreamina_video_seedance_20_video_add', creditsPerSec: 15 },
      '1080p': { benefitType: 'dreamina_video_seedance_20_video_add', creditsPerSec: 36 },
      '4k': { benefitType: 'dreamina_video_seedance_20_video_add', creditsPerSec: 84 },
    },
  },
  'seedance-2.0-fast': {
    id: 'seedance-2.0-fast',
    displayName: 'Dreamina Seedance 2.0 Fast',
    modelReqKey: 'dreamina_seedance_40',
    aliases: ['dreamina_seedance_40'],
    minDurationSec: 4,
    maxDurationSec: 15,
    unlimited: {
      resolutions: ['720p'],
      minDurationSec: 4,
      maxDurationSec: 15,
    },
    benefits: {
      '480p': { benefitType: 'seedance_20_fast_480p_output', creditsPerSec: 6 },
      '720p': { benefitType: 'seedance_20_fast_720p_output', creditsPerSec: 7 },
      '1080p': { benefitType: 'seedance_20_fast_1080p_output', creditsPerSec: 13 },
    },
    withInputVideoBenefits: {
      '480p': { benefitType: 'dreamina_seedance_20_fast_with_video', creditsPerSec: 6 },
      '720p': { benefitType: 'dreamina_seedance_20_fast_with_video', creditsPerSec: 7 },
      '1080p': { benefitType: 'dreamina_seedance_20_fast_with_video', creditsPerSec: 13 },
    },
  },
  'seedance-2.0-mini': {
    id: 'seedance-2.0-mini',
    displayName: 'Dreamina Seedance 2.0 Mini',
    modelReqKey: 'dreamina_seedance_40_mini',
    aliases: ['dreamina_seedance_40_mini'],
    minDurationSec: 4,
    maxDurationSec: 15,
    unlimited: {
      resolutions: ['720p'],
      minDurationSec: 4,
      maxDurationSec: 15,
    },
    benefits: {
      '720p': { benefitType: 'seedance_20_mini_720p_output', creditsPerSec: 5 },
      '1080p': { benefitType: 'seedance_20_mini_1080p_output', creditsPerSec: 10 },
    },
  },
  'veo-3.1': {
    id: 'veo-3.1',
    displayName: 'Veo 3.1',
    modelReqKey: 'dreamina_veo31_fusion_generate_video',
    aliases: ['dreamina_veo31_fusion_generate_video'],
    minDurationSec: 4,
    maxDurationSec: 12,
    benefits: {
      '720p': { benefitType: 'dreamina_veo_31_720p_output', creditsPerSec: 89 },
      '1080p': { benefitType: 'dreamina_veo_31_1080p_output', creditsPerSec: 89 },
      '4k': { benefitType: 'dreamina_veo_31_4k_output', creditsPerSec: 134 },
    },
  },
  'veo-3.1-fast': {
    id: 'veo-3.1-fast',
    displayName: 'Veo 3.1 Fast',
    modelReqKey: 'dreamina_veo31_fast_generate_video',
    aliases: ['dreamina_veo31_fast_generate_video'],
    minDurationSec: 4,
    maxDurationSec: 12,
    benefits: {
      '720p': { benefitType: 'dreamina_veo_31_fast_720p_output', creditsPerSec: 22 },
      '1080p': { benefitType: 'dreamina_veo_31_fast_1080p_output', creditsPerSec: 27 },
      '4k': { benefitType: 'dreamina_veo_31_fast_4k_output', creditsPerSec: 67 },
    },
  },
  'veo-3.1-lite': {
    id: 'veo-3.1-lite',
    displayName: 'Veo 3.1 Lite',
    modelReqKey: 'dreamina_veo31_lite_generate_video',
    aliases: ['dreamina_veo31_lite_generate_video'],
    minDurationSec: 4,
    maxDurationSec: 12,
    benefits: {
      '720p': { benefitType: 'dreamina_veo_31_lite_720p_output', creditsPerSec: 12 },
      '1080p': { benefitType: 'dreamina_veo_31_lite_1080p_output', creditsPerSec: 18 },
    },
  },
  'gemini-omni-1.2-flash': {
    id: 'gemini-omni-1.2-flash',
    displayName: 'Gemini Omni 1.2 Flash',
    modelReqKey: 'dreamina_omni_12_flash_generate_video',
    aliases: ['omni-1.2-flash', 'dreamina_omni_12_flash_generate_video'],
    minDurationSec: 4,
    maxDurationSec: 15,
    benefits: {
      '360p': { benefitType: 'dreamina_gemini_omni_12_flash_360p_output', creditsPerSec: 4 },
      '720p': { benefitType: 'dreamina_gemini_omni_12_flash_720p_output', creditsPerSec: 13 },
      '1080p': { benefitType: 'dreamina_gemini_omni_12_flash_1080p_output', creditsPerSec: 20 },
      '4k': { benefitType: 'dreamina_gemini_omni_12_flash_4k_output', creditsPerSec: 41 },
    },
  },
  'wan-3.0': {
    id: 'wan-3.0',
    displayName: 'Wan 3.0',
    modelReqKey: 'dreamina_wan_30',
    aliases: ['dreamina_wan_30'],
    minDurationSec: 4,
    maxDurationSec: 15,
    benefits: {
      '720p': { benefitType: 'wan_30_720p_output', creditsPerSec: 16 },
      '1080p': { benefitType: 'wan_30_1080p_output', creditsPerSec: 39 },
    },
  },
  'wan-3.0-prime': {
    id: 'wan-3.0-prime',
    displayName: 'Wan 3.0 Prime',
    modelReqKey: 'dreamina_wan_30_prime',
    aliases: ['dreamina_wan_30_prime'],
    minDurationSec: 4,
    maxDurationSec: 15,
    benefits: {
      '720p': { benefitType: 'dreamina_wan_30_prime_720p_output', creditsPerSec: 31 },
      '1080p': { benefitType: 'dreamina_wan_30_prime_1080p_output', creditsPerSec: 62 },
    },
  },
  'happyhorse-1.1': {
    id: 'happyhorse-1.1',
    displayName: 'HappyHorse 1.1',
    modelReqKey: 'dreamina_happyhorse_v1_1',
    aliases: ['dreamina_happyhorse_v1_1'],
    minDurationSec: 4,
    maxDurationSec: 15,
    benefits: {
      '720p': { benefitType: 'happyhorse_11_720p_output', creditsPerSec: 16 },
      '1080p': { benefitType: 'happyhorse_11_1080p_output', creditsPerSec: 22 },
    },
  },
});

const ALIAS_LOOKUP = (() => {
  const map = new Map();
  for (const spec of Object.values(MODEL_CATALOG)) {
    map.set(spec.id.toLowerCase(), spec);
    map.set(spec.modelReqKey.toLowerCase(), spec);
    for (const alias of spec.aliases || []) {
      map.set(String(alias).toLowerCase(), spec);
    }
  }
  return map;
})();

function normalizeResolutionKey(raw = '480p') {
  const val = String(raw || '480p').trim().toLowerCase();
  if (val === '360' || val === '360p') return '360p';
  if (val === '480' || val === '480p') return '480p';
  if (val === '720' || val === '720p') return '720p';
  if (val === '1080' || val === '1080p') return '1080p';
  if (val === '4k' || val === '2160p') return '4k';
  return val;
}

function resolveModelSpec(rawModel = 'seedance-2.5') {
  const key = String(rawModel || 'seedance-2.5').trim().toLowerCase();
  const hit = ALIAS_LOOKUP.get(key);
  if (!hit) {
    throw Object.assign(new Error(`UNSUPPORTED_MODEL: Unknown Dreamina video model "${rawModel}"`), {
      code: 'UNSUPPORTED_MODEL',
      statusCode: 400,
    });
  }
  return hit;
}

/**
 * Returns true when CapCut/Dreamina's Ultra unlimited / subscription bonus tier
 * can cover the requested model, resolution, and duration without consuming credits:
 *   - seedance-2.5: 480p and 720p, 4 <= durationSec <= 15
 *   - seedance-2.0: 720p, 4 <= durationSec <= 15
 *   - seedance-2.0-fast: 720p, 4 <= durationSec <= 15
 *   - seedance-2.0-mini: 720p, 4 <= durationSec <= 15
 */
function isUnlimitedEligible(model = 'seedance-2.5', resolution = '480p', durationSec = 5) {
  let rawModel = model;
  let rawResolution = resolution;
  let rawDuration = durationSec;
  if (model && typeof model === 'object') {
    rawModel = model.model ?? 'seedance-2.5';
    rawResolution = model.resolution ?? '480p';
    rawDuration = model.durationSec ?? model.duration ?? 5;
  }
  const key = String(rawModel || '').trim().toLowerCase();
  const spec = ALIAS_LOOKUP.get(key);
  if (!spec || !spec.unlimited) return false;
  const resKey = normalizeResolutionKey(rawResolution);
  if (!spec.unlimited.resolutions.includes(resKey)) return false;
  const dur = Number(rawDuration);
  if (!Number.isFinite(dur)) return false;
  const roundedDur = Math.round(dur);
  return roundedDur >= spec.unlimited.minDurationSec && roundedDur <= spec.unlimited.maxDurationSec;
}

function listSupportedModels() {
  return Object.values(MODEL_CATALOG).map((spec) => ({
    id: spec.id,
    displayName: spec.displayName,
    modelReqKey: spec.modelReqKey,
    minDurationSec: spec.minDurationSec,
    maxDurationSec: spec.maxDurationSec,
    unlimitedEligible: Boolean(spec.unlimited),
    unlimitedResolutions: spec.unlimited ? [...spec.unlimited.resolutions] : [],
    unlimitedMaxDurationSec: spec.unlimited ? spec.unlimited.maxDurationSec : null,
    resolutions: Object.entries(spec.benefits).map(([resolution, b]) => {
      const resUnlimited = Boolean(spec.unlimited && spec.unlimited.resolutions.includes(resolution));
      return {
        resolution,
        benefitType: b.benefitType,
        creditsPerSecond: b.creditsPerSec,
        unlimitedEligible: resUnlimited,
        unlimitedMaxDurationSec: resUnlimited ? spec.unlimited.maxDurationSec : null,
      };
    }),
  }));
}

/**
 * Indexes `/commerce/v3/resource/benefit_metadata` JSON by `benefit_type`.
 */
function indexLiveBenefitPricing(metadataData) {
  const out = new Map();
  const list = Array.isArray(metadataData?.metadata_list) ? metadataData.metadata_list : [];
  for (const item of list) {
    for (const strat of item?.benefits_pay_strategy || []) {
      const bt = strat?.benefit_type;
      const price = strat?.credit_strategy?.credit_pricing_info?.credit_unit_price;
      if (bt && Number.isFinite(Number(price))) {
        out.set(bt, {
          creditsPerUnit: Number(price),
          unit: strat.unit || 'second',
        });
      }
    }
  }
  return out;
}

/**
 * Computes exact estimated credit cost for a Dreamina video generation request.
 */
function estimateGenerationCost({
  model = 'seedance-2.5',
  resolution = '480p',
  duration = 5,
  hasInputVideo = false,
  inputVideoDurationSec = 0,
  livePricingIndex = null,
} = {}) {
  const spec = resolveModelSpec(model);
  const durRaw = Number(duration) || 5;
  const durationSec = Math.min(spec.maxDurationSec, Math.max(spec.minDurationSec, Math.round(durRaw)));
  const resKey = normalizeResolutionKey(resolution);

  const isLong = Boolean(spec.longVideoThresholdSec && durationSec >= spec.longVideoThresholdSec && spec.longVideoBenefits);
  let benefitMap = isLong ? spec.longVideoBenefits : spec.benefits;
  if (hasInputVideo) {
    if (isLong && spec.longVideoWithInputVideoBenefits) {
      benefitMap = spec.longVideoWithInputVideoBenefits;
    } else if (spec.withInputVideoBenefits) {
      benefitMap = spec.withInputVideoBenefits;
    }
  }
  const tier = benefitMap[resKey];
  if (!tier) {
    const supported = Object.keys(spec.benefits).join(', ');
    throw Object.assign(
      new Error(`UNSUPPORTED_RESOLUTION: Model "${spec.id}" does not support resolution "${resKey}" (supported: ${supported})`),
      { code: 'UNSUPPORTED_RESOLUTION', statusCode: 400 }
    );
  }

  let creditsPerSecond = tier.creditsPerSec;
  let pricedFrom = 'verified_catalog';
  if (livePricingIndex instanceof Map && livePricingIndex.has(tier.benefitType)) {
    const live = livePricingIndex.get(tier.benefitType);
    if (live && Number.isFinite(live.creditsPerUnit)) {
      creditsPerSecond = live.creditsPerUnit;
      pricedFrom = 'live_metadata';
    }
  }

  const billedDurationSec = durationSec + (hasInputVideo ? Math.max(0, Math.round(Number(inputVideoDurationSec) || 0)) : 0);
  const unlimitedEligible = isUnlimitedEligible(spec.id, resKey, durationSec);

  return {
    model: spec.id,
    displayName: spec.displayName,
    modelReqKey: spec.modelReqKey,
    resolution: resKey,
    durationSec,
    hasInputVideo: Boolean(hasInputVideo),
    benefitType: tier.benefitType,
    unit: 'second',
    creditsPerSecond,
    creditsRequired: creditsPerSecond * billedDurationSec,
    unlimitedEligible,
    pricedFrom,
  };
}

module.exports = {
  MODEL_CATALOG,
  listSupportedModels,
  resolveModelSpec,
  normalizeResolutionKey,
  isUnlimitedEligible,
  indexLiveBenefitPricing,
  estimateGenerationCost,
};
