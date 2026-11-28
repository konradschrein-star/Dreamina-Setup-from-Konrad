'use strict';

/**
 * Sovereign Engine Deterministic Per-Profile Fingerprint, Proxy Header Binding,
 * Inter-Dispatch Burst Jitter, Browser Process Memory/Uptime Recycler Guard,
 * Host-Coherent Platform / Hardware Binding & Runtime Coherence Audit.
 */

const crypto = require('crypto');

const MODERN_CHROME_BUILDS = [
  { major: '154', full: '154.0.7998.62' },
  { major: '155', full: '155.0.8059.85' },
  { major: '156', full: '156.0.8112.48' },
];

const LEGACY_CHROME_BUILDS = [
  { major: '132', full: '132.0.6834.110' },
  { major: '133', full: '133.0.6943.98' },
  { major: '133', full: '133.0.6943.127' },
  { major: '134', full: '134.0.6998.45' },
];

// Default to modern evergreen builds
const CHROME_BUILDS = MODERN_CHROME_BUILDS;

const VIEWPORTS = [
  { width: 1920, height: 1080, deviceScaleFactor: 1 },
  { width: 2560, height: 1440, deviceScaleFactor: 1 },
];

const WIN32_WEBGL_PROFILES = [
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4080 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    osToken: 'Windows NT 10.0; Win64; x64',
    secChPlatform: '"Windows"',
    platform: 'Win32',
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3090 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    osToken: 'Windows NT 10.0; Win64; x64',
    secChPlatform: '"Windows"',
    platform: 'Win32',
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Ti Direct3D11 vs_5_0 ps_5_0, D3D11)',
    osToken: 'Windows NT 10.0; Win64; x64',
    secChPlatform: '"Windows"',
    platform: 'Win32',
  },
  {
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 7900 XTX Direct3D11 vs_5_0 ps_5_0, D3D11)',
    osToken: 'Windows NT 10.0; Win64; x64',
    secChPlatform: '"Windows"',
    platform: 'Win32',
  },
];

const DARWIN_WEBGL_PROFILES = [
  {
    vendor: 'Google Inc. (Apple)',
    renderer: 'ANGLE (Apple, Apple M2 Pro, OpenGL 4.1 Metal - 88.1)',
    osToken: 'Macintosh; Intel Mac OS X 10_15_7',
    secChPlatform: '"macOS"',
    platform: 'MacIntel',
  },
  {
    vendor: 'Google Inc. (Apple)',
    renderer: 'ANGLE (Apple, Apple M3 Pro, OpenGL 4.1 Metal - 89.1)',
    osToken: 'Macintosh; Intel Mac OS X 10_15_7',
    secChPlatform: '"macOS"',
    platform: 'MacIntel',
  },
  {
    vendor: 'Google Inc. (Apple)',
    renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)',
    osToken: 'Macintosh; Intel Mac OS X 10_15_7',
    secChPlatform: '"macOS"',
    platform: 'MacIntel',
  },
  {
    vendor: 'Google Inc. (Apple)',
    renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)',
    osToken: 'Macintosh; Intel Mac OS X 10_15_7',
    secChPlatform: '"macOS"',
    platform: 'MacIntel',
  },
];

const LINUX_WEBGL_PROFILES = [
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4080/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 550.54.14)',
    osToken: 'X11; Linux x86_64',
    secChPlatform: '"Linux"',
    platform: 'Linux x86_64',
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3090/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 535.154.05)',
    osToken: 'X11; Linux x86_64',
    secChPlatform: '"Linux"',
    platform: 'Linux x86_64',
  },
  {
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 7900 XTX (RADV NAVI31), Mesa 24.0.5-arch1.1)',
    osToken: 'X11; Linux x86_64',
    secChPlatform: '"Linux"',
    platform: 'Linux x86_64',
  },
  {
    vendor: 'Google Inc. (Mesa)',
    renderer: 'ANGLE (Mesa, AMD Radeon RX 6800 XT (radeonsi, navi21, LLVM 17.0.6, DRM 3.57), OpenGL 4.6)',
    osToken: 'X11; Linux x86_64',
    secChPlatform: '"Linux"',
    platform: 'Linux x86_64',
  },
];

// Preserves backward compatibility: default WEBGL_PROFILES is Windows Direct3D11
const WEBGL_PROFILES = WIN32_WEBGL_PROFILES;

const TIMEZONES = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
];

const COUNTRY_TIMEZONES = {
  DE: ['Europe/Berlin'],
  GB: ['Europe/London'],
  UK: ['Europe/London'],
  NL: ['Europe/Amsterdam'],
  FR: ['Europe/Paris'],
  US: [
    'America/New_York',
    'America/Chicago',
    'America/Denver',
    'America/Los_Angeles',
  ],
  CA: [
    'America/Toronto',
    'America/Vancouver',
    'America/Edmonton',
    'America/Montreal',
    'America/Winnipeg',
    'America/Halifax',
  ],
  CH: ['Europe/Zurich'],
  AT: ['Europe/Vienna'],
  AU: ['Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Perth'],
  JP: ['Asia/Tokyo'],
  ES: ['Europe/Madrid'],
  IT: ['Europe/Rome'],
  SE: ['Europe/Stockholm'],
  PL: ['Europe/Warsaw'],
  BR: ['America/Sao_Paulo'],
};

const COUNTRY_LOCALES = {
  DE: {
    locale: 'de-DE',
    languages: ['de-DE', 'de', 'en-US', 'en'],
    acceptLanguage: 'de-DE,de;q=0.9,en-US;q=0.8',
  },
  GB: {
    locale: 'en-GB',
    languages: ['en-GB', 'en-US', 'en'],
    acceptLanguage: 'en-GB,en;q=0.9,en-US;q=0.8',
  },
  UK: {
    locale: 'en-GB',
    languages: ['en-GB', 'en-US', 'en'],
    acceptLanguage: 'en-GB,en;q=0.9,en-US;q=0.8',
  },
  NL: {
    locale: 'nl-NL',
    languages: ['nl-NL', 'nl', 'en-US', 'en'],
    acceptLanguage: 'nl-NL,nl;q=0.9,en-US;q=0.8',
  },
  FR: {
    locale: 'fr-FR',
    languages: ['fr-FR', 'fr', 'en-US', 'en'],
    acceptLanguage: 'fr-FR,fr;q=0.9,en-US;q=0.8',
  },
  US: {
    locale: 'en-US',
    languages: ['en-US', 'en'],
    acceptLanguage: 'en-US,en;q=0.9',
  },
  CA: {
    locale: 'en-CA',
    languages: ['en-CA', 'en-US', 'en'],
    acceptLanguage: 'en-CA,en-US;q=0.9,en;q=0.8',
  },
  CH: {
    locale: 'de-CH',
    languages: ['de-CH', 'de', 'en-US', 'en'],
    acceptLanguage: 'de-CH,de;q=0.9,en-US;q=0.8',
  },
  AT: {
    locale: 'de-AT',
    languages: ['de-AT', 'de', 'en-US', 'en'],
    acceptLanguage: 'de-AT,de;q=0.9,en-US;q=0.8',
  },
  AU: {
    locale: 'en-AU',
    languages: ['en-AU', 'en-GB', 'en-US', 'en'],
    acceptLanguage: 'en-AU,en-GB;q=0.9,en-US;q=0.8,en;q=0.7',
  },
  JP: {
    locale: 'ja-JP',
    languages: ['ja-JP', 'ja', 'en-US', 'en'],
    acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.8',
  },
  ES: {
    locale: 'es-ES',
    languages: ['es-ES', 'es', 'en-US', 'en'],
    acceptLanguage: 'es-ES,es;q=0.9,en-US;q=0.8',
  },
  IT: {
    locale: 'it-IT',
    languages: ['it-IT', 'it', 'en-US', 'en'],
    acceptLanguage: 'it-IT,it;q=0.9,en-US;q=0.8',
  },
  SE: {
    locale: 'sv-SE',
    languages: ['sv-SE', 'sv', 'en-US', 'en'],
    acceptLanguage: 'sv-SE,sv;q=0.9,en-US;q=0.8',
  },
  PL: {
    locale: 'pl-PL',
    languages: ['pl-PL', 'pl', 'en-US', 'en'],
    acceptLanguage: 'pl-PL,pl;q=0.9,en-US;q=0.8',
  },
};

const DEFAULT_LOCALE = {
  locale: 'en-US',
  languages: ['en-US', 'en'],
  acceptLanguage: 'en-US,en;q=0.9',
};

const HARDWARE_CONCURRENCY_OPTIONS = [8, 12, 16, 24];
const DEVICE_MEMORY_OPTIONS = [8, 16, 32];

const SOFTWARE_RENDERER_REGEX = /(swiftshader|llvmpipe|software\s*rasterizer|lavapipe|softpipe|microsoft\s*basic\s*render)/i;

/**
 * Normalizes host platform strings.
 *
 * @param {string} [raw]
 * @returns {'win32'|'darwin'|'linux'}
 */
function normalizeHostPlatform(raw) {
  if (!raw) return 'win32';
  const val = String(raw).trim().toLowerCase();
  if (val === 'darwin' || val === 'mac' || val === 'macos' || val === 'osx') return 'darwin';
  if (val === 'linux') return 'linux';
  if (val === 'win32' || val === 'windows' || val === 'win') return 'win32';
  return 'win32';
}

/**
 * Returns WebGL profile array for a given platform.
 *
 * @param {'win32'|'darwin'|'linux'} platform
 * @returns {Array<object>}
 */
function getWebglProfilesForPlatform(platform) {
  switch (platform) {
    case 'darwin':
      return DARWIN_WEBGL_PROFILES;
    case 'linux':
      return LINUX_WEBGL_PROFILES;
    case 'win32':
    default:
      return WIN32_WEBGL_PROFILES;
  }
}

/**
 * Resolves a geo-coherent IANA timezone for a given country code and deterministic seed.
 *
 * @param {string} [countryCode]
 * @param {number|string} [seedInt=0]
 * @returns {string}
 */
function resolveGeoCoherentTimezone(countryCode, seedInt = 0) {
  const normCountry = String(countryCode || '').trim().toUpperCase();
  const timezones = COUNTRY_TIMEZONES[normCountry] || TIMEZONES;
  const numSeed = typeof seedInt === 'number'
    ? seedInt
    : (parseInt(String(seedInt), 10) || 0);
  const idx = Math.abs(numSeed) % timezones.length;
  return timezones[idx];
}

/**
 * Resolves a geo-coherent locale, language array, and Accept-Language header string.
 *
 * @param {string} [countryCode]
 * @param {number|string} [seedInt=0]
 * @returns {{ locale: string, languages: string[], acceptLanguage: string, toString(): string }}
 */
function resolveGeoCoherentLocale(countryCode, seedInt = 0) {
  const normCountry = String(countryCode || '').trim().toUpperCase();
  const def = COUNTRY_LOCALES[normCountry] || DEFAULT_LOCALE;
  return {
    locale: def.locale,
    languages: [...def.languages],
    acceptLanguage: def.acceptLanguage,
    toString() {
      return this.acceptLanguage;
    },
  };
}

/**
 * Deterministically derives a consistent browser + RPC fingerprint for a given account profile.
 * Ensures Chromium CDP session parameters and Node.js undici/fetch headers remain 100% aligned.
 *
 * @param {string} profile
 * @param {object} [options={}]
 * @param {string} [options.detectedChromeVersion] - e.g. '155.0.8059.85'
 * @param {string} [options.era] - 'modern' (default) or 'legacy'
 * @param {string} [options.hostPlatform] - 'win32' | 'linux' | 'darwin'
 * @param {string} [options.proxyCountry] - 'US' | 'DE' | 'GB' | 'NL' | 'FR' | 'CA'
 * @param {string} [options.timezone] - Explicit timezone override
 * @param {string} [options.locale] - Explicit locale override
 */
function deriveDeterministicFingerprint(profile, options = {}) {
  const cleanProfile = String(profile || '').trim().toLowerCase();
  if (!cleanProfile) {
    throw new Error('profile is required for deriveDeterministicFingerprint');
  }

  const hash = crypto.createHash('sha256').update(`veoforge-fp-v1:${cleanProfile}`).digest();
  const u0 = hash.readUInt32BE(0);
  const u1 = hash.readUInt32BE(4);
  const u2 = hash.readUInt32BE(8);
  const u3 = hash.readUInt32BE(12);
  const u4 = hash.readUInt32BE(16);
  const u5 = hash.readUInt32BE(20);

  // 1. Chrome Version Selection
  let chrome;
  if (options.detectedChromeVersion) {
    const rawVersion = String(options.detectedChromeVersion).trim();
    const majorMatch = rawVersion.match(/^(\d+)/);
    const major = majorMatch ? majorMatch[1] : '155';
    const full = rawVersion.includes('.') ? rawVersion : `${major}.0.8059.85`;
    chrome = { major, full };
  } else {
    const isLegacy = options.era === 'legacy' || process.env.VEOFLOW_FP_LEGACY === 'true';
    const buildList = isLegacy ? LEGACY_CHROME_BUILDS : MODERN_CHROME_BUILDS;
    chrome = buildList[u0 % buildList.length];
  }

  // 2. Viewport
  const viewport = { ...VIEWPORTS[u1 % VIEWPORTS.length] };

  // 3. Host Platform & Coherent WebGL/OS Binding
  const targetPlatform = normalizeHostPlatform(options.hostPlatform);
  const platformProfiles = getWebglProfilesForPlatform(targetPlatform);
  const webgl = platformProfiles[u2 % platformProfiles.length];

  // 4. Timezone & Locale (Proxy Country Geo-Coherence)
  let timezone;
  let locale = 'en-US';
  let languages = ['en-US', 'en'];
  let acceptLanguage = 'en-US,en;q=0.9';

  if (options.proxyCountry) {
    timezone = resolveGeoCoherentTimezone(options.proxyCountry, u3);
    const geoLocale = resolveGeoCoherentLocale(options.proxyCountry, u3);
    locale = geoLocale.locale;
    languages = geoLocale.languages;
    acceptLanguage = geoLocale.acceptLanguage;
  } else {
    timezone = TIMEZONES[u3 % TIMEZONES.length];
  }

  // Explicit overrides if passed
  if (options.timezone) {
    timezone = String(options.timezone).trim();
  }
  if (options.locale) {
    locale = String(options.locale).trim();
  }

  // 5. Hardware & Device Specs
  const hardwareConcurrency = HARDWARE_CONCURRENCY_OPTIONS[u4 % HARDWARE_CONCURRENCY_OPTIONS.length];
  const deviceMemory = DEVICE_MEMORY_OPTIONS[u5 % DEVICE_MEMORY_OPTIONS.length];

  // 6. User-Agent and Sec-Ch-Ua strings
  const userAgent = `Mozilla/5.0 (${webgl.osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome.full} Safari/537.36`;
  const secChUa = `"Not(A:Brand";v="99", "Google Chrome";v="${chrome.major}", "Chromium";v="${chrome.major}"`;
  const audioSeed = Number(((100 + (u3 % 8900)) / 10000000).toFixed(7));
  const canvasSeed = (u4 % 900000) + 100000;

  return {
    profile: cleanProfile,
    chromeMajor: chrome.major,
    chromeVersion: chrome.full,
    userAgent,
    secChUa,
    secChUaMobile: '?0',
    secChUaPlatform: webgl.secChPlatform,
    platform: webgl.platform,
    hostPlatform: targetPlatform,
    proxyCountry: options.proxyCountry ? String(options.proxyCountry).trim().toUpperCase() : null,
    viewport,
    webglVendor: webgl.vendor,
    webglRenderer: webgl.renderer,
    timezone,
    locale,
    languages,
    hardwareConcurrency,
    deviceMemory,
    audioSeed,
    canvasSeed,
    headers: {
      'User-Agent': userAgent,
      'Sec-Ch-Ua': secChUa,
      'Sec-Ch-Ua-Mobile': '?0',
      'Sec-Ch-Ua-Platform': webgl.secChPlatform,
      'Accept-Language': acceptLanguage,
    },
  };
}

/**
 * Audits runtime observed browser probes against the expected deterministic fingerprint.
 * Flags antidetect contradictions across UA, binary version, OS platform, GPU renderers,
 * Worker realm isolation, and Geo/Timezone alignment.
 *
 * @param {object} [expectedFp={}]
 * @param {object} [observedProbe={}]
 * @returns {{ coherent: boolean, ok: boolean, violations: string[], issues: string[], details: Record<string, any> }}
 */
function auditFingerprintCoherence(expectedFp = {}, observedProbe = {}) {
  const violations = [];
  const details = {};

  const exp = expectedFp || {};
  const obs = observedProbe || {};

  // 1. UA_BINARY_MISMATCH
  const obsBinary = obs.binaryVersion || obs.browserVersion || null;
  const obsBinaryMajor = obsBinary ? String(obsBinary).split('.')[0] : null;
  const obsChromeMajor = obs.chromeMajor != null ? String(obs.chromeMajor) : null;

  let obsUaMajor = null;
  if (obs.userAgent) {
    const m = String(obs.userAgent).match(/(?:Chrome|Chromium)\/(\d+)/i);
    if (m) obsUaMajor = m[1];
  }

  const expMajor = exp.chromeMajor != null ? String(exp.chromeMajor) : null;

  if (expMajor) {
    if (obsBinaryMajor && obsBinaryMajor !== expMajor) {
      violations.push('UA_BINARY_MISMATCH');
      details.uaBinaryMismatch = { expected: expMajor, observedBinary: obsBinaryMajor };
    } else if (obsChromeMajor && obsChromeMajor !== expMajor) {
      violations.push('UA_BINARY_MISMATCH');
      details.uaBinaryMismatch = { expected: expMajor, observedMajor: obsChromeMajor };
    } else if (obsUaMajor && obsUaMajor !== expMajor) {
      violations.push('UA_BINARY_MISMATCH');
      details.uaBinaryMismatch = { expected: expMajor, observedUaMajor: obsUaMajor };
    }
  } else if (obsBinaryMajor && obsUaMajor && obsBinaryMajor !== obsUaMajor) {
    violations.push('UA_BINARY_MISMATCH');
    details.uaBinaryMismatch = { observedBinary: obsBinaryMajor, observedUaMajor: obsUaMajor };
  }

  // 2. OS_PLATFORM_MISMATCH
  const normalizePlatformKind = (str) => {
    if (!str) return null;
    const s = String(str).toLowerCase().replace(/["']/g, '');
    if (s.includes('win')) return 'windows';
    if (s.includes('mac') || s.includes('darwin') || s.includes('osx')) return 'macos';
    if (s.includes('linux') || s.includes('x11')) return 'linux';
    return null;
  };

  const expOsKind = normalizePlatformKind(exp.platform || exp.secChUaPlatform || exp.hostPlatform || exp.userAgent);
  const obsPlatformKind = normalizePlatformKind(obs.platform);
  const obsSecChPlatformKind = normalizePlatformKind(obs.secChUaPlatform);
  const obsUaPlatformKind = normalizePlatformKind(obs.userAgent);

  let osMismatch = false;
  if (expOsKind) {
    if (obsPlatformKind && obsPlatformKind !== expOsKind) osMismatch = true;
    if (obsSecChPlatformKind && obsSecChPlatformKind !== expOsKind) osMismatch = true;
    if (obsUaPlatformKind && obsUaPlatformKind !== expOsKind) osMismatch = true;
  }
  if (obsPlatformKind && obsSecChPlatformKind && obsPlatformKind !== obsSecChPlatformKind) {
    osMismatch = true;
  }
  if (obsPlatformKind && obsUaPlatformKind && obsPlatformKind !== obsUaPlatformKind) {
    osMismatch = true;
  }

  const checkRendererOsMismatch = (rendererStr, osKind) => {
    if (!rendererStr || !osKind) return false;
    const r = String(rendererStr).toLowerCase();
    if (osKind === 'linux' && (r.includes('direct3d') || r.includes('metal'))) return true;
    if (osKind === 'macos' && (r.includes('direct3d') || r.includes('d3d11'))) return true;
    if (osKind === 'windows' && r.includes('metal')) return true;
    return false;
  };

  const obsRenderer = obs.webglRenderer || obs.renderer || obs.unmaskedRenderer || obs.gpuRenderer || null;
  const expRenderer = exp.webglRenderer || null;
  const activeOsKind = expOsKind || obsPlatformKind || obsSecChPlatformKind || 'windows';

  if (checkRendererOsMismatch(obsRenderer || expRenderer, activeOsKind)) {
    osMismatch = true;
  }

  if (osMismatch) {
    violations.push('OS_PLATFORM_MISMATCH');
    details.osPlatformMismatch = {
      expected: expOsKind,
      observedPlatform: obs.platform,
      observedSecChPlatform: obs.secChUaPlatform,
      observedUa: obs.userAgent,
    };
  }

  // 3. SOFTWARE_RENDERER_DETECTED
  const renderersToCheck = [
    obs.webglRenderer,
    obs.renderer,
    obs.unmaskedRenderer,
    obs.gpuRenderer,
    obs.webglVendor,
    obs.unmaskedVendor,
    obs.vendor,
    exp.webglRenderer,
  ].filter(Boolean);

  let softwareDetected = false;
  let detectedSoftwareName = null;
  for (const r of renderersToCheck) {
    const match = String(r).match(SOFTWARE_RENDERER_REGEX);
    if (match) {
      softwareDetected = true;
      detectedSoftwareName = match[0];
      break;
    }
  }

  if (softwareDetected) {
    violations.push('SOFTWARE_RENDERER_DETECTED');
    details.softwareRenderer = { detected: detectedSoftwareName };
  }

  // 4. WORKER_REALM_DRIFT
  const workerObj = obs.worker || obs.workerRealm || obs.workerNavigator || null;
  let workerDrift = Boolean(obs.workerDrift || obs.workerRealmDrift);

  if (workerObj && typeof workerObj === 'object') {
    const mainUa = obs.userAgent || exp.userAgent;
    if (workerObj.userAgent && mainUa && workerObj.userAgent !== mainUa) {
      workerDrift = true;
      details.workerUaDrift = { main: mainUa, worker: workerObj.userAgent };
    }
    const mainPlat = obs.platform || exp.platform;
    if (workerObj.platform && mainPlat && workerObj.platform !== mainPlat) {
      workerDrift = true;
      details.workerPlatformDrift = { main: mainPlat, worker: workerObj.platform };
    }
    const mainCores = obs.hardwareConcurrency != null ? obs.hardwareConcurrency : exp.hardwareConcurrency;
    if (workerObj.hardwareConcurrency != null && mainCores != null && Number(workerObj.hardwareConcurrency) !== Number(mainCores)) {
      workerDrift = true;
      details.workerConcurrencyDrift = { main: mainCores, worker: workerObj.hardwareConcurrency };
    }
    const mainMem = obs.deviceMemory != null ? obs.deviceMemory : exp.deviceMemory;
    if (workerObj.deviceMemory != null && mainMem != null && Number(workerObj.deviceMemory) !== Number(mainMem)) {
      workerDrift = true;
      details.workerMemoryDrift = { main: mainMem, worker: workerObj.deviceMemory };
    }
    const mainTz = obs.timezone || exp.timezone;
    if (workerObj.timezone && mainTz && workerObj.timezone !== mainTz) {
      workerDrift = true;
      details.workerTimezoneDrift = { main: mainTz, worker: workerObj.timezone };
    }
    const mainGpu = obs.webglRenderer || exp.webglRenderer;
    if (workerObj.webglRenderer && mainGpu && workerObj.webglRenderer !== mainGpu) {
      workerDrift = true;
      details.workerWebglDrift = { main: mainGpu, worker: workerObj.webglRenderer };
    }
    if (workerObj.webglRenderer && SOFTWARE_RENDERER_REGEX.test(workerObj.webglRenderer)) {
      if (!violations.includes('SOFTWARE_RENDERER_DETECTED')) {
        violations.push('SOFTWARE_RENDERER_DETECTED');
        details.softwareRenderer = { detected: workerObj.webglRenderer, context: 'worker' };
      }
    }
  }

  if (workerDrift) {
    violations.push('WORKER_REALM_DRIFT');
  }

  // 5. TIMEZONE_GEO_MISMATCH
  const country = String(obs.proxyCountry || obs.country || exp.proxyCountry || exp.country || '').trim().toUpperCase();
  const obsTz = obs.timezone || obs.resolvedTimezone || null;
  const expTz = exp.timezone || null;

  let tzMismatch = false;
  if (country && COUNTRY_TIMEZONES[country]) {
    const validTzs = COUNTRY_TIMEZONES[country];
    if (obsTz && !validTzs.includes(obsTz)) {
      tzMismatch = true;
      details.timezoneGeoMismatch = { country, observedTimezone: obsTz, expectedTimezones: validTzs };
    }
    if (expTz && !validTzs.includes(expTz)) {
      tzMismatch = true;
      details.timezoneGeoMismatch = { country, expectedTimezone: expTz, validTimezones: validTzs };
    }
  }

  if (expTz && obsTz && expTz !== obsTz) {
    tzMismatch = true;
    details.timezoneMismatch = { expected: expTz, observed: obsTz };
  }

  if (tzMismatch) {
    violations.push('TIMEZONE_GEO_MISMATCH');
  }

  const uniqueViolations = Array.from(new Set(violations));
  const isCoherent = uniqueViolations.length === 0;

  return {
    coherent: isCoherent,
    ok: isCoherent,
    violations: uniqueViolations,
    issues: uniqueViolations,
    details,
  };
}

/**
 * Computes inter-dispatch jitter (ms) to prevent simultaneous millisecond bursts
 * on the same Google account profile.
 *
 * @param {string} profile
 * @param {number|null|undefined} lastDispatchAtMs
 * @param {number} [nowMs=Date.now()]
 * @param {number} [minGapMs=350]
 * @param {number} [maxJitterMs=550]
 * @param {{ randomFn?: () => number }} [options={}]
 * @returns {number} Delay in milliseconds before dispatching (0 if no wait needed)
 */
function computeAccountDispatchJitterMs(
  profile,
  lastDispatchAtMs,
  nowMs = Date.now(),
  minGapMs = 350,
  maxJitterMs = 550,
  options = {}
) {
  const lastAt = Number(lastDispatchAtMs);
  if (!Number.isFinite(lastAt) || lastAt <= 0) {
    return 0;
  }

  const currentMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const safeMinGap = Math.max(50, Number(minGapMs) || 350);
  const safeMaxJitter = Math.max(safeMinGap, Number(maxJitterMs) || 550);

  const elapsedMs = currentMs - lastAt;
  if (elapsedMs >= safeMinGap) {
    return 0;
  }

  const jitterSpread = Math.max(0, safeMaxJitter - safeMinGap);
  let unitRand;
  if (typeof options.randomFn === 'function') {
    unitRand = Math.max(0, Math.min(1, options.randomFn()));
  } else {
    const seedStr = `${String(profile || 'default')}:${lastAt}:${currentMs}`;
    const digest = crypto.createHash('md5').update(seedStr).digest();
    unitRand = digest.readUInt16BE(0) / 65535;
  }

  const extraJitter = Math.round(unitRand * jitterSpread);
  const requiredGap = safeMinGap - Math.max(0, elapsedMs);
  const futureOffset = elapsedMs < 0 ? Math.abs(elapsedMs) : 0;

  return futureOffset + requiredGap + extraJitter;
}

/**
 * Determines whether a worker's Chromium process should be recycled between jobs.
 * Never recycles while activeJobs > 0.
 *
 * @param {{ rssBytes?: number, uptimeMs?: number, activeJobs?: number, maxRssBytes?: number, maxUptimeMs?: number }} [params={}]
 * @returns {boolean}
 */
function shouldRecycleBrowserProcess({
  rssBytes = 0,
  uptimeMs = 0,
  activeJobs = 0,
  maxRssBytes = 1288490188, // 1.2 GiB
  maxUptimeMs = 43200000,   // 12 hours
} = {}) {
  const inflight = Number(activeJobs) || 0;
  if (inflight > 0) {
    return false;
  }

  const rss = Number(rssBytes) || 0;
  const uptime = Number(uptimeMs) || 0;
  const rssLimit = Number(maxRssBytes) > 0 ? Number(maxRssBytes) : 1288490188;
  const uptimeLimit = Number(maxUptimeMs) > 0 ? Number(maxUptimeMs) : 43200000;

  return rss > rssLimit || uptime > uptimeLimit;
}

module.exports = {
  // Primary Guard API
  deriveDeterministicFingerprint,
  computeAccountDispatchJitterMs,
  shouldRecycleBrowserProcess,

  // Geo-Coherent & Antidetect Audit Helpers
  resolveGeoCoherentTimezone,
  resolveGeoCoherentLocale,
  auditFingerprintCoherence,

  // Platform & Version Data
  CHROME_BUILDS,
  MODERN_CHROME_BUILDS,
  LEGACY_CHROME_BUILDS,
  VIEWPORTS,
  WEBGL_PROFILES,
  WIN32_WEBGL_PROFILES,
  DARWIN_WEBGL_PROFILES,
  LINUX_WEBGL_PROFILES,
  TIMEZONES,
  COUNTRY_TIMEZONES,
  COUNTRY_LOCALES,
  HARDWARE_CONCURRENCY_OPTIONS,
  DEVICE_MEMORY_OPTIONS,
};
