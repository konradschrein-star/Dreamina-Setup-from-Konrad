'use strict';

/**
 * Official Dreamina Canvas CLI Backend Driver (`backend: "canvas-cli"`).
 *
 * Wraps ByteDance/CapCut's official `dreamina-canvas` binary (OAuth Device Flow,
 * zero Chromium, zero browser scraping) behind the exact same Direct-RPC interface
 * used by `src/server.js`, so risk-averse users can run the REST API, FIFO queue,
 * webhooks, and multimodal endpoints without launching a browser or risking
 * browser-automation flags.
 *
 * Verified against `dreamina-canvas` v1.4.0 (`schemaVersion: "2"`).
 */

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DreaminaRpcError } = require('./dreamina-direct-rpc');
const { estimateGenerationCost } = require('./dreamina-pricing');
const { resolveMediaInput } = require('./dreamina-uploader');

const DEFAULT_WORKSPACE_NAME = 'Dreamina API Workspace';
const CLI_MAX_BUFFER = 16 * 1024 * 1024;

function getCliInstallHint(platform = process.platform) {
  if (platform === 'win32') {
    return 'irm https://dreamina.capcut.com/canvas-cli/install.ps1 | iex';
  }
  return 'curl -fsSL https://dreamina.capcut.com/canvas-cli/install.sh | bash';
}

/**
 * Resolves the installed `dreamina-canvas` binary path across Windows, macOS, and Linux.
 */
function resolveCanvasCliBinary(explicitPath = '') {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.DREAMINA_CANVAS_BIN) candidates.push(process.env.DREAMINA_CANVAS_BIN);

  const home = os.homedir();
  if (process.platform === 'win32') {
    candidates.push(path.join(home, 'bin', 'dreamina-canvas.exe'));
    candidates.push(path.join(home, '.local', 'bin', 'dreamina-canvas.exe'));
  } else {
    candidates.push(path.join(home, '.local', 'bin', 'dreamina-canvas'));
    candidates.push(path.join(home, 'bin', 'dreamina-canvas'));
    candidates.push('/usr/local/bin/dreamina-canvas');
    candidates.push('/opt/homebrew/bin/dreamina-canvas');
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return { found: true, path: c, installHint: getCliInstallHint() };
    }
  }

  // Fallback: check PATH directories
  const pathEnv = String(process.env.PATH || '');
  const sep = process.platform === 'win32' ? ';' : ':';
  const exeName = process.platform === 'win32' ? 'dreamina-canvas.exe' : 'dreamina-canvas';
  for (const dir of pathEnv.split(sep).filter(Boolean)) {
    const full = path.join(dir, exeName);
    if (fs.existsSync(full)) {
      return { found: true, path: full, installHint: getCliInstallHint() };
    }
  }

  return {
    found: false,
    path: exeName,
    installHint: getCliInstallHint(),
  };
}

function defaultExecFile(binPath, args, opts) {
  return new Promise((resolve) => {
    execFile(
      binPath,
      args,
      {
        windowsHide: true,
        maxBuffer: CLI_MAX_BUFFER,
        timeout: opts.timeoutMs || 120000,
        env: opts.env || process.env,
      },
      (err, stdout, stderr) => {
        const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({
          exitCode,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          spawnError: err && typeof err.code === 'string' ? err : null,
        });
      }
    );
  });
}

function parseCliJsonOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLI builds may print diagnostic lines before the final JSON envelope
    const lastBrace = trimmed.lastIndexOf('{');
    if (lastBrace >= 0) {
      try {
        return JSON.parse(trimmed.slice(lastBrace));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function classifyCanvasCliError(exitCode, parsed, stderr) {
  const errObj = parsed?.error || {};
  const reason = String(errObj.reason || '').toLowerCase();
  const numericCode = Number(errObj.code);
  const diagText = Array.isArray(errObj.diagnostics)
    ? errObj.diagnostics.map((d) => d?.detail || '').filter(Boolean).join('; ')
    : '';
  const baseMsg = errObj.message || stderr?.trim() || `dreamina-canvas exited with code ${exitCode}`;
  const fullMsg = diagText ? `${baseMsg} (${diagText})` : baseMsg;
  const lower = fullMsg.toLowerCase();

  if (exitCode === 11 || reason.includes('auth') || lower.includes('login required') || lower.includes('not logged in')) {
    return new DreaminaRpcError('AUTH_EXPIRED', `[DreaminaCLI] ${fullMsg}`, { authExpired: true, ret: numericCode || exitCode });
  }
  if (reason === 'vip_membership_required' || numericCode === 10000) {
    return new DreaminaRpcError(
      'VIP_MEMBERSHIP_REQUIRED',
      `[DreaminaCLI] ${fullMsg} (Dreamina Canvas CLI currently requires an eligible paid/Advanced Dreamina subscription)`,
      { ret: numericCode || 10000 }
    );
  }
  if (lower.includes('insufficient') && lower.includes('credit')) {
    return new DreaminaRpcError('INSUFFICIENT_CREDITS', `[DreaminaCLI] ${fullMsg}`, { ret: numericCode || exitCode });
  }
  if (exitCode === 13 || lower.includes('policy') || lower.includes('safety') || lower.includes('sensitive')) {
    return new DreaminaRpcError('SAFETY_REJECTED', `[DreaminaCLI] ${fullMsg}`, { ret: numericCode || exitCode });
  }
  if (exitCode === 20 || lower.includes('timeout') || lower.includes('timed out')) {
    return new DreaminaRpcError('POLL_TIMEOUT', `[DreaminaCLI] ${fullMsg}`, { retryable: true, ret: numericCode || exitCode });
  }
  if (exitCode === 2) {
    return new DreaminaRpcError('INVALID_PROMPT', `[DreaminaCLI] ${fullMsg}`, { ret: numericCode || 2 });
  }
  return new DreaminaRpcError('UPSTREAM_ERROR', `[DreaminaCLI] ${fullMsg}`, { ret: numericCode || exitCode });
}

function mimeToExt(mimeType = '', fallbackKind = 'image') {
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('webp')) return '.webp';
  if (m.includes('mp4')) return '.mp4';
  if (m.includes('quicktime') || m.includes('mov')) return '.mov';
  if (m.includes('webm')) return '.webm';
  if (m.includes('mpeg') || m.includes('mp3')) return '.mp3';
  if (m.includes('wav')) return '.wav';
  if (fallbackKind === 'video') return '.mp4';
  if (fallbackKind === 'audio') return '.mp3';
  return '.png';
}

/**
 * Rewrites `@image1`, `@video1`, `@audio1`, `@start_video`, `@end_video`
 * references into official `dreamina-canvas` prompt placeholders `{{res:<id>}}`.
 */
function rewritePromptRefsForCanvasCli(prompt, bindings = {}) {
  const text = String(prompt || '');
  const images = Array.isArray(bindings.images) ? bindings.images : [];
  const videos = Array.isArray(bindings.videos) ? bindings.videos : [];
  const audios = Array.isArray(bindings.audios) ? bindings.audios : [];
  const startVideo = bindings.startVideo || null;
  const endVideo = bindings.endVideo || null;

  return text.replace(/@(start_video|end_video|image\d+|video\d+|audio\d+)/gi, (full, rawToken) => {
    const token = rawToken.toLowerCase();
    if (token === 'start_video' && startVideo?.resourceId) {
      return `{{res:${startVideo.resourceId}}}`;
    }
    if (token === 'end_video' && endVideo?.resourceId) {
      return `{{res:${endVideo.resourceId}}}`;
    }
    const imgMatch = token.match(/^image(\d+)$/);
    if (imgMatch) {
      const idx = Number(imgMatch[1]) - 1;
      if (images[idx]?.resourceId) return `{{res:${images[idx].resourceId}}}`;
    }
    const vidMatch = token.match(/^video(\d+)$/);
    if (vidMatch) {
      const idx = Number(vidMatch[1]) - 1;
      if (videos[idx]?.resourceId) return `{{res:${videos[idx].resourceId}}}`;
    }
    const audMatch = token.match(/^audio(\d+)$/);
    if (audMatch) {
      const idx = Number(audMatch[1]) - 1;
      if (audios[idx]?.resourceId) return `{{res:${audios[idx].resourceId}}}`;
    }
    return full;
  });
}

function normalizeModelLookupKey(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/**
 * Matches a caller model name (e.g. `seedance-2.5`, `seedance-2.5-flash`, `veo-3.1`)
 * against the live `dreamina-canvas model list --type video` catalog.
 */
function resolveCanvasCliModel(requestedModel, resolution, mode, liveCatalog = []) {
  const rawModel = String(requestedModel || 'seedance-2.5').trim();
  const targetNorm = normalizeModelLookupKey(rawModel);

  let matched = null;
  if (Array.isArray(liveCatalog) && liveCatalog.length > 0) {
    // 1. Exact canonical model or alias match
    for (const item of liveCatalog) {
      const names = [item.model, item.displayName, ...(Array.isArray(item.aliases) ? item.aliases : [])].filter(Boolean);
      if (names.some((n) => String(n).toLowerCase() === rawModel.toLowerCase())) {
        matched = item;
        break;
      }
    }
    // 2. Normalized alphanumeric match (e.g. "seedance-2.5" == "seedance_2.5" == "Seedance 2.5")
    if (!matched) {
      for (const item of liveCatalog) {
        const names = [item.model, item.displayName, ...(Array.isArray(item.aliases) ? item.aliases : [])].filter(Boolean);
        if (names.some((n) => normalizeModelLookupKey(n) === targetNorm || normalizeModelLookupKey(n).includes(targetNorm))) {
          matched = item;
          break;
        }
      }
    }
  }

  const canonicalModel = matched?.model || rawModel;
  let resolvedResolution = String(resolution || '480p').trim().toUpperCase();
  if (matched && Array.isArray(matched.modes)) {
    const modeObj = matched.modes.find((m) => m.name === mode) || matched.modes[0];
    const resFlag = modeObj?.flags?.find((f) => f.flag === 'resolution' || f.flag === '--resolution');
    if (resFlag && Array.isArray(resFlag.values) && resFlag.values.length > 0) {
      const exact = resFlag.values.find((v) => String(v).toLowerCase() === String(resolution || '').toLowerCase());
      if (exact) resolvedResolution = String(exact);
    }
  }

  return {
    canonicalModel,
    resolvedResolution,
    matchedItem: matched,
  };
}

class DreaminaCanvasCliDriver {
  constructor(options = {}) {
    const resolved = resolveCanvasCliBinary(options.binaryPath || '');
    this.binaryPath = options.binaryPath || resolved.path;
    this.binaryFound = Boolean(options.execFn) || resolved.found;
    this.installHint = resolved.installHint;
    this.profile = String(options.profile || process.env.DREAMINA_CLI_PROFILE || 'default').trim() || 'default';
    this.projectId = options.projectId ? String(options.projectId).trim() : null;
    this.workspaceName = String(options.workspaceName || DEFAULT_WORKSPACE_NAME);
    this.proxyUrl = options.proxyUrl || null;
    this.stateDir = options.stateDir || null;
    this.execFn = typeof options.execFn === 'function' ? options.execFn : defaultExecFile;
    this.fetchImpl = options.fetchImpl;
    this._cachedVideoModels = null;
  }

  async _run(subArgs, { timeoutMs = 120000, allowNonZero = false } = {}) {
    if (!this.binaryFound) {
      throw new DreaminaRpcError(
        'CLI_NOT_INSTALLED',
        `dreamina-canvas binary not found. Install it first with: ${this.installHint}`
      );
    }
    const env = { ...process.env };
    if (this.proxyUrl) {
      env.HTTP_PROXY = this.proxyUrl;
      env.HTTPS_PROXY = this.proxyUrl;
      env.http_proxy = this.proxyUrl;
      env.https_proxy = this.proxyUrl;
    }
    if (this.stateDir) {
      env.DREAMINA_CANVAS_STATE_DIR = this.stateDir;
    }

    const fullArgs = ['--format', 'json', '--non-interactive', '--profile', this.profile, ...subArgs];
    const res = await this.execFn(this.binaryPath, fullArgs, { timeoutMs, env });
    if (res.spawnError) {
      if (res.spawnError.code === 'ENOENT') {
        throw new DreaminaRpcError(
          'CLI_NOT_INSTALLED',
          `dreamina-canvas binary not found at "${this.binaryPath}". Install with: ${this.installHint}`
        );
      }
      throw new DreaminaRpcError('UPSTREAM_ERROR', `[DreaminaCLI] Failed to run dreamina-canvas: ${res.spawnError.message}`);
    }

    const parsed = parseCliJsonOutput(res.stdout);
    if (allowNonZero) {
      return { exitCode: res.exitCode, parsed, stdout: res.stdout, stderr: res.stderr };
    }
    if (res.exitCode !== 0 || (parsed && parsed.ok === false)) {
      throw classifyCanvasCliError(res.exitCode, parsed, res.stderr);
    }
    if (!parsed) {
      throw new DreaminaRpcError('UPSTREAM_ERROR', `[DreaminaCLI] Non-JSON output from dreamina-canvas: ${res.stdout.slice(0, 200)}`);
    }
    return parsed;
  }

  async getVersion() {
    const res = await this._run(['version'], { timeoutMs: 15000 });
    return res.data || {};
  }

  async getAuthStatus() {
    const res = await this._run(['auth', 'status'], { timeoutMs: 20000, allowNonZero: true });
    if (res.parsed?.ok && res.parsed.data) {
      return {
        loggedIn: Boolean(res.parsed.data.state?.loggedIn || res.parsed.data.status === 'logged_in'),
        ...res.parsed.data,
      };
    }
    return {
      loggedIn: false,
      status: 'not_logged_in',
      profile: this.profile,
      error: res.parsed?.error?.message || res.stderr?.trim() || null,
    };
  }

  async startAuthLogin({ noBrowser = true, force = false } = {}) {
    const args = ['auth', 'login'];
    if (noBrowser) args.push('--no-browser');
    if (force) args.push('--force');
    const res = await this._run(args, { timeoutMs: 30000 });
    return res.data || {};
  }

  async waitAuthLogin({ deviceCode, timeout = '5m' } = {}) {
    if (!deviceCode) {
      throw new DreaminaRpcError('INVALID_PROMPT', 'deviceCode is required for auth wait');
    }
    const res = await this._run(['auth', 'wait', '--device-code', String(deviceCode), '--timeout', String(timeout)], {
      timeoutMs: 330000,
    });
    return res.data || {};
  }

  async getCredits() {
    const res = await this._run(['auth', 'account'], { timeoutMs: 30000 });
    const d = res.data || {};
    const rawAvail = d.availableCredits ?? d.credits?.available ?? 0;
    const totalCredits = Math.max(0, Math.floor(Number(String(rawAvail).replace(/,/g, '')) || 0));
    return {
      vipCredit: totalCredits,
      giftCredit: 0,
      purchaseCredit: 0,
      totalCredits,
      vipLevel: String(d.vipLevel || (d.isVip ? 'vip' : 'free')),
      isVip: Boolean(d.isVip),
      displayName: d.displayName || null,
      userId: d.userId ? String(d.userId) : null,
    };
  }

  async listModels({ type = 'video', forceRefresh = false } = {}) {
    if (type === 'video' && this._cachedVideoModels && !forceRefresh) {
      return this._cachedVideoModels;
    }
    const res = await this._run(['model', 'list', '--type', String(type)], { timeoutMs: 30000 });
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    if (type === 'video') {
      this._cachedVideoModels = items;
    }
    return items;
  }

  async ensureProjectId() {
    if (this.projectId) return this.projectId;
    const listed = await this._run(['canvas', 'ls', '--limit', '50'], { timeoutMs: 30000 });
    const items = Array.isArray(listed.data?.items) ? listed.data.items : [];
    const existing = items.find((c) => c && c.name === this.workspaceName && c.projectId);
    if (existing) {
      this.projectId = String(existing.projectId);
      return this.projectId;
    }
    const created = await this._run(['canvas', 'create', this.workspaceName, '--use'], { timeoutMs: 30000 });
    const pid = created.data?.project?.projectId;
    if (!pid) {
      throw new DreaminaRpcError('UPSTREAM_ERROR', '[DreaminaCLI] canvas create returned no projectId');
    }
    this.projectId = String(pid);
    return this.projectId;
  }

  async _uploadMedia(input, kind, opts = {}) {
    if (input && typeof input === 'object' && input.resourceId) {
      return {
        kind,
        resourceId: String(input.resourceId),
        mediaType: String(input.mediaType || kind),
      };
    }
    const projectId = await this.ensureProjectId();

    // Direct remote HTTPS URL for images uses `--source-url` natively (no local temp file needed)
    if (kind === 'image' && typeof input === 'string' && /^https?:\/\//i.test(input.trim())) {
      const res = await this._run(
        ['resource', 'upload', '--project-id', projectId, '--source-url', input.trim(), '--type', 'image'],
        { timeoutMs: 60000 }
      );
      const resourceId = res.data?.resourceId;
      if (!resourceId) {
        throw new DreaminaRpcError('UPSTREAM_ERROR', '[DreaminaCLI] resource upload returned no resourceId');
      }
      return { kind: 'image', resourceId: String(resourceId), mediaType: String(res.data?.mediaType || 'image') };
    }

    // Local file path directly when allowed & existing
    if (typeof input === 'string' && opts.allowLocalFiles !== false && !/^data:/i.test(input.trim()) && !/^https?:\/\//i.test(input.trim()) && fs.existsSync(input.trim())) {
      const res = await this._run(
        ['resource', 'upload', '--project-id', projectId, '--file', path.resolve(input.trim()), '--type', kind],
        { timeoutMs: 120000 }
      );
      const resourceId = res.data?.resourceId;
      if (!resourceId) {
        throw new DreaminaRpcError('UPSTREAM_ERROR', '[DreaminaCLI] resource upload returned no resourceId');
      }
      return { kind, resourceId: String(resourceId), mediaType: String(res.data?.mediaType || kind) };
    }

    // Resolve data URI, Buffer, or remote video/audio into a clean temp file and upload with `--file`
    const resolved = await resolveMediaInput(input, {
      allowLocalFiles: opts.allowLocalFiles !== false,
      allowPrivateUrls: Boolean(opts.allowPrivateUrls),
      fetchImpl: this.fetchImpl,
    });
    if (resolved.alreadyUploaded?.resourceId) {
      return { kind, resourceId: String(resolved.alreadyUploaded.resourceId), mediaType: kind };
    }
    if (!resolved.buffer) {
      throw new DreaminaRpcError(
        'MEDIA_UPLOAD_REQUIRED',
        `[DreaminaCLI] Unsupported pre-uploaded descriptor for ${kind}; pass a URL, data URI, local file, or { resourceId }`
      );
    }

    const ext = mimeToExt(resolved.mimeType, kind);
    const tmpFile = path.join(os.tmpdir(), `dreamina-cli-up-${crypto.randomUUID()}${ext}`);
    try {
      fs.writeFileSync(tmpFile, resolved.buffer);
      const res = await this._run(
        ['resource', 'upload', '--project-id', projectId, '--file', tmpFile, '--type', kind],
        { timeoutMs: 120000 }
      );
      const resourceId = res.data?.resourceId;
      if (!resourceId) {
        throw new DreaminaRpcError('UPSTREAM_ERROR', '[DreaminaCLI] resource upload returned no resourceId');
      }
      return { kind, resourceId: String(resourceId), mediaType: String(res.data?.mediaType || kind) };
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }

  async uploadImage(input, opts = {}) {
    return this._uploadMedia(input, 'image', opts);
  }

  async uploadVideo(input, opts = {}) {
    return this._uploadMedia(input, 'video', opts);
  }

  async uploadAudio(input, opts = {}) {
    return this._uploadMedia(input, 'audio', opts);
  }

  async submitVideoGeneration(params = {}) {
    const projectId = await this.ensureProjectId();
    const allowLocalFiles = params.allowLocalFiles !== false;

    const uploadedFirstFrame = params.firstFrame ? await this.uploadImage(params.firstFrame, { allowLocalFiles }) : null;
    const uploadedLastFrame = params.lastFrame ? await this.uploadImage(params.lastFrame, { allowLocalFiles }) : null;
    const uploadedRefImages = [];
    for (const img of Array.isArray(params.referenceImages) ? params.referenceImages : []) {
      if (img) uploadedRefImages.push(await this.uploadImage(img, { allowLocalFiles }));
    }
    const uploadedRefVideos = [];
    for (const vid of Array.isArray(params.referenceVideos) ? params.referenceVideos : []) {
      if (vid) uploadedRefVideos.push(await this.uploadVideo(vid, { allowLocalFiles }));
    }
    const uploadedRefAudios = [];
    for (const aud of Array.isArray(params.referenceAudios) ? params.referenceAudios : []) {
      if (aud) uploadedRefAudios.push(await this.uploadAudio(aud, { allowLocalFiles }));
    }
    const uploadedStartVideo = params.startVideo ? await this.uploadVideo(params.startVideo, { allowLocalFiles }) : null;
    const uploadedEndVideo = params.endVideo ? await this.uploadVideo(params.endVideo, { allowLocalFiles }) : null;

    const hasOmniRefs = Boolean(
      uploadedRefImages.length > 0 ||
      uploadedRefVideos.length > 0 ||
      uploadedRefAudios.length > 0 ||
      uploadedStartVideo ||
      uploadedEndVideo
    );
    const hasFrames = Boolean(uploadedFirstFrame || uploadedLastFrame);

    let mode = 't2v';
    const orderedRefs = [];
    if (hasOmniRefs) {
      mode = 'm2v';
      if (uploadedFirstFrame) orderedRefs.push(uploadedFirstFrame.resourceId);
      for (const r of uploadedRefImages) orderedRefs.push(r.resourceId);
      if (uploadedLastFrame) orderedRefs.push(uploadedLastFrame.resourceId);
      if (uploadedStartVideo) orderedRefs.push(uploadedStartVideo.resourceId);
      for (const r of uploadedRefVideos) orderedRefs.push(r.resourceId);
      if (uploadedEndVideo) orderedRefs.push(uploadedEndVideo.resourceId);
      for (const r of uploadedRefAudios) orderedRefs.push(r.resourceId);
    } else if (hasFrames) {
      mode = 'first_last_frame';
      if (uploadedFirstFrame) orderedRefs.push(uploadedFirstFrame.resourceId);
      if (uploadedLastFrame) orderedRefs.push(uploadedLastFrame.resourceId);
    }

    const promptText = rewritePromptRefsForCanvasCli(params.prompt || '', {
      images: uploadedRefImages.length > 0 ? uploadedRefImages : (uploadedFirstFrame ? [uploadedFirstFrame] : []),
      videos: uploadedRefVideos,
      audios: uploadedRefAudios,
      startVideo: uploadedStartVideo,
      endVideo: uploadedEndVideo,
    });

    let liveModels = [];
    try {
      liveModels = await this.listModels({ type: 'video' });
    } catch {
      liveModels = [];
    }

    const requestedModel = params.model || 'seedance-2.5';
    const durationSec = Math.max(4, Math.min(30, Number(params.duration) || 5));
    const aspectRatio = String(params.aspectRatio || '16:9').trim();
    const { canonicalModel, resolvedResolution } = resolveCanvasCliModel(
      requestedModel,
      params.resolution || '480p',
      mode,
      liveModels
    );

    const createArgs = [
      'node',
      'create',
      'video',
      '--project-id',
      projectId,
      '--mode',
      mode,
      '--model',
      canonicalModel,
      '--resolution',
      resolvedResolution,
      '--duration',
      String(durationSec),
      '--count',
      '1',
    ];
    if (mode !== 'first_last_frame' && aspectRatio) {
      createArgs.push('--ratio', aspectRatio);
    }
    if (promptText) {
      createArgs.push('--prompt', promptText);
    } else {
      createArgs.push('--title', `Video ${Date.now()}`);
    }
    for (const resId of orderedRefs) {
      createArgs.push('--ref', `res:${resId}`);
    }

    const created = await this._run(createArgs, { timeoutMs: 45000 });
    const nodeId = created.data?.node?.nodeId;
    if (!nodeId) {
      throw new DreaminaRpcError('UPSTREAM_ERROR', '[DreaminaCLI] node create video returned no nodeId');
    }

    // Official quote -> confirm -> run flow
    const quoteRes = await this._run(['node', 'quote', '--project-id', projectId, '--node-id', nodeId], {
      timeoutMs: 30000,
    });
    const quoteData = quoteRes.data || {};
    let quotedCredits = Number(quoteData.totalMaxCredits);
    if (!Number.isFinite(quotedCredits)) {
      const est = estimateGenerationCost({ model: requestedModel, resolution: params.resolution || '480p', duration: durationSec });
      quotedCredits = est.creditsRequired;
    }

    let creditToken = null;
    if (quoteData.confirmationRequired || quotedCredits > 0) {
      const confirmRes = await this._run(
        [
          'node',
          'confirm',
          '--project-id',
          projectId,
          '--node-id',
          nodeId,
          '--credit-ceiling',
          String(Math.max(0, Math.ceil(quotedCredits))),
        ],
        { timeoutMs: 30000 }
      );
      creditToken = confirmRes.data?.creditConfirmationToken || null;
    }

    const submitId = crypto.randomUUID();
    const runArgs = [
      'node',
      'run',
      '--project-id',
      projectId,
      '--node-id',
      nodeId,
      '--submit-id',
      submitId,
    ];
    if (creditToken) {
      runArgs.push('--credit-token', creditToken);
    }

    const runRes = await this._run(runArgs, { timeoutMs: 45000 });
    const firstItem = Array.isArray(runRes.data?.items) ? runRes.data.items[0] : null;
    if (firstItem?.error) {
      throw classifyCanvasCliError(1, { error: firstItem.error }, '');
    }

    return {
      submitId: String(firstItem?.submitId || submitId),
      taskId: String(nodeId),
      historyRecordId: String(projectId),
      nodeId: String(nodeId),
      projectId: String(projectId),
      durationSec,
      resolution: String(params.resolution || '480p').toLowerCase(),
      aspectRatio,
      model: requestedModel,
      modelReqKey: canonicalModel,
      estimatedCredits: quotedCredits,
      backend: 'canvas-cli',
    };
  }

  async pollTask({ submitId, historyRecordId, timeoutMs = 1800000, pollIntervalMs = 10000 } = {}) {
    const projectId = historyRecordId || this.projectId || (await this.ensureProjectId());
    const timeoutSec = Math.max(10, Math.ceil((Number(timeoutMs) || 1800000) / 1000));
    const intervalSec = Math.max(3, Math.ceil((Number(pollIntervalMs) || 10000) / 1000));

    const res = await this._run(
      [
        'operation',
        'wait',
        String(submitId),
        '--project-id',
        String(projectId),
        '--timeout',
        `${timeoutSec}s`,
        '--interval',
        `${intervalSec}s`,
      ],
      { timeoutMs: (timeoutSec + 30) * 1000 }
    );

    const data = res.data || {};
    const resources = Array.isArray(data.resources) ? data.resources : [];
    const failedRes = resources.find((r) => String(r?.state || '').toLowerCase() === 'failed');
    if (failedRes || String(data.state || '').toLowerCase() === 'failed') {
      const msg = failedRes?.message || data.submissionError?.message || 'Dreamina CLI generation failed';
      throw new DreaminaRpcError('GENERATION_FAILED', `[DreaminaCLI] ${msg}`);
    }

    const okRes = resources.find((r) => String(r?.state || '').toLowerCase() === 'succeeded' && r.resourceId);
    if (!okRes) {
      throw new DreaminaRpcError('POLL_TIMEOUT', `[DreaminaCLI] No completed resource returned for submitId=${submitId}`, {
        retryable: true,
      });
    }

    return {
      videoUrl: `canvas-cli-resource://${projectId}/${okRes.resourceId}`,
      coverUrl: null,
      videoId: String(okRes.resourceId),
      resourceId: String(okRes.resourceId),
      projectId: String(projectId),
      width: Number(okRes.width) || null,
      height: Number(okRes.height) || null,
      sizeBytes: null,
    };
  }

  async downloadVideo(videoUrlOrResourceId, destPath) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    let projectId = this.projectId;
    let resourceId = String(videoUrlOrResourceId || '').trim();
    const schemeMatch = resourceId.match(/^canvas-cli-resource:\/\/([^/]+)\/(.+)$/);
    if (schemeMatch) {
      projectId = schemeMatch[1];
      resourceId = schemeMatch[2];
    }
    if (!projectId) {
      projectId = await this.ensureProjectId();
    }

    const res = await this._run(
      ['resource', 'download', resourceId, '--project-id', String(projectId), '--output', destPath],
      { timeoutMs: 180000 }
    );
    const outPath = res.data?.path || destPath;
    const bytes = Number(res.data?.size) || (fs.existsSync(outPath) ? fs.statSync(outPath).size : 0);
    return {
      destPath: outPath,
      bytes,
      sha256: res.data?.sha256 || null,
    };
  }
}

module.exports = {
  DEFAULT_WORKSPACE_NAME,
  DreaminaCanvasCliDriver,
  classifyCanvasCliError,
  getCliInstallHint,
  resolveCanvasCliBinary,
  resolveCanvasCliModel,
  rewritePromptRefsForCanvasCli,
};
