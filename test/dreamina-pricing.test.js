'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  listSupportedModels,
  resolveModelSpec,
  isUnlimitedEligible,
  estimateGenerationCost,
  indexLiveBenefitPricing,
} = require('../src/lib/dreamina-pricing');

describe('dreamina-pricing: Multi-Model Catalog & Authoritative Credit Estimator', () => {
  it('exposes Seedance, Veo 3.1, Gemini Omni, Wan 3.0, and HappyHorse models with verified reqKeys', () => {
    const models = listSupportedModels();
    const ids = models.map((m) => m.id);
    assert.ok(ids.includes('seedance-2.5'));
    assert.ok(ids.includes('seedance-2.5-flash'));
    assert.ok(ids.includes('veo-3.1-fast'));
    assert.ok(ids.includes('gemini-omni-1.2-flash'));
    assert.ok(ids.includes('wan-3.0'));

    const sd = resolveModelSpec('dreamina_seedance_45_pro');
    assert.equal(sd.id, 'seedance-2.5');
    assert.equal(sd.modelReqKey, 'dreamina_seedance_45_pro');

    const veo = resolveModelSpec('veo-3.1-lite');
    assert.equal(veo.modelReqKey, 'dreamina_veo31_lite_generate_video');
  });

  it('calculates exact per-second credits for Seedance 2.5 (normal & long video), Flash, and Veo 3.1', () => {
    const s480 = estimateGenerationCost({ model: 'seedance-2.5', resolution: '480p', duration: 4 });
    assert.equal(s480.creditsPerSecond, 15);
    assert.equal(s480.creditsRequired, 60);
    assert.equal(s480.benefitType, 'seedance_25_480p_no_input_video_output');
    assert.equal(s480.pricedFrom, 'verified_catalog');

    const sLong720 = estimateGenerationCost({ model: 'seedance-2.5', resolution: '720p', duration: 20 });
    assert.equal(sLong720.creditsPerSecond, 39);
    assert.equal(sLong720.creditsRequired, 780);
    assert.equal(sLong720.benefitType, 'seedance_25_long_video_720p_no_input_video_output');

    const flash = estimateGenerationCost({ model: 'seedance-2.5-flash', resolution: '480p', duration: 5 });
    assert.equal(flash.creditsPerSecond, 7);
    assert.equal(flash.creditsRequired, 35);
    assert.equal(flash.benefitType, 'seedance_25_flash_480p_no_input_video');

    const veoFast = estimateGenerationCost({ model: 'veo-3.1-fast', resolution: '720p', duration: 8 });
    assert.equal(veoFast.creditsPerSecond, 22);
    assert.equal(veoFast.creditsRequired, 176);
    assert.equal(veoFast.benefitType, 'dreamina_veo_31_fast_720p_output');
  });

  it('prefers live server benefit_metadata pricing over static fallback when provided', () => {
    const liveIndex = indexLiveBenefitPricing({
      metadata_list: [
        {
          resource_id: 'generate_video',
          benefits_pay_strategy: [
            {
              benefit_type: 'seedance_25_480p_no_input_video_output',
              unit: 'second',
              credit_strategy: { credit_pricing_info: { min_charge_cnt: 1, credit_unit_price: 9 } },
            },
          ],
        },
      ],
    });

    const est = estimateGenerationCost({
      model: 'seedance-2.5',
      resolution: '480p',
      duration: 5,
      livePricingIndex: liveIndex,
    });
    assert.equal(est.creditsPerSecond, 9);
    assert.equal(est.creditsRequired, 45);
    assert.equal(est.pricedFrom, 'live_metadata');
  });

  it('fails closed on unknown models or unsupported resolutions', () => {
    assert.throws(() => resolveModelSpec('nonexistent-model'), /UNSUPPORTED_MODEL/);
    assert.throws(
      () => estimateGenerationCost({ model: 'seedance-2.5-flash', resolution: '4k', duration: 5 }),
      /UNSUPPORTED_RESOLUTION/
    );
  });

  it('determines unlimited eligibility accurately and exposes metadata on estimate and /v1/models', () => {
    // Seedance 2.5: 480p and 720p, 4-15s only
    assert.equal(isUnlimitedEligible('seedance-2.5', '480p', 4), true);
    assert.equal(isUnlimitedEligible('seedance-2.5', '480p', 15), true);
    assert.equal(isUnlimitedEligible('seedance-2.5', '720p', 4), true);
    assert.equal(isUnlimitedEligible('seedance-2.5', '720p', 15), true);
    assert.equal(isUnlimitedEligible('dreamina_seedance_45_pro', '720p', 10), true);
    assert.equal(isUnlimitedEligible('seedance-2.5', '480p', 16), false);
    assert.equal(isUnlimitedEligible('seedance-2.5', '720p', 30), false);
    assert.equal(isUnlimitedEligible('seedance-2.5', '720p', 3), false);
    assert.equal(isUnlimitedEligible('seedance-2.5', '1080p', 5), false);
    assert.equal(isUnlimitedEligible('seedance-2.5', '4k', 5), false);

    // Seedance 2.0: 720p, 4-15s only
    assert.equal(isUnlimitedEligible('seedance-2.0', '720p', 4), true);
    assert.equal(isUnlimitedEligible('seedance-2.0', '720p', 15), true);
    assert.equal(isUnlimitedEligible('seedance-2.0', '480p', 5), false);
    assert.equal(isUnlimitedEligible('seedance-2.0', '1080p', 5), false);

    // Seedance 2.0 Fast & Mini: 720p, 4-15s (Ultra subscription bonus unlimited cards)
    assert.equal(isUnlimitedEligible('seedance-2.0-fast', '720p', 5), true);
    assert.equal(isUnlimitedEligible('seedance-2.0-fast', '1080p', 5), false);
    assert.equal(isUnlimitedEligible('seedance-2.0-mini', '720p', 5), true);
    assert.equal(isUnlimitedEligible('seedance-2.0-mini', '1080p', 5), false);

    // Other models: not unlimited-eligible
    assert.equal(isUnlimitedEligible('seedance-2.5-flash', '720p', 5), false);
    assert.equal(isUnlimitedEligible('veo-3.1', '720p', 5), false);
    assert.equal(isUnlimitedEligible('unknown-model', '720p', 5), false);

    // estimateGenerationCost exposes unlimitedEligible
    const eligibleEst = estimateGenerationCost({ model: 'seedance-2.5', resolution: '720p', duration: 4 });
    assert.equal(eligibleEst.unlimitedEligible, true);
    const longEst = estimateGenerationCost({ model: 'seedance-2.5', resolution: '720p', duration: 20 });
    assert.equal(longEst.unlimitedEligible, false);
    const hdEst = estimateGenerationCost({ model: 'seedance-2.5', resolution: '1080p', duration: 5 });
    assert.equal(hdEst.unlimitedEligible, false);

    // listSupportedModels exposes unlimited metadata per model and per resolution
    const models = listSupportedModels();
    const sd25 = models.find((m) => m.id === 'seedance-2.5');
    assert.equal(sd25.unlimitedEligible, true);
    assert.deepEqual(sd25.unlimitedResolutions, ['480p', '720p']);
    assert.equal(sd25.unlimitedMaxDurationSec, 15);
    assert.equal(sd25.resolutions.find((r) => r.resolution === '720p').unlimitedEligible, true);
    assert.equal(sd25.resolutions.find((r) => r.resolution === '1080p').unlimitedEligible, false);

    const sd20 = models.find((m) => m.id === 'seedance-2.0');
    assert.equal(sd20.unlimitedEligible, true);
    assert.deepEqual(sd20.unlimitedResolutions, ['720p']);
    assert.equal(sd20.resolutions.find((r) => r.resolution === '480p').unlimitedEligible, false);
    assert.equal(sd20.resolutions.find((r) => r.resolution === '720p').unlimitedEligible, true);

    const veo = models.find((m) => m.id === 'veo-3.1');
    assert.equal(veo.unlimitedEligible, false);
    assert.deepEqual(veo.unlimitedResolutions, []);
  });
});
