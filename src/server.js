'use strict';

/**
 * Standalone Seedance Dreamina API Server (Zero-Dependency Node 22+ HTTP Service).
 *
 * Exposes account pool management, Zero-CDP AliasMode Chromium 155 profile control,
 * pre-flight fingerprint auditing, and Seedance video generation endpoints backed by
 * private MV3 extension Direct-RPC.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { DreaminaBridgeSession } = require('./lib/dreamina-bridge-host');
const { loginDreaminaAccount } = require('./lib/dreamina-auth');
const { DreaminaDirectRpc, DreaminaRpcError } = require('./lib/dreamina-direct-rpc');
const { DreaminaCanvasCliDriver, resolveCanvasCliBinary } = require('./lib/dreamina-canvas-cli-driver');
const { isBlockedPrivateHost } = require('./lib/dreamina-uploader');
const { listSupportedModels, estimateGenerationCost, isUnlimitedEligible } = require('./lib/dreamina-pricing');
const { computeAccountDispatchJitterMs } = require('./lib/fingerprint-guard');
const { DreaminaJobLedger } = require('./lib/job-ledger');
const { StaticProxyPool } = require('./lib/proxy-pool');
const {
  decryptSecret,
  encryptSecret,
  loadOrCreateSecretsKey,
  maskProxyUrl,
  normalizeProxyHostPort,
  validateExternalProxyUrl,
} = require('./lib/secrets');
const { redact } = require('./lib/egress');

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MEDIA_BODY_BYTES = 64 * 1024 * 1024;
const COOLDOWN_RATE_LIMIT_BASE_MS = 30 * 60 * 1000;
const COOLDOWN_RATE_LIMIT_MAX_MS = 4 * 60 * 60 * 1000;
const COOLDOWN_RISK_CHALLENGE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MIN_JOB_GAP_MS = 35 * 1000;
const DEFAULT_MAX_JOB_GAP_MS = 65 * 1000;
const DEFAULT_INITIAL_POLL_DELAY_MS = 18 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 12 * 1000;
const DEFAULT_POLL_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_CREDIT_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_QUEUE_DEPTH = 25;
const DEFAULT_QUEUE_POLL_MS = 2000;

function parseOptionalBoolean(val) {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  const s = String(val).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return undefined;
}

function validateWebhookUrl(rawUrl, { allowPrivate = false } = {}) {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') return null;
  if (typeof rawUrl !== 'string') {
    throw Object.assign(new Error('webhookUrl must be an HTTP(S) URL string'), {
      code: 'INVALID_WEBHOOK_URL',
      statusCode: 400,
    });
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error('webhookUrl is not a valid URL'), {
      code: 'INVALID_WEBHOOK_URL',
      statusCode: 400,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('webhookUrl must use http:// or https://'), {
      code: 'INVALID_WEBHOOK_URL',
      statusCode: 400,
    });
  }
  if (!allowPrivate && isBlockedPrivateHost(parsed.hostname)) {
    throw Object.assign(new Error(`Refusing webhookUrl targeting private or loopback host: ${parsed.hostname}`), {
      code: 'INVALID_WEBHOOK_URL',
      statusCode: 400,
    });
  }
  return parsed.toString();
}

async function deliverWebhook(webhookUrl, payload, { fetchImpl = fetch, retryDelayMs = 1000, timeoutMs = 10000 } = {}) {
  if (!webhookUrl) return { ok: false, skipped: true };
  const body = JSON.stringify(payload);
  const maxAttempts = 2;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'seedance-dreamina-api/0.4.0',
          'X-Dreamina-Event': String(payload.event || 'job.updated'),
        },
        body,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (resp && resp.ok) {
        return { ok: true, status: resp.status, attempts: attempt };
      }
      const status = Number(resp?.status) || 0;
      lastError = new Error(`Webhook HTTP ${status}`);
      if (status >= 400 && status < 500) {
        return { ok: false, status, attempts: attempt, error: lastError.message };
      }
    } catch (err) {
      lastError = err;
    }
    if (attempt < maxAttempts && retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
  return { ok: false, attempts: maxAttempts, error: lastError ? redact(lastError.message) : 'Webhook delivery failed' };
}

/**
 * Loads key=value pairs from a local `.env` file without overriding existing process.env vars.
 */
function loadEnvFile(envPath = path.join(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return false;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!key || process.env[key] !== undefined) continue;
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
    return true;
  } catch {
    return false;
  }
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sanitizeAccountPublic(acc) {
  return {
    id: acc.id,
    ownerId: acc.ownerId || 'operator',
    backend: acc.backend || 'browser',
    cliProfile: acc.cliProfile || null,
    cliProjectId: acc.cliProjectId || null,
    email: acc.email || null,
    accountUid: acc.accountUid || null,
    proxyCountry: acc.proxyCountry || null,
    proxySource: acc.proxySource || (acc.proxy ? 'pool' : null),
    proxyHost: acc.proxy ? maskProxyUrl(acc.proxy) : null,
    hasProxy: Boolean(acc.proxy),
    hasCookies: Array.isArray(acc.cookies) && acc.cookies.length > 0,
    hasStoredPassword: Boolean(acc.encryptedPassword),
    creditsRemaining: Number(acc.creditsRemaining) || 0,
    maxConcurrency: Number(acc.maxConcurrency) || 1,
    status: acc.status || 'new',
    cooldownUntil: acc.cooldownUntil || null,
    lastError: acc.lastError || null,
    updatedAt: acc.updatedAt || null,
  };
}

function normalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed || null;
}

class DreaminaAccountStore {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.storePath = path.join(dataDir, 'accounts.json');
    this.secretsKey = options.secretsKey || loadOrCreateSecretsKey(dataDir);
    this.accounts = new Map();
    this.load();
  }

  _deserializeAccount(raw) {
    if (!raw || !raw.id) return null;
    const item = { ...raw };
    if (typeof item.proxy === 'string') {
      try {
        item.proxy = decryptSecret(item.proxy, this.secretsKey);
      } catch {
        item.proxy = null;
      }
    }
    if (typeof item.cookies === 'string') {
      try {
        const plain = decryptSecret(item.cookies, this.secretsKey);
        item.cookies = JSON.parse(plain);
      } catch {
        item.cookies = [];
      }
    }
    return item;
  }

  _serializeAccount(acc) {
    const out = { ...acc };
    if (out.proxy) {
      out.proxy = encryptSecret(out.proxy, this.secretsKey);
    }
    if (Array.isArray(out.cookies) && out.cookies.length > 0) {
      out.cookies = encryptSecret(JSON.stringify(out.cookies), this.secretsKey);
    }
    return out;
  }

  load() {
    this.accounts.clear();
    if (!fs.existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const decoded = this._deserializeAccount(item);
          if (decoded && decoded.id) {
            this.accounts.set(String(decoded.id), decoded);
          }
        }
      }
    } catch (err) {
      console.error('[SeedanceDreaminaAPI] Failed to load account store:', redact(err.message));
    }
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const serialized = Array.from(this.accounts.values()).map((acc) => this._serializeAccount(acc));
    const tmp = `${this.storePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(serialized, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.storePath);
    try {
      fs.chmodSync(this.storePath, 0o600);
    } catch {
      // Windows NTFS ignores POSIX chmod
    }
  }

  list() {
    return Array.from(this.accounts.values()).map(sanitizeAccountPublic);
  }

  get(id) {
    return this.accounts.get(String(id)) || null;
  }

  findDuplicate({ email = null, accountUid = null, excludeId = null } = {}) {
    const targetEmail = normalizeEmail(email);
    const targetUid = accountUid ? String(accountUid).trim() : null;
    for (const acc of this.accounts.values()) {
      if (excludeId && acc.id === excludeId) continue;
      const accEmail = normalizeEmail(acc.email);
      if (targetEmail && accEmail && accEmail === targetEmail) {
        return { field: 'email', account: acc };
      }
      if (targetUid && acc.accountUid && String(acc.accountUid).trim() === targetUid) {
        return { field: 'accountUid', account: acc };
      }
    }
    return null;
  }

  findByProxyHostPort(hostPort, { excludeId = null } = {}) {
    if (!hostPort) return null;
    const normalized = String(hostPort).trim().toLowerCase();
    for (const acc of this.accounts.values()) {
      if (excludeId && acc.id === excludeId) continue;
      if (normalizeProxyHostPort(acc.proxy) === normalized) {
        return acc;
      }
    }
    return null;
  }

  removeAccount(id) {
    const existed = this.accounts.delete(String(id));
    if (existed) {
      this.save();
    }
    return existed;
  }

  upsertMany(items) {
    if (!Array.isArray(items)) {
      throw Object.assign(new Error('accounts must be an array'), { statusCode: 400 });
    }
    let added = 0;
    let updated = 0;
    for (const raw of items) {
      if (!raw || !raw.id) continue;
      const id = String(raw.id).trim();
      const existing = this.accounts.get(id) || {};
      const next = {
        ...existing,
        id,
        ownerId: raw.ownerId ?? existing.ownerId ?? 'operator',
        backend: raw.backend ?? existing.backend ?? 'browser',
        cliProfile: raw.cliProfile ?? existing.cliProfile ?? null,
        cliProjectId: raw.cliProjectId ?? existing.cliProjectId ?? null,
        email: raw.email ?? existing.email ?? null,
        accountUid: raw.accountUid ?? existing.accountUid ?? null,
        proxy: raw.proxy ?? existing.proxy ?? null,
        proxyCountry: raw.proxyCountry ?? existing.proxyCountry ?? null,
        proxySource: raw.proxySource ?? existing.proxySource ?? (raw.proxy || existing.proxy ? 'pool' : null),
        encryptedPassword:
          raw.encryptedPassword !== undefined
            ? raw.encryptedPassword
            : raw.password
            ? encryptSecret(String(raw.password), this.secretsKey)
            : (existing.encryptedPassword ?? null),
        mwebOrigin: raw.mwebOrigin ?? existing.mwebOrigin ?? null,
        commerceOrigin: raw.commerceOrigin ?? existing.commerceOrigin ?? null,
        did: raw.did ?? existing.did ?? null,
        workspaceId: raw.workspaceId ?? existing.workspaceId ?? null,
        cookies: Array.isArray(raw.cookies) ? raw.cookies : (existing.cookies || []),
        creditsRemaining: Number.isFinite(Number(raw.creditsRemaining))
          ? Number(raw.creditsRemaining)
          : (existing.creditsRemaining ?? 0),
        maxConcurrency: Number.isFinite(Number(raw.maxConcurrency)) && Number(raw.maxConcurrency) > 0
          ? Number(raw.maxConcurrency)
          : (existing.maxConcurrency ?? 1),
        status: raw.status || existing.status || (raw.cookies?.length ? 'active' : 'new'),
        lastError: raw.lastError !== undefined ? raw.lastError : (existing.lastError ?? null),
        updatedAt: new Date().toISOString(),
      };
      if (this.accounts.has(id)) updated++;
      else added++;
      this.accounts.set(id, next);
    }
    this.save();
    return { added, updated, total: this.accounts.size };
  }

  updateAccount(id, patch) {
    const key = String(id);
    const existing = this.accounts.get(key);
    if (!existing) return null;
    const next = {
      ...existing,
      ...patch,
      id: existing.id,
      updatedAt: new Date().toISOString(),
    };
    this.accounts.set(key, next);
    this.save();
    return next;
  }

  acquireEligibleAccount(preferredId = null, busySet = new Set()) {
    const now = Date.now();
    const isEligible = (acc) => {
      if (!acc || busySet.has(acc.id)) return false;
      if (acc.status === 'auth_expired' || acc.status === 'banned' || acc.status === 'exhausted') return false;
      if (acc.cooldownUntil && Date.parse(acc.cooldownUntil) > now) return false;
      return true;
    };

    if (preferredId) {
      const hit = this.accounts.get(String(preferredId));
      return isEligible(hit) ? hit : null;
    }

    const candidates = Array.from(this.accounts.values()).filter(isEligible);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => (Number(b.creditsRemaining) || 0) - (Number(a.creditsRemaining) || 0));
    return candidates[0];
  }
}

function mapRpcErrorToHttp(err) {
  if (!(err instanceof DreaminaRpcError)) {
    return { status: Number(err?.statusCode) || 500, code: err?.code || 'INTERNAL_ERROR' };
  }
  switch (err.code) {
    case 'INVALID_PROMPT':
    case 'INVALID_PARAMETER':
    case 'UNSUPPORTED_REFERENCE_IMAGE':
    case 'MEDIA_UPLOAD_REQUIRED':
    case 'TOO_MANY_MATERIALS':
    case 'VIDEO_DURATION_EXCEEDED':
    case 'UNSUPPORTED_MODEL':
    case 'UNSUPPORTED_RESOLUTION':
    case 'UNLIMITED_NOT_ELIGIBLE':
      return { status: 400, code: err.code };
    case 'AUTH_EXPIRED':
      return { status: 401, code: err.code };
    case 'INSUFFICIENT_CREDITS':
      return { status: 402, code: err.code };
    case 'SAFETY_REJECTED':
      return { status: 422, code: err.code };
    case 'RATE_LIMITED':
    case 'ACCOUNT_PACE_LIMIT':
    case 'UNLIMITED_CONCURRENCY_EXCEEDED':
      return { status: 429, code: err.code };
    case 'ACCOUNT_BANNED':
    case 'RISK_CHALLENGE':
    case 'FINGERPRINT_AUDIT_FAILED':
    case 'VIP_MEMBERSHIP_REQUIRED':
      return { status: 403, code: err.code };
    case 'CLI_NOT_INSTALLED':
    case 'SHARK_REJECTED':
      return { status: 503, code: err.code };
    case 'NO_ELIGIBLE_ACCOUNT':
    case 'UNLIMITED_UNAVAILABLE':
      return { status: Number(err.statusCode) || 409, code: err.code };
    case 'POLL_TIMEOUT':
    case 'DOWNLOAD_TIMEOUT':
      return { status: 504, code: err.code };
    default:
      return { status: 502, code: err.code };
  }
}

function createApiServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DREAMINA_DATA_DIR || path.join(process.cwd(), 'data'));
  const mediaDir = path.join(dataDir, 'media');
  const apiKey = options.apiKey !== undefined ? options.apiKey : (process.env.DREAMINA_API_KEY || '');
  const secretsKey = loadOrCreateSecretsKey(dataDir, options.secretsKey !== undefined ? options.secretsKey : process.env.DREAMINA_SECRETS_KEY);
  const store = new DreaminaAccountStore(dataDir, { secretsKey });
  const proxyPool = options.proxyPool || new StaticProxyPool(dataDir);
  proxyPool.syncBindings(Array.from(store.accounts.values()));
  const defaultMaxConcurrency =
    Number(options.defaultMaxConcurrency) > 0
      ? Number(options.defaultMaxConcurrency)
      : Number(process.env.DREAMINA_DEFAULT_MAX_CONCURRENCY) > 0
      ? Number(process.env.DREAMINA_DEFAULT_MAX_CONCURRENCY)
      : 1;
  const maxJobsPerHour =
    options.maxJobsPerHour !== undefined
      ? Number(options.maxJobsPerHour)
      : process.env.DREAMINA_MAX_JOBS_PER_HOUR !== undefined
      ? Number(process.env.DREAMINA_MAX_JOBS_PER_HOUR)
      : 12;
  const maxJobsPerDay =
    options.maxJobsPerDay !== undefined
      ? Number(options.maxJobsPerDay)
      : process.env.DREAMINA_MAX_JOBS_PER_DAY !== undefined
      ? Number(process.env.DREAMINA_MAX_JOBS_PER_DAY)
      : 60;
  const minJobGapMs =
    options.minJobGapMs !== undefined
      ? Math.max(0, Number(options.minJobGapMs) || 0)
      : process.env.DREAMINA_MIN_JOB_GAP_MS !== undefined
      ? Math.max(0, Number(process.env.DREAMINA_MIN_JOB_GAP_MS) || 0)
      : DEFAULT_MIN_JOB_GAP_MS;
  const maxJobGapMs =
    options.maxJobGapMs !== undefined
      ? Math.max(minJobGapMs, Number(options.maxJobGapMs) || minJobGapMs)
      : process.env.DREAMINA_MAX_JOB_GAP_MS !== undefined
      ? Math.max(minJobGapMs, Number(process.env.DREAMINA_MAX_JOB_GAP_MS) || minJobGapMs)
      : Math.max(minJobGapMs, DEFAULT_MAX_JOB_GAP_MS);
  const defaultPollIntervalMs =
    options.pollIntervalMs !== undefined
      ? Math.max(5, Number(options.pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS)
      : Number(process.env.DREAMINA_POLL_INTERVAL_MS) > 0
      ? Number(process.env.DREAMINA_POLL_INTERVAL_MS)
      : DEFAULT_POLL_INTERVAL_MS;
  const defaultInitialPollDelayMs =
    options.initialPollDelayMs !== undefined
      ? Math.max(0, Number(options.initialPollDelayMs) || 0)
      : process.env.DREAMINA_INITIAL_POLL_DELAY_MS !== undefined
      ? Math.max(0, Number(process.env.DREAMINA_INITIAL_POLL_DELAY_MS) || 0)
      : DEFAULT_INITIAL_POLL_DELAY_MS;
  const defaultPollTimeoutMs =
    options.pollTimeoutMs !== undefined
      ? Math.max(1000, Number(options.pollTimeoutMs) || DEFAULT_POLL_TIMEOUT_MS)
      : Number(process.env.DREAMINA_POLL_TIMEOUT_MS) > 0
      ? Number(process.env.DREAMINA_POLL_TIMEOUT_MS)
      : DEFAULT_POLL_TIMEOUT_MS;
  const recoveryThrottleMs =
    options.recoveryThrottleMs !== undefined ? Math.max(0, Number(options.recoveryThrottleMs) || 0) : 30000;
  const creditRefreshIntervalMs =
    options.creditRefreshIntervalMs !== undefined
      ? Math.max(0, Number(options.creditRefreshIntervalMs) || 0)
      : DEFAULT_CREDIT_REFRESH_INTERVAL_MS;
  const maxQueueDepth =
    options.maxQueueDepth !== undefined
      ? Math.max(0, Number(options.maxQueueDepth) || 0)
      : process.env.DREAMINA_MAX_QUEUE_DEPTH !== undefined
      ? Math.max(0, Number(process.env.DREAMINA_MAX_QUEUE_DEPTH) || 0)
      : DEFAULT_MAX_QUEUE_DEPTH;
  const queuePollMs =
    options.queuePollMs !== undefined
      ? Math.max(15, Number(options.queuePollMs) || DEFAULT_QUEUE_POLL_MS)
      : DEFAULT_QUEUE_POLL_MS;
  const allowPrivateWebhooks = Boolean(options.allowPrivateWebhooks);
  const autoUnlimited =
    options.autoUnlimited !== undefined
      ? Boolean(options.autoUnlimited)
      : process.env.DREAMINA_AUTO_UNLIMITED !== 'false';
  const unlimitedCooldownMs =
    options.unlimitedCooldownMs !== undefined
      ? Math.max(0, Number(options.unlimitedCooldownMs) || 0)
      : 15 * 60 * 1000;
  const webhookRetryDelayMs =
    options.webhookRetryDelayMs !== undefined ? Math.max(0, Number(options.webhookRetryDelayMs) || 0) : 1000;
  const webhookFetch = typeof options.webhookFetch === 'function' ? options.webhookFetch : fetch;
  const defaultBackend =
    String(options.backend || process.env.DREAMINA_BACKEND || 'browser').trim().toLowerCase() === 'canvas-cli'
      ? 'canvas-cli'
      : 'browser';
  const cliBinaryPath = options.cliBinaryPath || process.env.DREAMINA_CANVAS_BIN || '';
  const cliExecFn = typeof options.cliExecFn === 'function' ? options.cliExecFn : undefined;

  function resolveAccountBackend(account) {
    if (account?.backend === 'canvas-cli') return 'canvas-cli';
    if (account?.backend === 'browser') return 'browser';
    return defaultBackend;
  }

  function buildCanvasCliDriver(opts = {}) {
    return new DreaminaCanvasCliDriver({
      binaryPath: cliBinaryPath,
      execFn: cliExecFn,
      profile: opts.profile || process.env.DREAMINA_CLI_PROFILE || 'default',
      projectId: opts.projectId || null,
      proxyUrl: opts.proxyUrl || null,
      stateDir: opts.stateDir || path.join(dataDir, 'canvas-cli-state'),
    });
  }

  const jobLedger = new DreaminaJobLedger(dataDir, {
    defaultMaxConcurrency,
    maxJobsPerHour,
    maxJobsPerDay,
  });
  const activeSessions = new Map();
  const inFlightOpens = new Map();
  const connectingEmails = new Set();
  const auditedSessions = new Set();
  const lastDispatchAt = new Map();
  const lastCreditRefreshAt = new Map();
  const unlimitedUnavailableUntil = new Map();
  const backgroundTasks = new Set();

  function markUnlimitedUnavailable(accountId, model, resolution) {
    if (unlimitedCooldownMs <= 0) return;
    unlimitedUnavailableUntil.set(`${accountId}:${model}:${resolution}`, Date.now() + unlimitedCooldownMs);
  }

  function isUnlimitedCooledDown(accountId, model, resolution) {
    const until = unlimitedUnavailableUntil.get(`${accountId}:${model}:${resolution}`);
    if (!until) return false;
    if (Date.now() >= until) {
      unlimitedUnavailableUntil.delete(`${accountId}:${model}:${resolution}`);
      return false;
    }
    return true;
  }
  const recoveringJobIds = new Set();
  const lastRecoveryAttemptAt = new Map();
  const pendingQueue = [];
  let queueTimer = null;
  let pumpingQueue = false;
  let closed = false;
  const loginFn = typeof options.loginFn === 'function' ? options.loginFn : loginDreaminaAccount;

  function trackBackground(promise) {
    backgroundTasks.add(promise);
    promise.finally(() => backgroundTasks.delete(promise));
    return promise;
  }

  function dispatchWebhookAsync(webhookUrl, event, job, extra = {}) {
    if (!webhookUrl) return;
    const payload = {
      event,
      timestamp: new Date().toISOString(),
      jobId: job.jobId,
      accountId: job.accountId || null,
      status: job.status,
      model: job.model,
      resolution: job.resolution,
      durationSec: job.durationSec,
      aspectRatio: job.aspectRatio,
      submitId: job.submitId || null,
      videoUrl: job.videoUrl || null,
      coverUrl: job.coverUrl || null,
      mediaUrl: job.mediaUrl || null,
      sizeBytes: job.sizeBytes || null,
      enableUnlimited: Boolean(job.enableUnlimited),
      estimatedCredits: job.estimatedCredits ?? null,
      creditsSpent: job.creditsSpent ?? null,
      errorCode: job.errorCode || null,
      error: job.error || null,
      ...extra,
    };
    trackBackground(
      deliverWebhook(webhookUrl, payload, {
        fetchImpl: webhookFetch,
        retryDelayMs: webhookRetryDelayMs,
      }).catch(() => {})
    );
  }

  function isAuthorized(req) {
    if (!apiKey) return true;
    const auth = String(req.headers.authorization || '');
    return auth === `Bearer ${apiKey}`;
  }

  async function getOrOpenSession(account, opts = {}) {
    if (resolveAccountBackend(account) === 'canvas-cli' && typeof options.sessionFactory !== 'function') {
      return { kind: 'canvas-cli', async close() {} };
    }
    const existing = activeSessions.get(account.id);
    if (existing) return existing;

    const pendingOpen = inFlightOpens.get(account.id);
    if (pendingOpen) return pendingOpen;

    const openPromise = (async () => {
      let session = null;
      try {
        if (typeof options.sessionFactory === 'function') {
          session = await options.sessionFactory(account, opts);
        } else {
          const defaultHeadless =
            process.env.DREAMINA_HEADLESS === 'true'
              ? true
              : process.env.DREAMINA_HEADLESS === 'false'
              ? false
              : process.platform === 'win32' || process.platform === 'darwin'
              ? false
              : Boolean(process.env.DISPLAY)
              ? false
              : true;
          session = new DreaminaBridgeSession({
            profileId: account.id,
            userDataDir: path.join(dataDir, 'dreamina-profiles', account.id),
            proxy: account.proxy || null,
            proxyCountry: account.proxyCountry || undefined,
            headless: opts.headed ? false : defaultHeadless,
            captureEnabled: Boolean(opts.captureEnabled),
          });
          await session.start({ skipProxyPreflight: Boolean(opts.skipProxyPreflight || !account.proxy) });
          if (Array.isArray(account.cookies) && account.cookies.length > 0) {
            const existingCookies =
              typeof session.getCookies === 'function'
                ? await session.getCookies('capcut.com').catch(() => [])
                : [];
            const profileHasSession = existingCookies.some(
              (c) => c && (c.name === 'sessionid' || c.name === 'sessionid_ss') && c.hasValue !== false
            );
            if (!profileHasSession) {
              await session.seedCookies(account.cookies);
            }
          }
        }

        if (!auditedSessions.has(account.id) && typeof session.probeFingerprintAndAudit === 'function') {
          const nav = await session.navigateOrOpen(
            'https://dreamina.capcut.com/ai-tool/generate',
            'https://dreamina.capcut.com/*'
          );
          const audit = await session.probeFingerprintAndAudit(nav.tabId);
          if (!audit.passed) {
            throw new DreaminaRpcError(
              'FINGERPRINT_AUDIT_FAILED',
              `Pre-flight fingerprint audit failed for ${account.id}: ${audit.violations.join(', ')}`
            );
          }
          auditedSessions.add(account.id);
        }

        activeSessions.set(account.id, session);
        return session;
      } catch (err) {
        if (session && typeof session.close === 'function') {
          await session.close().catch(() => {});
        }
        throw err;
      } finally {
        inFlightOpens.delete(account.id);
      }
    })();

    inFlightOpens.set(account.id, openPromise);
    return openPromise;
  }

  function buildRpc(account, session) {
    if (typeof options.rpcFactory === 'function') {
      return options.rpcFactory(account, session);
    }
    if (resolveAccountBackend(account) === 'canvas-cli') {
      return buildCanvasCliDriver({
        profile: account.cliProfile || 'default',
        projectId: account.cliProjectId || null,
        proxyUrl: account.proxy || null,
      });
    }
    return new DreaminaDirectRpc({
      session,
      region: account.proxyCountry || undefined,
      mwebOrigin: account.mwebOrigin || undefined,
      commerceOrigin: account.commerceOrigin || undefined,
      did: account.did || undefined,
      workspaceId: account.workspaceId || undefined,
      proxyUrl: account.proxy || null,
    });
  }

  function persistRpcMetadata(accountId, rpc) {
    if (!rpc || !accountId) return;
    const acc = store.get(accountId);
    if (!acc) return;
    const patch = {};
    if (rpc.workspaceId && rpc.workspaceId !== acc.workspaceId) patch.workspaceId = rpc.workspaceId;
    if (rpc.projectId && rpc.projectId !== acc.cliProjectId) patch.cliProjectId = rpc.projectId;
    if (rpc.did && rpc.did !== acc.did) patch.did = rpc.did;
    if (rpc.mwebOrigin && rpc.mwebOrigin !== acc.mwebOrigin) patch.mwebOrigin = rpc.mwebOrigin;
    if (rpc.commerceOrigin && rpc.commerceOrigin !== acc.commerceOrigin) patch.commerceOrigin = rpc.commerceOrigin;
    if (Object.keys(patch).length > 0) {
      store.updateAccount(accountId, patch);
    }
  }

  function closeSessionQuietly(accountId) {
    const opened = activeSessions.get(accountId);
    if (opened && typeof opened.close === 'function') {
      opened.close().catch(() => {});
    }
    activeSessions.delete(accountId);
    auditedSessions.delete(accountId);
  }

  function handleRpcFailure(accountId, err) {
    if (err instanceof DreaminaRpcError) {
      if (err.code === 'ACCOUNT_BANNED') {
        store.updateAccount(accountId, { status: 'banned', lastError: err.code });
        closeSessionQuietly(accountId);
      } else if (err.code === 'AUTH_EXPIRED') {
        store.updateAccount(accountId, { status: 'auth_expired', lastError: err.code });
      } else if (err.code === 'INSUFFICIENT_CREDITS') {
        store.updateAccount(accountId, { status: 'exhausted', creditsRemaining: 0, lastError: err.code });
      } else if (err.code === 'RATE_LIMITED') {
        const cur = store.get(accountId);
        const hits = Math.min(4, (Number(cur?.rateLimitHits) || 0) + 1);
        const backoffMs = Math.min(COOLDOWN_RATE_LIMIT_MAX_MS, COOLDOWN_RATE_LIMIT_BASE_MS * Math.pow(2, hits - 1));
        store.updateAccount(accountId, {
          cooldownUntil: new Date(Date.now() + backoffMs).toISOString(),
          rateLimitHits: hits,
          lastError: err.code,
        });
      } else if (err.code === 'RISK_CHALLENGE') {
        store.updateAccount(accountId, {
          status: 'risk_challenged',
          cooldownUntil: new Date(Date.now() + COOLDOWN_RISK_CHALLENGE_MS).toISOString(),
          lastError: err.code,
        });
        closeSessionQuietly(accountId);
      }
    }
  }

  async function refreshAccountCredits(account) {
    const session = await getOrOpenSession(account, {
      skipProxyPreflight: !account.proxy,
    });
    const rpc = buildRpc(account, session);
    const credits = await rpc.getCredits();
    persistRpcMetadata(account.id, rpc);
    lastCreditRefreshAt.set(account.id, Date.now());
    store.updateAccount(account.id, {
      creditsRemaining: credits.totalCredits,
      status: credits.totalCredits > 0 ? 'active' : 'exhausted',
      rateLimitHits: 0,
      lastError: null,
    });
    const cap = jobLedger.inspectAccountCapacity({
      ...account,
      creditsRemaining: credits.totalCredits,
    });
    return {
      accountId: account.id,
      vipCredit: credits.vipCredit,
      giftCredit: credits.giftCredit,
      purchaseCredit: credits.purchaseCredit,
      totalCredits: credits.totalCredits,
      reservedCredits: cap.reservedCredits,
      availableCredits: cap.availableCredits,
      vipLevel: credits.vipLevel,
    };
  }

  function buildSupplySummary(filters = {}) {
    const allowedSet = Array.isArray(filters.accountIds) ? new Set(filters.accountIds.map(String)) : null;
    const ownerFilter = filters.ownerId ? String(filters.ownerId).trim() : null;
    const rawAccounts = Array.from(store.accounts.values()).filter((acc) => {
      if (allowedSet && !allowedSet.has(String(acc.id))) return false;
      if (ownerFilter && String(acc.ownerId || 'operator') !== ownerFilter) return false;
      return true;
    });
    const now = Date.now();
    let totalCredits = 0;
    let reservedCredits = 0;
    let availableCredits = 0;
    let totalSlots = 0;
    let activeJobsCount = 0;
    let eligibleAccounts = 0;

    const accounts = rawAccounts.map((acc) => {
      const cap = jobLedger.inspectAccountCapacity(acc);
      const activeJobIds = jobLedger.getActiveJobs(acc.id).map((j) => j.jobId);
      const healthy =
        acc.status !== 'auth_expired' &&
        acc.status !== 'banned' &&
        acc.status !== 'exhausted' &&
        acc.status !== 'risk_challenged' &&
        (!acc.cooldownUntil || Date.parse(acc.cooldownUntil) <= now);
      if (healthy && cap.freeSlots > 0 && cap.availableCredits > 0) {
        eligibleAccounts++;
      }
      totalCredits += cap.totalCredits;
      reservedCredits += cap.reservedCredits;
      availableCredits += cap.availableCredits;
      totalSlots += cap.maxConcurrency;
      activeJobsCount += cap.activeCount;
      return {
        ...sanitizeAccountPublic(acc),
        activeCount: cap.activeCount,
        freeSlots: cap.freeSlots,
        reservedCredits: cap.reservedCredits,
        availableCredits: cap.availableCredits,
        activeJobIds,
      };
    });

    const poolStatus = proxyPool.getStatus();
    return {
      totalAccounts: rawAccounts.length,
      eligibleAccounts,
      activeSessions: activeSessions.size,
      totalCredits,
      reservedCredits,
      availableCredits,
      totalSlots,
      activeJobs: activeJobsCount,
      queuedJobs: pendingQueue.length,
      maxQueueDepth,
      freeSlots: Math.max(0, totalSlots - activeJobsCount),
      proxies: {
        total: poolStatus.total,
        bound: poolStatus.bound,
        free: poolStatus.free,
      },
      accounts,
    };
  }

  async function finalizeJobExecution({ account, rpc, job, pollParams, download, creditsBefore, webhookUrl = null }) {
    try {
      const result = await rpc.pollTask({
        submitId: pollParams.submitId,
        historyRecordId: pollParams.historyRecordId,
        timeoutMs: Number(pollParams.timeoutMs) || defaultPollTimeoutMs,
        pollIntervalMs: Number(pollParams.pollIntervalMs) || defaultPollIntervalMs,
        initialDelayMs:
          pollParams.initialDelayMs !== undefined ? Number(pollParams.initialDelayMs) : defaultInitialPollDelayMs,
      });

      let mediaUrl = null;
      let bytes = result.sizeBytes || null;
      if (download !== false && result.videoUrl) {
        const filename = `${pollParams.submitId}.mp4`;
        const destPath = path.join(mediaDir, filename);
        const dl = await rpc.downloadVideo(result.videoUrl, destPath, account.proxy || null);
        mediaUrl = `/v1/media/${filename}`;
        bytes = dl.bytes;
      }

      // Avoid hammering /commerce/v1/benefits/user_credit after every single video:
      // only poll live credit balance when creditRefreshIntervalMs has elapsed,
      // except for unlimited jobs where we always refresh live credits to verify real spend.
      let creditsAfter = Math.max(0, creditsBefore - (Number(job.estimatedCredits) || 0));
      let creditsSpent = Number(job.estimatedCredits) || 0;
      const lastRef = lastCreditRefreshAt.get(account.id) || 0;
      const shouldRefreshLive =
        typeof rpc.getCredits === 'function' &&
        (Boolean(job.enableUnlimited) || creditRefreshIntervalMs === 0 || Date.now() - lastRef >= creditRefreshIntervalMs);

      if (shouldRefreshLive) {
        try {
          const fresh = await rpc.getCredits();
          lastCreditRefreshAt.set(account.id, Date.now());
          creditsAfter = fresh.totalCredits;
          const delta = creditsBefore - creditsAfter;
          if (Number.isFinite(delta) && delta >= 0) {
            creditsSpent = delta;
          }
        } catch {
          // Keep estimated deduction on transient credit-check failure
        }
      }

      const nextAccountStatus =
        creditsAfter > 0
          ? 'active'
          : job.enableUnlimited && creditsAfter === creditsBefore && account.status !== 'exhausted'
          ? (account.status || 'active')
          : 'exhausted';

      store.updateAccount(account.id, {
        creditsRemaining: creditsAfter,
        status: nextAccountStatus,
        rateLimitHits: 0,
        lastError: null,
      });
      // Record completion timestamp so the passive human gap waits after job finish too
      lastDispatchAt.set(account.id, Date.now());

      const updatedJob = jobLedger.updateJob(job.jobId, {
        status: 'completed',
        videoUrl: result.videoUrl,
        coverUrl: result.coverUrl || null,
        videoId: result.videoId || null,
        mediaUrl,
        sizeBytes: bytes,
        creditsSpent,
        errorCode: null,
        error: null,
      });
      dispatchWebhookAsync(webhookUrl, 'job.completed', updatedJob, { creditsRemainingAfter: creditsAfter });
      return { job: updatedJob, creditsAfter };
    } catch (err) {
      handleRpcFailure(account.id, err);
      const failedJob = jobLedger.updateJob(job.jobId, {
        status: 'failed',
        errorCode: err.code || 'GENERATION_FAILED',
        error: redact(err.message || String(err)),
      });
      dispatchWebhookAsync(webhookUrl, 'job.failed', failedJob || job);
      throw err;
    } finally {
      scheduleQueuePump(0);
    }
  }

  function triggerBackgroundJobRecovery(job, { timeoutMs = 60000 } = {}) {
    if (!job || !job.submitId || !job.accountId) return false;
    if (recoveringJobIds.has(job.jobId)) return false;
    const account = store.get(job.accountId);
    if (!account) return false;
    recoveringJobIds.add(job.jobId);
    lastRecoveryAttemptAt.set(job.jobId, Date.now());
    const p = (async () => {
      const session = await getOrOpenSession(account, { skipProxyPreflight: !account.proxy });
      const rpc = buildRpc(account, session);
      await finalizeJobExecution({
        account,
        rpc,
        job,
        pollParams: {
          submitId: job.submitId,
          historyRecordId: job.historyRecordId,
          initialDelayMs: 0,
          timeoutMs,
        },
        download: true,
        creditsBefore: Number(account.creditsRemaining) || 0,
      });
    })()
      .catch(() => {})
      .finally(() => {
        recoveringJobIds.delete(job.jobId);
      });
    trackBackground(p);
    return true;
  }

  async function waitPassiveHumanGap(accountId) {
    if (minJobGapMs > 0) {
      const jitterMs = computeAccountDispatchJitterMs(
        accountId,
        lastDispatchAt.get(accountId),
        Date.now(),
        minJobGapMs,
        maxJobGapMs
      );
      if (jitterMs > 0) {
        await new Promise((r) => setTimeout(r, jitterMs));
      }
    }
    lastDispatchAt.set(accountId, Date.now());
  }

  function scheduleQueuePump(delayMs = queuePollMs) {
    if (closed || pendingQueue.length === 0) return;
    if (queueTimer) {
      if (delayMs > 0) return;
      clearTimeout(queueTimer);
      queueTimer = null;
    }
    queueTimer = setTimeout(() => {
      queueTimer = null;
      pumpQueue().catch(() => {});
    }, Math.max(0, delayMs));
    if (typeof queueTimer.unref === 'function') {
      queueTimer.unref();
    }
  }

  async function runQueuedJob(lease, item) {
    const { account, job } = lease;
    const creditsBefore = Number(account.creditsRemaining) || 0;
    try {
      await waitPassiveHumanGap(account.id);
      if (closed) return;
      const session = await getOrOpenSession(account, {
        headed: Boolean(item.headed),
        skipProxyPreflight: Boolean(item.skipProxyPreflight || !account.proxy),
      });
      const rpc = buildRpc(account, session);
      let effectiveEnableUnlimited = Boolean(item.submitParams?.enableUnlimited);
      let effectiveEstimatedCredits = Number(item.leaseParams?.estimatedCredits) || 0;
      let submitted;
      try {
        submitted = await rpc.submitVideoGeneration(item.submitParams);
      } catch (submitErr) {
        if (submitErr instanceof DreaminaRpcError && submitErr.code === 'UNLIMITED_UNAVAILABLE') {
          markUnlimitedUnavailable(account.id, item.submitParams.model, item.submitParams.resolution);
        }
        if (
          submitErr instanceof DreaminaRpcError &&
          submitErr.code === 'UNLIMITED_UNAVAILABLE' &&
          effectiveEnableUnlimited &&
          item.allowPaidFallback &&
          Number(item.paidCreditsRequired) > 0
        ) {
          const capNow = jobLedger.inspectAccountCapacity(store.get(account.id) || account);
          if (capNow.availableCredits >= item.paidCreditsRequired) {
            effectiveEnableUnlimited = false;
            effectiveEstimatedCredits = item.paidCreditsRequired;
            jobLedger.updateJob(job.jobId, {
              enableUnlimited: false,
              estimatedCredits: item.paidCreditsRequired,
            });
            submitted = await rpc.submitVideoGeneration({
              ...item.submitParams,
              enableUnlimited: false,
            });
          } else {
            throw submitErr;
          }
        } else {
          throw submitErr;
        }
      }
      persistRpcMetadata(account.id, rpc);

      const runningJob = jobLedger.updateJob(job.jobId, {
        status: 'running',
        enableUnlimited: effectiveEnableUnlimited,
        estimatedCredits: effectiveEstimatedCredits,
        submitId: submitted.submitId,
        taskId: submitted.taskId,
        historyRecordId: submitted.historyRecordId,
      });

      await finalizeJobExecution({
        account,
        rpc,
        job: runningJob,
        pollParams: {
          submitId: submitted.submitId,
          historyRecordId: submitted.historyRecordId,
          timeoutMs: item.pollOptions.timeoutMs,
          pollIntervalMs: item.pollOptions.pollIntervalMs,
        },
        download: item.download,
        creditsBefore,
        webhookUrl: item.webhookUrl,
      });
    } catch (err) {
      handleRpcFailure(account.id, err);
      const cur = jobLedger.getJob(job.jobId);
      if (!cur || cur.status !== 'failed') {
        const failedJob = jobLedger.updateJob(job.jobId, {
          status: 'failed',
          errorCode: err.code || 'SUBMISSION_FAILED',
          error: redact(err.message || String(err)),
        });
        dispatchWebhookAsync(item.webhookUrl, 'job.failed', failedJob || job);
      }
    } finally {
      scheduleQueuePump(0);
    }
  }

  async function pumpQueue() {
    if (closed || pumpingQueue || pendingQueue.length === 0) return;
    pumpingQueue = true;
    try {
      while (!closed && pendingQueue.length > 0) {
        const head = pendingQueue[0];
        let lease;
        try {
          lease = jobLedger.acquireAccountAndCreateJob(Array.from(store.accounts.values()), {
            ...head.leaseParams,
            existingJobId: head.jobId,
          });
        } catch (leaseErr) {
          if (leaseErr.reason === 'SLOTS_BUSY' || leaseErr.reason === 'ACCOUNT_PACE_LIMIT') {
            break;
          }
          // Permanent failure (e.g., all accounts exhausted/banned) -> fail this queued job cleanly
          pendingQueue.shift();
          const failedJob = jobLedger.updateJob(head.jobId, {
            status: 'failed',
            errorCode: leaseErr.code || 'NO_ELIGIBLE_ACCOUNT',
            error: redact(leaseErr.message || 'No eligible account available'),
          });
          dispatchWebhookAsync(head.webhookUrl, 'job.failed', failedJob || { jobId: head.jobId, status: 'failed' });
          continue;
        }
        pendingQueue.shift();
        trackBackground(runQueuedJob(lease, head).catch(() => {}));
      }
    } finally {
      pumpingQueue = false;
      if (!closed && pendingQueue.length > 0) {
        scheduleQueuePump(queuePollMs);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        const summary = buildSupplySummary();
        sendJson(res, 200, {
          ok: true,
          service: 'seedance-dreamina-api',
          zeroCdp: true,
          defaultBackend,
          autoUnlimited,
          activeSessions: activeSessions.size,
          activeJobs: summary.activeJobs,
          queuedJobs: summary.queuedJobs,
          totalAccounts: summary.totalAccounts,
          eligibleAccounts: summary.eligibleAccounts,
          availableCredits: summary.availableCredits,
        });
        return;
      }

      if (!isAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }

      const parseScopeFilters = () => {
        const ownerId = reqUrl.searchParams.get('ownerId') || null;
        const accountIds = reqUrl.searchParams.has('accountIds')
          ? String(reqUrl.searchParams.get('accountIds') || '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : null;
        return { ownerId, accountIds };
      };

      if (req.method === 'GET' && pathname === '/v1/status') {
        sendJson(res, 200, { ok: true, ...buildSupplySummary(parseScopeFilters()) });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/supply/summary') {
        sendJson(res, 200, { ok: true, ...buildSupplySummary(parseScopeFilters()) });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/proxies') {
        sendJson(res, 200, { ok: true, ...proxyPool.getStatus() });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/models') {
        sendJson(res, 200, { ok: true, models: listSupportedModels() });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/cli/status') {
        const profile = reqUrl.searchParams.get('profile') || process.env.DREAMINA_CLI_PROFILE || 'default';
        const bin = cliExecFn
          ? { found: true, path: cliBinaryPath || 'dreamina-canvas', installHint: '' }
          : resolveCanvasCliBinary(cliBinaryPath);
        if (!bin.found) {
          sendJson(res, 200, {
            ok: true,
            installed: false,
            binaryPath: bin.path,
            installHint: bin.installHint,
            profile,
            loggedIn: false,
          });
          return;
        }
        const driver = buildCanvasCliDriver({ profile });
        const [version, auth] = await Promise.all([
          driver.getVersion().catch(() => null),
          driver.getAuthStatus().catch((err) => ({ loggedIn: false, error: redact(err.message) })),
        ]);
        let credits = null;
        let videoModels = null;
        if (auth?.loggedIn) {
          credits = await driver.getCredits().catch(() => null);
          if (reqUrl.searchParams.get('models') === 'true') {
            videoModels = await driver.listModels({ type: 'video' }).catch(() => null);
          }
        }
        sendJson(res, 200, {
          ok: true,
          installed: true,
          binaryPath: bin.path,
          version: version?.version || null,
          profile,
          loggedIn: Boolean(auth?.loggedIn),
          auth,
          credits,
          ...(videoModels ? { videoModels } : {}),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/cli/auth/login') {
        const body = await readJsonBody(req);
        const profile = String(body.profile || process.env.DREAMINA_CLI_PROFILE || 'default').trim() || 'default';
        const driver = buildCanvasCliDriver({ profile, proxyUrl: body.proxyUrl || null });
        try {
          const login = await driver.startAuthLogin({
            noBrowser: body.noBrowser !== false,
            force: Boolean(body.force),
          });
          sendJson(res, 200, { ok: true, profile, ...login });
        } catch (err) {
          const mapped = mapRpcErrorToHttp(err);
          sendJson(res, mapped.status, { ok: false, code: mapped.code, error: redact(err.message || String(err)) });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/cli/auth/wait') {
        const body = await readJsonBody(req);
        const profile = String(body.profile || process.env.DREAMINA_CLI_PROFILE || 'default').trim() || 'default';
        const deviceCode = String(body.deviceCode || '').trim();
        if (!deviceCode) {
          sendJson(res, 400, { ok: false, code: 'INVALID_PROMPT', error: 'deviceCode is required' });
          return;
        }
        const driver = buildCanvasCliDriver({ profile, proxyUrl: body.proxyUrl || null });
        try {
          const waited = await driver.waitAuthLogin({
            deviceCode,
            timeout: String(body.timeout || '5m'),
          });
          let account = null;
          if (body.registerAccount !== false) {
            const credits = await driver.getCredits().catch(() => ({ totalCredits: 0, displayName: null, vipLevel: null }));
            const projectId = await driver.ensureProjectId().catch(() => null);
            const accountId = String(body.accountId || `dreamina_cli_${profile}`).trim();
            store.upsertMany([
              {
                id: accountId,
                ownerId: String(body.ownerId || 'operator'),
                backend: 'canvas-cli',
                cliProfile: profile,
                cliProjectId: projectId,
                proxy: body.proxyUrl || null,
                proxyCountry: body.proxyCountry || 'US',
                creditsRemaining: credits.totalCredits,
                maxConcurrency: 1,
                status: credits.totalCredits > 0 ? 'active' : 'exhausted',
                lastError: null,
              },
            ]);
            account = sanitizeAccountPublic(store.get(accountId));
          }
          sendJson(res, 200, { ok: true, profile, auth: waited, account });
        } catch (err) {
          const mapped = mapRpcErrorToHttp(err);
          sendJson(res, mapped.status, { ok: false, code: mapped.code, error: redact(err.message || String(err)) });
        }
        return;
      }

      if ((req.method === 'GET' || req.method === 'POST') && pathname === '/v1/models/estimate') {
        const params =
          req.method === 'POST'
            ? await readJsonBody(req)
            : {
                model: reqUrl.searchParams.get('model') || 'seedance-2.5',
                resolution: reqUrl.searchParams.get('resolution') || '480p',
                duration: reqUrl.searchParams.get('duration') || '5',
              };
        const estimate = estimateGenerationCost(params);
        sendJson(res, 200, { ok: true, estimate });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/accounts') {
        sendJson(res, 200, { ok: true, accounts: buildSupplySummary(parseScopeFilters()).accounts });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/accounts/import') {
        const body = await readJsonBody(req);
        const summary = store.upsertMany(body.accounts || []);
        proxyPool.syncBindings(Array.from(store.accounts.values()));
        sendJson(res, 200, { ok: true, ...summary });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/accounts/connect') {
        const body = await readJsonBody(req);
        const email = normalizeEmail(body.email);
        const password = typeof body.password === 'string' ? body.password : '';
        const ownerId = String(body.ownerId || 'operator').trim() || 'operator';
        const reauth = Boolean(body.reauth);
        const rawProxyUrl = typeof body.proxyUrl === 'string' && body.proxyUrl.trim() ? body.proxyUrl.trim() : null;

        if (!email || !email.includes('@')) {
          sendJson(res, 400, { ok: false, code: 'INVALID_EMAIL', error: 'A valid Dreamina email address is required' });
          return;
        }
        if (!password || password.length < 4) {
          sendJson(res, 400, { ok: false, code: 'INVALID_PASSWORD', error: 'Dreamina account password is required' });
          return;
        }
        if (connectingEmails.has(email)) {
          sendJson(res, 409, { ok: false, code: 'ACCOUNT_DUPLICATE', error: 'This Dreamina email is currently being connected' });
          return;
        }

        const existingDupe = store.findDuplicate({ email });
        if (existingDupe && !(reauth && String(existingDupe.account.ownerId || 'operator') === ownerId)) {
          sendJson(res, 409, {
            ok: false,
            code: 'ACCOUNT_DUPLICATE',
            error: `Dreamina account "${email}" is already connected to another seat`,
          });
          return;
        }

        const targetId = existingDupe ? existingDupe.account.id : `dm_byo_${crypto.randomBytes(6).toString('hex')}`;
        const isExisting = Boolean(existingDupe);
        let chosenProxy = isExisting ? existingDupe.account.proxy : null;
        let chosenCountry = body.country
          ? String(body.country).trim().toUpperCase()
          : (isExisting ? existingDupe.account.proxyCountry : null);
        let proxySource = isExisting ? (existingDupe.account.proxySource || 'pool') : 'pool';
        let claimedPoolProxy = false;

        if (rawProxyUrl) {
          const validated = validateExternalProxyUrl(rawProxyUrl, {
            blockedHosts: options.blockedProxyHosts,
          });
          if (proxyPool.hasHostPort(validated.hostPort)) {
            sendJson(res, 409, {
              ok: false,
              code: 'PROXY_CONFLICT',
              error: 'That proxy endpoint is reserved by the managed IP pool',
            });
            return;
          }
          const conflictingAccount = store.findByProxyHostPort(validated.hostPort, { excludeId: targetId });
          if (conflictingAccount && String(conflictingAccount.ownerId || 'operator') !== ownerId) {
            sendJson(res, 409, {
              ok: false,
              code: 'PROXY_ALREADY_IN_USE',
              error: 'That proxy endpoint is already bound to another Dreamina account',
            });
            return;
          }
          if (isExisting && existingDupe.account.proxySource !== 'byo') {
            proxyPool.releaseProxy(targetId);
          }
          chosenProxy = validated.proxyUrl;
          proxySource = 'byo';
          chosenCountry = chosenCountry || 'US';
        } else if (!chosenProxy) {
          const claimed = proxyPool.claimProxyForAccount(targetId, { country: chosenCountry });
          chosenProxy = claimed.proxy;
          chosenCountry = chosenCountry || claimed.country || 'US';
          proxySource = 'pool';
          claimedPoolProxy = true;
        }

        const closeActiveIfAny = async () => {
          const opened = activeSessions.get(targetId);
          if (opened && typeof opened.close === 'function') {
            await opened.close().catch(() => {});
          }
          activeSessions.delete(targetId);
          auditedSessions.delete(targetId);
        };

        const rollbackNewConnect = () => {
          if (claimedPoolProxy && !isExisting) {
            proxyPool.releaseProxy(targetId);
          }
          if (!isExisting) {
            fs.rmSync(path.join(dataDir, 'dreamina-profiles', targetId), { recursive: true, force: true });
          }
        };

        connectingEmails.add(email);
        try {
          await closeActiveIfAny();
          const loginResult = await loginFn({
            dataDir,
            profileId: targetId,
            email,
            password,
            proxy: chosenProxy,
            proxyCountry: chosenCountry,
            maxConcurrency: Number(body.maxConcurrency) || defaultMaxConcurrency,
          });

          if (loginResult.accountUid) {
            const uidDupe = store.findDuplicate({ accountUid: loginResult.accountUid, excludeId: targetId });
            if (uidDupe) {
              rollbackNewConnect();
              sendJson(res, 409, {
                ok: false,
                code: 'ACCOUNT_DUPLICATE',
                error: 'This underlying Dreamina UID is already connected',
              });
              return;
            }
          }

          store.upsertMany([
            {
              ...loginResult,
              id: targetId,
              email,
              password,
              ownerId,
              proxy: chosenProxy,
              proxyCountry: chosenCountry || loginResult.proxyCountry || 'US',
              proxySource,
              lastError: null,
            },
          ]);
          const saved = store.get(targetId);
          sendJson(res, isExisting ? 200 : 201, {
            ok: true,
            reauthenticated: isExisting,
            account: sanitizeAccountPublic(saved),
            proxies: {
              total: proxyPool.getStatus().total,
              bound: proxyPool.getStatus().bound,
              free: proxyPool.getStatus().free,
            },
          });
        } catch (err) {
          rollbackNewConnect();
          throw err;
        } finally {
          connectingEmails.delete(email);
        }
        return;
      }

      const deleteAccountMatch = pathname.match(/^\/v1\/accounts\/([A-Za-z0-9._-]+)$/);
      if (req.method === 'DELETE' && deleteAccountMatch) {
        const accountId = deleteAccountMatch[1];
        const account = store.get(accountId);
        if (!account) {
          sendJson(res, 404, { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
          return;
        }
        const ownerCheck = reqUrl.searchParams.get('ownerId');
        if (ownerCheck && String(account.ownerId || 'operator') !== String(ownerCheck)) {
          sendJson(res, 403, { ok: false, code: 'FORBIDDEN', error: 'Account does not belong to this owner' });
          return;
        }
        const activeSession = activeSessions.get(accountId);
        if (activeSession && typeof activeSession.close === 'function') {
          await activeSession.close().catch(() => {});
        }
        activeSessions.delete(accountId);
        auditedSessions.delete(accountId);
        const released = proxyPool.releaseProxy(accountId);
        store.removeAccount(accountId);
        fs.rmSync(path.join(dataDir, 'dreamina-profiles', accountId), { recursive: true, force: true });
        sendJson(res, 200, {
          ok: true,
          deletedId: accountId,
          releasedProxies: released.releasedCount,
          proxies: {
            total: proxyPool.getStatus().total,
            bound: proxyPool.getStatus().bound,
            free: proxyPool.getStatus().free,
          },
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/accounts/refresh-credits') {
        const results = [];
        for (const acc of store.accounts.values()) {
          if (acc.status === 'auth_expired' || acc.status === 'banned') continue;
          try {
            const refreshed = await refreshAccountCredits(acc);
            results.push({ ok: true, ...refreshed });
          } catch (err) {
            handleRpcFailure(acc.id, err);
            results.push({ ok: false, accountId: acc.id, code: err.code || 'ERROR', error: redact(err.message) });
          }
        }
        sendJson(res, 200, { ok: true, refreshed: results, supply: buildSupplySummary() });
        return;
      }

      const creditsMatch = pathname.match(/^\/v1\/accounts\/([A-Za-z0-9._-]+)\/credits$/);
      if (req.method === 'GET' && creditsMatch) {
        const account = store.get(creditsMatch[1]);
        if (!account) {
          sendJson(res, 404, { ok: false, error: 'Account not found' });
          return;
        }
        try {
          const credits = await refreshAccountCredits(account);
          sendJson(res, 200, { ok: true, ...credits });
        } catch (err) {
          handleRpcFailure(account.id, err);
          const mapped = mapRpcErrorToHttp(err);
          sendJson(res, mapped.status, { ok: false, code: mapped.code, error: redact(err.message || String(err)) });
        }
        return;
      }

      const unlimitedMatch = pathname.match(/^\/v1\/accounts\/([A-Za-z0-9._-]+)\/unlimited$/);
      if (req.method === 'GET' && unlimitedMatch) {
        const account = store.get(unlimitedMatch[1]);
        if (!account) {
          sendJson(res, 404, { ok: false, error: 'Account not found' });
          return;
        }
        try {
          const session = await getOrOpenSession(account, {
            skipProxyPreflight: !account.proxy,
          });
          const rpc = buildRpc(account, session);
          // Run sequentially so ensureTabReady() resolves once without racing navigateOrOpen
          const activeRes =
            typeof rpc.getUnlimitedBenefitCards === 'function'
              ? await rpc.getUnlimitedBenefitCards({ history: false }).catch((e) => ({ error: redact(e.message), cards: [] }))
              : { cards: [] };
          const historyRes =
            typeof rpc.getUnlimitedBenefitCards === 'function'
              ? await rpc.getUnlimitedBenefitCards({ history: true }).catch((e) => ({ error: redact(e.message), cards: [] }))
              : { cards: [] };
          const rawMeta =
            typeof rpc.getRawBenefitMetadata === 'function'
              ? await rpc.getRawBenefitMetadata().catch(() => ({}))
              : {};
          // Clear any cached unlimited-unavailable cooldowns for this account on manual inspection
          for (const k of Array.from(unlimitedUnavailableUntil.keys())) {
            if (k.startsWith(`${account.id}:`)) unlimitedUnavailableUntil.delete(k);
          }
          persistRpcMetadata(account.id, rpc);
          const limitfreeBenefits = [];
          for (const item of Array.isArray(rawMeta?.metadata_list) ? rawMeta.metadata_list : []) {
            for (const strat of item?.benefits_pay_strategy || []) {
              if (strat?.benefit_type && strat.benefit_type.includes('seedance') && strat.limitfree_strategy) {
                limitfreeBenefits.push({
                  benefitType: strat.benefit_type,
                  creditUnitPrice: strat?.credit_strategy?.credit_pricing_info?.credit_unit_price ?? null,
                  limitfreeStrategy: strat.limitfree_strategy,
                });
              }
            }
          }
          sendJson(res, 200, {
            ok: true,
            accountId: account.id,
            activeCards: activeRes.cards || [],
            activeError: activeRes.error || null,
            historyCards: historyRes.cards || [],
            historyError: historyRes.error || null,
            limitfreeBenefits,
          });
        } catch (err) {
          handleRpcFailure(account.id, err);
          const mapped = mapRpcErrorToHttp(err);
          sendJson(res, mapped.status, { ok: false, code: mapped.code, error: redact(err.message || String(err)) });
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/jobs') {
        const status = reqUrl.searchParams.get('status') || null;
        const accountId = reqUrl.searchParams.get('accountId') || null;
        const accountIds = reqUrl.searchParams.has('accountIds')
          ? String(reqUrl.searchParams.get('accountIds') || '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : null;
        const limit = reqUrl.searchParams.get('limit') || 100;
        sendJson(res, 200, {
          ok: true,
          jobs: jobLedger.listJobs({ status, accountId, accountIds, limit }),
        });
        return;
      }

      const jobMatch = pathname.match(/^\/v1\/jobs\/([A-Za-z0-9._-]+)$/);
      if (req.method === 'GET' && jobMatch) {
        const job = jobLedger.getJob(jobMatch[1]);
        if (!job) {
          sendJson(res, 404, { ok: false, error: 'Job not found' });
          return;
        }
        // If a job previously timed out while Dreamina was still rendering, lazily check
        // Dreamina history (throttled) so the finished MP4 still gets delivered instead of lost.
        if (job.status === 'failed' && job.errorCode === 'POLL_TIMEOUT' && job.submitId && job.accountId) {
          const lastTry = lastRecoveryAttemptAt.get(job.jobId) || 0;
          if (!recoveringJobIds.has(job.jobId) && Date.now() - lastTry >= recoveryThrottleMs) {
            triggerBackgroundJobRecovery(job, { timeoutMs: 30000 });
          }
        }
        const qIdx = job.status === 'queued' ? pendingQueue.findIndex((q) => q.jobId === job.jobId) : -1;
        sendJson(res, 200, {
          ok: true,
          job: qIdx >= 0 ? { ...job, queuePosition: qIdx + 1 } : job,
        });
        return;
      }

      if (req.method === 'DELETE' && jobMatch) {
        const jobId = jobMatch[1];
        const qIdx = pendingQueue.findIndex((q) => q.jobId === jobId);
        if (qIdx >= 0) {
          pendingQueue.splice(qIdx, 1);
          const cancelledJob = jobLedger.updateJob(jobId, {
            status: 'failed',
            errorCode: 'CANCELLED',
            error: 'Cancelled by caller while queued',
          });
          sendJson(res, 200, { ok: true, jobId, status: 'cancelled', job: cancelledJob });
          return;
        }
        const existing = jobLedger.getJob(jobId);
        if (!existing) {
          sendJson(res, 404, { ok: false, code: 'JOB_NOT_FOUND', error: 'Job not found' });
          return;
        }
        sendJson(res, 409, {
          ok: false,
          code: 'JOB_NOT_QUEUED',
          error: `Job is currently "${existing.status}" and cannot be cancelled`,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/jobs/recover') {
        const body = await readJsonBody(req).catch(() => ({}));
        const includeTimedOut = Boolean(body.includeTimedOut);
        const targetJobIds = Array.isArray(body.jobIds) ? body.jobIds : null;
        const recoveryTimeoutMs = Number(body.timeoutMs) || defaultPollTimeoutMs;
        const recoverable = jobLedger.getRecoverableJobs({ includeTimedOut, jobIds: targetJobIds });
        const recoveredIds = [];
        for (const job of recoverable) {
          if (triggerBackgroundJobRecovery(job, { timeoutMs: recoveryTimeoutMs })) {
            recoveredIds.push(job.jobId);
          }
        }
        sendJson(res, 202, { ok: true, recoveringCount: recoveredIds.length, jobIds: recoveredIds });
        return;
      }

      const mediaMatch = pathname.match(/^\/v1\/media\/([A-Za-z0-9._-]+\.mp4)$/);
      if (req.method === 'GET' && mediaMatch) {
        const safeName = path.basename(mediaMatch[1]);
        const filePath = path.join(mediaDir, safeName);
        if (!fs.existsSync(filePath)) {
          sendJson(res, 404, { ok: false, error: 'Media file not found' });
          return;
        }
        const stat = fs.statSync(filePath);
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': stat.size,
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      const probeMatch = pathname.match(/^\/v1\/profiles\/([A-Za-z0-9._-]+)\/probe$/);
      if (req.method === 'POST' && probeMatch) {
        const account = store.get(probeMatch[1]);
        if (!account) {
          sendJson(res, 404, { ok: false, error: 'Account not found' });
          return;
        }
        const body = await readJsonBody(req);
        const session = await getOrOpenSession(account, {
          headed: Boolean(body.headed),
          skipProxyPreflight: Boolean(body.skipProxyPreflight),
        });
        const nav = await session.navigateOrOpen(
          body.targetUrl || 'https://dreamina.capcut.com/ai-tool/generate',
          'https://dreamina.capcut.com/*'
        );
        const audit = await session.probeFingerprintAndAudit(nav.tabId);
        if (audit.passed) auditedSessions.add(account.id);
        sendJson(res, 200, { ok: audit.passed, audit });
        return;
      }

      if (req.method === 'POST' && /^\/v1\/media\/upload-(image|video|audio)$/.test(pathname)) {
        const kind = pathname.split('upload-')[1];
        const body = await readJsonBody(req, MAX_MEDIA_BODY_BYTES);
        const mediaInput = body.input || body.url || body.dataUri || body.filePath || body.base64 || null;
        if (!mediaInput) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_MEDIA',
            error: `Expected url, dataUri, filePath, base64, or input for ${kind} upload`,
          });
          return;
        }
        const account = store.acquireEligibleAccount(body.accountId || null);
        if (!account) {
          sendJson(res, 409, { ok: false, code: 'NO_ELIGIBLE_ACCOUNT', error: 'No eligible Dreamina account available for media upload' });
          return;
        }
        try {
          const session = await getOrOpenSession(account, {
            headed: Boolean(body.headed),
            skipProxyPreflight: Boolean(body.skipProxyPreflight || !account.proxy),
          });
          const rpc = buildRpc(account, session);
          let uploaded;
          if (kind === 'image') {
            uploaded = await rpc.uploadImage(mediaInput, { allowLocalFiles: options.allowLocalFiles !== false });
          } else if (kind === 'video') {
            uploaded = await rpc.uploadVideo(mediaInput, {
              allowLocalFiles: options.allowLocalFiles !== false,
              maxDurationSec: body.maxDurationSec !== undefined ? Number(body.maxDurationSec) : 15,
            });
          } else {
            uploaded = await rpc.uploadAudio(mediaInput, { allowLocalFiles: options.allowLocalFiles !== false });
          }
          persistRpcMetadata(account.id, rpc);
          sendJson(res, 200, { ok: true, accountId: account.id, kind, asset: uploaded });
        } catch (err) {
          handleRpcFailure(account.id, err);
          const mapped = mapRpcErrorToHttp(err);
          sendJson(res, mapped.status, { ok: false, code: mapped.code, error: redact(err.message || String(err)) });
        }
        return;
      }

      if (req.method === 'POST' && (pathname === '/v1/video/generate' || pathname === '/v1/video/generations' || pathname === '/v1/videos')) {
        const body = await readJsonBody(req, MAX_MEDIA_BODY_BYTES);
        const promptText = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        const firstFrameInput = body.firstFrame || body.startFrame || body.imageUrl || null;
        const lastFrameInput = body.lastFrame || body.endFrame || null;
        const referenceImages = Array.isArray(body.referenceImages) ? body.referenceImages.filter(Boolean) : [];
        const referenceVideos = Array.isArray(body.referenceVideos) ? body.referenceVideos.filter(Boolean) : [];
        const referenceAudios = Array.isArray(body.referenceAudios) ? body.referenceAudios.filter(Boolean) : [];
        const startVideoInput = body.startVideo || body.extendVideo || null;
        const endVideoInput = body.endVideo || null;
        const editVideoInput = body.editVideo || null;
        const hasAnyMedia = Boolean(
          firstFrameInput ||
          lastFrameInput ||
          referenceImages.length > 0 ||
          referenceVideos.length > 0 ||
          referenceAudios.length > 0 ||
          startVideoInput ||
          endVideoInput ||
          editVideoInput
        );
        const hasInputVideo = Boolean(
          referenceVideos.length > 0 || startVideoInput || endVideoInput || editVideoInput
        );

        if (!promptText && !hasAnyMedia) {
          sendJson(res, 400, { ok: false, code: 'INVALID_PROMPT', error: 'prompt (or reference/frame media) is required' });
          return;
        }
        if (referenceImages.length > 9) {
          sendJson(res, 400, { ok: false, code: 'TOO_MANY_MATERIALS', error: 'Maximum 9 referenceImages allowed per request' });
          return;
        }
        if (referenceVideos.length + (startVideoInput ? 1 : 0) + (endVideoInput ? 1 : 0) + (editVideoInput ? 1 : 0) > 3) {
          sendJson(res, 400, { ok: false, code: 'TOO_MANY_MATERIALS', error: 'Maximum 3 input videos allowed per request' });
          return;
        }
        if (referenceAudios.length > 3) {
          sendJson(res, 400, { ok: false, code: 'TOO_MANY_MATERIALS', error: 'Maximum 3 referenceAudios allowed per request' });
          return;
        }

        let webhookUrl = null;
        try {
          webhookUrl = validateWebhookUrl(body.webhookUrl || body.webhook_url || null, {
            allowPrivate: allowPrivateWebhooks,
          });
        } catch (whErr) {
          sendJson(res, whErr.statusCode || 400, {
            ok: false,
            code: whErr.code || 'INVALID_WEBHOOK_URL',
            error: redact(whErr.message),
          });
          return;
        }

        const cost = estimateGenerationCost({
          model: body.model || 'seedance-2.5',
          resolution: body.resolution || '480p',
          duration: body.duration || 5,
          hasInputVideo,
        });

        const unlimitedEligible = isUnlimitedEligible(cost.model, cost.resolution, cost.durationSec);
        const explicitEnableUnlimited = parseOptionalBoolean(
          body.enableUnlimited !== undefined ? body.enableUnlimited : body.enable_unlimited
        );
        const unlimitedOnly = Boolean(
          parseOptionalBoolean(body.unlimitedOnly !== undefined ? body.unlimitedOnly : body.unlimited_only)
        );

        if (unlimitedOnly && !unlimitedEligible) {
          sendJson(res, 400, {
            ok: false,
            code: 'UNLIMITED_NOT_ELIGIBLE',
            model: cost.model,
            resolution: cost.resolution,
            durationSec: cost.durationSec,
            unlimitedEligible: false,
            error: `Model "${cost.model}" at ${cost.resolution} for ${cost.durationSec}s is not eligible for Dreamina unlimited mode (eligible: seedance-2.5 480p/720p, seedance-2.0 720p, seedance-2.0-fast 720p, seedance-2.0-mini 720p, 4-15s).`,
          });
          return;
        }
        if (unlimitedOnly && explicitEnableUnlimited === false) {
          sendJson(res, 400, {
            ok: false,
            code: 'UNLIMITED_NOT_ELIGIBLE',
            error: 'Conflicting flags: unlimitedOnly cannot be combined with enableUnlimited=false.',
          });
          return;
        }

        let enableUnlimited =
          explicitEnableUnlimited !== undefined
            ? Boolean(explicitEnableUnlimited && unlimitedEligible)
            : unlimitedOnly
            ? true
            : Boolean(autoUnlimited && unlimitedEligible);

        // Fast-path cooldown check when CapCut recently returned ret=1311 (UNLIMITED_UNAVAILABLE)
        // for all candidate accounts on this model+resolution, avoiding redundant CapCut calls.
        if (enableUnlimited) {
          const scopeIds = Array.isArray(body.accountIds) ? new Set(body.accountIds.map(String)) : null;
          const scopedAccounts = Array.from(store.accounts.values()).filter((a) => {
            if (body.accountId && a.id !== body.accountId) return false;
            if (scopeIds && !scopeIds.has(String(a.id))) return false;
            if (body.ownerId && String(a.ownerId || 'operator') !== String(body.ownerId)) return false;
            return true;
          });
          if (
            scopedAccounts.length > 0 &&
            scopedAccounts.every((a) => isUnlimitedCooledDown(a.id, cost.model, cost.resolution))
          ) {
            if (unlimitedOnly) {
              sendJson(res, 409, {
                ok: false,
                code: 'UNLIMITED_UNAVAILABLE',
                model: cost.model,
                resolution: cost.resolution,
                cached: true,
                error: `Unlimited entitlement is not currently active on available accounts for "${cost.model}" at ${cost.resolution}.`,
              });
              return;
            }
            if (explicitEnableUnlimited === undefined) {
              enableUnlimited = false;
            }
          }
        }

        const leaseParams = {
          accountId: body.accountId || null,
          accountIds: Array.isArray(body.accountIds) ? body.accountIds : null,
          ownerId: body.ownerId || null,
          prompt: promptText,
          model: cost.model,
          modelReqKey: cost.modelReqKey,
          resolution: cost.resolution,
          durationSec: cost.durationSec,
          aspectRatio: body.aspectRatio || '16:9',
          estimatedCredits: enableUnlimited ? 0 : cost.creditsRequired,
          enableUnlimited,
          unlimitedEligible,
        };
        const submitParams = {
          prompt: promptText,
          duration: cost.durationSec,
          resolution: cost.resolution,
          aspectRatio: body.aspectRatio,
          model: cost.model,
          seed: body.seed,
          enableUnlimited,
          workspaceId: body.workspaceId,
          functionMode: body.functionMode,
          firstFrame: firstFrameInput,
          lastFrame: lastFrameInput,
          referenceImages,
          referenceVideos,
          referenceAudios,
          startVideo: startVideoInput,
          endVideo: endVideoInput,
          editVideo: editVideoInput,
          editStartMs: body.editStartMs,
          editEndMs: body.editEndMs,
          allowLocalFiles: options.allowLocalFiles !== false,
        };
        const shouldQueue = body.queue === false ? false : body.queue === true ? true : body.wait === false;

        const enqueuePendingJob = (reason) => {
          if (maxQueueDepth <= 0 || pendingQueue.length >= maxQueueDepth) {
            sendJson(res, 429, {
              ok: false,
              code: 'QUEUE_FULL',
              reason,
              queuedJobs: pendingQueue.length,
              maxQueueDepth,
              error: `Passive wait queue is full (${pendingQueue.length}/${maxQueueDepth}). Retry later or cancel queued jobs.`,
            });
            return;
          }
          const queuedJob = jobLedger.createJob({
            ...leaseParams,
            accountId: null,
            status: 'queued',
          });
          pendingQueue.push({
            jobId: queuedJob.jobId,
            leaseParams,
            submitParams,
            allowPaidFallback: !unlimitedOnly && explicitEnableUnlimited === undefined,
            paidCreditsRequired: cost.creditsRequired,
            pollOptions: {
              timeoutMs: body.timeoutMs,
              pollIntervalMs: body.pollIntervalMs,
            },
            download: body.download,
            webhookUrl,
            headed: Boolean(body.headed),
            skipProxyPreflight: Boolean(body.skipProxyPreflight),
            enqueuedAt: Date.now(),
          });
          const queuePosition = pendingQueue.length;
          scheduleQueuePump(queuePollMs);
          sendJson(res, 202, {
            ok: true,
            jobId: queuedJob.jobId,
            status: 'queued',
            queuePosition,
            queuedJobs: pendingQueue.length,
            reason,
            model: cost.model,
            resolution: cost.resolution,
            durationSec: cost.durationSec,
            aspectRatio: leaseParams.aspectRatio,
            enableUnlimited: Boolean(queuedJob.enableUnlimited),
            unlimitedEligible: Boolean(queuedJob.unlimitedEligible),
            estimatedCredits: queuedJob.estimatedCredits,
          });
        };

        // Preserve strict FIFO ordering when jobs are already waiting in the passive queue
        if (shouldQueue && pendingQueue.length > 0) {
          enqueuePendingJob('QUEUE_FIFO');
          return;
        }

        let lease;
        try {
          lease = jobLedger.acquireAccountAndCreateJob(Array.from(store.accounts.values()), leaseParams);
        } catch (leaseErr) {
          if (shouldQueue && (leaseErr.reason === 'SLOTS_BUSY' || leaseErr.reason === 'ACCOUNT_PACE_LIMIT')) {
            enqueuePendingJob(leaseErr.reason);
            return;
          }
          sendJson(res, leaseErr.statusCode || 409, {
            ok: false,
            code: leaseErr.code || 'NO_ELIGIBLE_ACCOUNT',
            reason: leaseErr.reason || null,
            ...(leaseErr.retryAfterSec !== undefined ? { retryAfterSec: leaseErr.retryAfterSec } : {}),
            error: redact(leaseErr.message),
          });
          return;
        }

        const { account, job } = lease;
        const creditsBefore = Number(account.creditsRemaining) || 0;

        try {
          await waitPassiveHumanGap(account.id);

          const session = await getOrOpenSession(account, {
            headed: Boolean(body.headed),
            skipProxyPreflight: Boolean(body.skipProxyPreflight || !account.proxy),
          });
          const rpc = buildRpc(account, session);
          let effectiveEnableUnlimited = enableUnlimited;
          let effectiveEstimatedCredits = leaseParams.estimatedCredits;
          let submitted;
          try {
            submitted = await rpc.submitVideoGeneration(submitParams);
          } catch (submitErr) {
            if (submitErr instanceof DreaminaRpcError && submitErr.code === 'UNLIMITED_UNAVAILABLE') {
              markUnlimitedUnavailable(account.id, cost.model, cost.resolution);
            }
            // If autoUnlimited optimistically requested unlimited mode on an account whose
            // unlimited benefit card expired (ret=1311), fall back cleanly to paid credits
            // ONLY when the caller did NOT specify unlimitedOnly=true and account can pay.
            if (
              submitErr instanceof DreaminaRpcError &&
              submitErr.code === 'UNLIMITED_UNAVAILABLE' &&
              effectiveEnableUnlimited &&
              !unlimitedOnly &&
              explicitEnableUnlimited === undefined
            ) {
              const capNow = jobLedger.inspectAccountCapacity(store.get(account.id) || account);
              if (capNow.availableCredits >= cost.creditsRequired) {
                effectiveEnableUnlimited = false;
                effectiveEstimatedCredits = cost.creditsRequired;
                jobLedger.updateJob(job.jobId, {
                  enableUnlimited: false,
                  estimatedCredits: cost.creditsRequired,
                });
                submitted = await rpc.submitVideoGeneration({
                  ...submitParams,
                  enableUnlimited: false,
                });
              } else {
                throw submitErr;
              }
            } else {
              throw submitErr;
            }
          }
          persistRpcMetadata(account.id, rpc);

          const runningJob = jobLedger.updateJob(job.jobId, {
            status: 'running',
            enableUnlimited: effectiveEnableUnlimited,
            estimatedCredits: effectiveEstimatedCredits,
            submitId: submitted.submitId,
            taskId: submitted.taskId,
            historyRecordId: submitted.historyRecordId,
          });

          if (body.wait === false) {
            trackBackground(
              finalizeJobExecution({
                account,
                rpc,
                job: runningJob,
                pollParams: {
                  submitId: submitted.submitId,
                  historyRecordId: submitted.historyRecordId,
                  timeoutMs: body.timeoutMs,
                  pollIntervalMs: body.pollIntervalMs,
                },
                download: body.download,
                creditsBefore,
                webhookUrl,
              }).catch(() => {})
            );

            sendJson(res, 202, {
              ...submitted,
              ok: true,
              jobId: runningJob.jobId,
              status: 'running',
              accountId: account.id,
              enableUnlimited: Boolean(runningJob.enableUnlimited),
              unlimitedEligible: Boolean(runningJob.unlimitedEligible),
              estimatedCredits: runningJob.estimatedCredits,
              creditsBefore,
            });
            return;
          }

          const { job: completedJob, creditsAfter } = await finalizeJobExecution({
            account,
            rpc,
            job: runningJob,
            pollParams: {
              submitId: submitted.submitId,
              historyRecordId: submitted.historyRecordId,
              timeoutMs: body.timeoutMs,
              pollIntervalMs: body.pollIntervalMs,
            },
            download: body.download,
            creditsBefore,
            webhookUrl,
          });

          sendJson(res, 200, {
            ok: true,
            jobId: completedJob.jobId,
            status: 'completed',
            accountId: account.id,
            submitId: submitted.submitId,
            taskId: submitted.taskId,
            historyRecordId: submitted.historyRecordId,
            model: cost.model,
            modelReqKey: submitted.modelReqKey,
            durationSec: submitted.durationSec,
            resolution: submitted.resolution,
            aspectRatio: submitted.aspectRatio,
            enableUnlimited: Boolean(completedJob.enableUnlimited),
            unlimitedEligible: Boolean(completedJob.unlimitedEligible),
            upstreamEnableUnlimited: submitted.upstreamEnableUnlimited ?? null,
            estimatedCredits: completedJob.estimatedCredits,
            creditsSpent: completedJob.creditsSpent,
            creditsRemainingAfter: creditsAfter,
            videoUrl: completedJob.videoUrl,
            coverUrl: completedJob.coverUrl,
            videoId: completedJob.videoId,
            mediaUrl: completedJob.mediaUrl,
            sizeBytes: completedJob.sizeBytes,
          });
        } catch (err) {
          handleRpcFailure(account.id, err);
          const failedJob = jobLedger.updateJob(job.jobId, {
            status: 'failed',
            errorCode: err.code || 'SUBMISSION_FAILED',
            error: redact(err.message || String(err)),
          });
          dispatchWebhookAsync(webhookUrl, 'job.failed', failedJob || job);
          scheduleQueuePump(0);
          const mapped = mapRpcErrorToHttp(err);
          sendJson(res, mapped.status, {
            ok: false,
            jobId: job.jobId,
            accountId: account.id,
            code: mapped.code,
            error: redact(err.message || String(err)),
          });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const status = Number(err.statusCode) || 500;
      sendJson(res, status, { ok: false, code: err.code || undefined, error: redact(err.message || String(err)) });
    }
  });

  return {
    server,
    store,
    proxyPool,
    jobLedger,
    activeSessions,
    async close() {
      closed = true;
      if (queueTimer) {
        clearTimeout(queueTimer);
        queueTimer = null;
      }
      if (backgroundTasks.size > 0) {
        await Promise.race([
          Promise.allSettled(Array.from(backgroundTasks)),
          new Promise((r) => setTimeout(r, 2000)),
        ]);
      }
      for (const s of activeSessions.values()) {
        await s.close().catch(() => {});
      }
      activeSessions.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (require.main === module) {
  loadEnvFile();
  const port = Number.parseInt(process.env.PORT || '5981', 10);
  const host = process.env.HOST || '127.0.0.1';
  const app = createApiServer();
  app.server.listen(port, host, () => {
    const isHeadless =
      process.env.DREAMINA_HEADLESS === 'true' ||
      (process.env.DREAMINA_HEADLESS !== 'false' && process.platform === 'linux' && !process.env.DISPLAY);
    const activeBackend =
      String(process.env.DREAMINA_BACKEND || 'browser').trim().toLowerCase() === 'canvas-cli' ? 'canvas-cli' : 'browser';
    console.log(
      `[SeedanceDreaminaAPI] Listening on http://${host}:${port} (backend=${activeBackend}, Safe Passive Mode: concurrency=${app.jobLedger.defaultMaxConcurrency}, max/hr=${app.jobLedger.maxJobsPerHour}, max/day=${app.jobLedger.maxJobsPerDay}, maxQueue=${process.env.DREAMINA_MAX_QUEUE_DEPTH || DEFAULT_MAX_QUEUE_DEPTH}, headless=${isHeadless})`
    );
    console.warn(
      '[SeedanceDreaminaAPI] DISCLAIMER (USE AT YOUR OWN RISK): Unofficial tool not affiliated with ByteDance/CapCut/Dreamina. Automation may violate platform ToS and cause account bans or lost credits. Provided AS IS with zero liability.'
    );
    if (isHeadless) {
      console.warn(
        '[SeedanceDreaminaAPI] WARNING: Running headless (--headless=new) increases Dreamina ban risk. Prefer headed mode (DREAMINA_HEADLESS=false or Xvfb :99).'
      );
    }
  });
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = {
  DreaminaAccountStore,
  createApiServer,
  deliverWebhook,
  loadEnvFile,
  validateWebhookUrl,
};
