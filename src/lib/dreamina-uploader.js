'use strict';

/**
 * Dreamina ImageX & VOD Asset Uploader (Zero-Dependency Node 22+).
 *
 * Implements ByteDance's 4-step authenticated media upload pipelines used by
 * `dreamina.capcut.com`:
 *   - Images (`scene: 2`): `get_upload_token` -> `ApplyImageUpload` (AWS4 `imagex`)
 *     -> binary POST with `Content-CRC32` -> `CommitImageUpload`
 *   - Videos & Audios (`scene: 1`): `get_upload_token` -> `ApplyUploadInner` (AWS4 `vod`)
 *     -> binary POST with `Content-CRC32` -> `CommitUploadInner`
 *
 * When the account has a bound proxy, all external requests route through the
 * account's local loopback proxy relay so the host IP never leaks.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');

const { parseHttpResponse } = require('./egress');
const { startLocalProxyRelay } = require('./local-proxy-relay');

const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB
const DEFAULT_MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MiB
const DEFAULT_MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MiB
const DEFAULT_MAX_VIDEO_DURATION_SEC = 15;

const UPLOAD_REGION_CONFIG = Object.freeze({
  US: {
    imageHost: 'https://imagex16-normal-us-ttp.capcutapi.us',
    videoHost: 'https://vod16-normal-us-ttp.capcutapi.us',
    awsRegion: 'us-east-1',
    defaultServiceId: 'wopfjsm1ax',
    defaultSpaceName: 'dreamina',
  },
  CA: {
    imageHost: 'https://imagex16-normal-us-ttp.capcutapi.us',
    videoHost: 'https://vod16-normal-us-ttp.capcutapi.us',
    awsRegion: 'us-east-1',
    defaultServiceId: 'wopfjsm1ax',
    defaultSpaceName: 'dreamina',
  },
  DEFAULT: {
    imageHost: 'https://imagex-normal-sg.capcutapi.com',
    videoHost: 'https://vod-normal-sg.capcutapi.com',
    awsRegion: 'ap-southeast-1',
    defaultServiceId: 'wopfjsm1ax',
    defaultSpaceName: 'dreamina',
  },
});

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes standard IEEE 802.3 CRC32 as an 8-character lowercase hex string.
 *
 * @param {Buffer|Uint8Array} buf
 * @returns {string}
 */
function computeCrc32Hex(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function formatAmzDate(date = new Date()) {
  return date.toISOString().replace(/[:\-]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Computes ByteDance/Volcengine AWS4-HMAC-SHA256 `Authorization` header.
 */
function signAwsV4({
  method,
  url,
  headers = {},
  accessKeyId,
  secretAccessKey,
  sessionToken = '',
  payload = '',
  region = 'us-east-1',
  service = 'imagex',
}) {
  const u = new URL(url);
  const pathname = u.pathname || '/';
  const upperMethod = String(method || 'GET').toUpperCase();
  const timestamp = headers['x-amz-date'] || formatAmzDate();
  const date = timestamp.slice(0, 8);

  const queryPairs = [];
  u.searchParams.forEach((value, key) => {
    queryPairs.push([key, value]);
  });
  queryPairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalQueryString = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const headersToSign = { 'x-amz-date': timestamp };
  if (sessionToken) {
    headersToSign['x-amz-security-token'] = sessionToken;
  }

  let payloadHash = crypto.createHash('sha256').update('').digest('hex');
  if (upperMethod === 'POST' && payload) {
    payloadHash = crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
    headersToSign['x-amz-content-sha256'] = payloadHash;
  }

  const sortedKeys = Object.keys(headersToSign).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  const signedHeaders = sortedKeys.map((k) => k.toLowerCase()).join(';');
  const canonicalHeaders = sortedKeys.map((k) => `${k.toLowerCase()}:${String(headersToSign[k]).trim()}\n`).join('');

  const canonicalRequest = [
    upperMethod,
    pathname,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    timestamp,
    credentialScope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');

  const kDate = crypto.createHmac('sha256', `AWS4${secretAccessKey}`).update(date).digest();
  const kRegion = crypto.createHmac('sha256', kDate).update(region).digest();
  const kService = crypto.createHmac('sha256', kRegion).update(service).digest();
  const kSigning = crypto.createHmac('sha256', kService).update('aws4_request').digest();
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

function normalizeHostUrl(raw, fallback) {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, '');
  return `https://${s.replace(/\/+$/, '')}`;
}

function resolveUploadEndpoints(region = 'US', tokenData = {}) {
  const cc = String(region || 'US').trim().toUpperCase();
  const base = cc === 'US' || cc === 'CA' ? UPLOAD_REGION_CONFIG[cc] : UPLOAD_REGION_CONFIG.DEFAULT;
  const serverDomain = tokenData?.upload_domain ? normalizeHostUrl(tokenData.upload_domain, '') : '';
  const serverRegion = tokenData?.region && /^[a-z]+-[a-z]+-\d+$/i.test(String(tokenData.region))
    ? String(tokenData.region).trim()
    : base.awsRegion;

  return {
    imageHost: serverDomain || base.imageHost,
    videoHost: serverDomain || base.videoHost,
    awsRegion: serverRegion,
    serviceId: String(tokenData?.service_id || tokenData?.space_name || base.defaultServiceId),
    spaceName: String(tokenData?.space_name || tokenData?.service_id || base.defaultSpaceName),
  };
}

function isBlockedPrivateHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/**
 * Resolves a media input (URL, data URI, local file path, Buffer, or already-uploaded descriptor)
 * into either a ready-to-upload `{ buffer, filename, mimeType }` or `{ alreadyUploaded }`.
 */
async function resolveMediaInput(input, options = {}) {
  const maxBytes = Number(options.maxBytes) || DEFAULT_MAX_VIDEO_BYTES;
  const allowLocalFiles = options.allowLocalFiles !== false;
  const allowPrivateUrls = Boolean(options.allowPrivateUrls);
  const fetchFn = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;

  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (buf.length === 0) throw new Error('Media buffer is empty');
    if (buf.length > maxBytes) throw new Error(`Media size ${buf.length} exceeds limit of ${maxBytes} bytes`);
    return { buffer: buf, filename: 'upload.bin', mimeType: 'application/octet-stream' };
  }

  if (input && typeof input === 'object') {
    if (input.imageUri || input.image_uri || (input.uri && !input.vid && !input.url && !input.filePath && !input.dataUri && !input.base64)) {
      const uri = String(input.imageUri || input.image_uri || input.uri);
      return {
        alreadyUploaded: {
          kind: 'image',
          uri,
          imageUri: uri,
          width: Number(input.width) || 0,
          height: Number(input.height) || 0,
          format: String(input.format || ''),
        },
      };
    }
    if (input.vid) {
      const dur = Number(input.duration) || Number(input.videoMeta?.duration) || 0;
      const durMs = Number(input.durationMs) || (dur > 0 ? Math.round(dur * 1000) : 0);
      return {
        alreadyUploaded: {
          kind: input.kind || 'video',
          vid: String(input.vid),
          uri: String(input.uri || ''),
          width: Number(input.width || input.videoMeta?.width) || 0,
          height: Number(input.height || input.videoMeta?.height) || 0,
          duration: dur,
          durationMs: durMs,
          fps: Number(input.fps) || 0,
          format: String(input.format || input.videoMeta?.format || ''),
          codec: String(input.codec || input.videoMeta?.codec || ''),
        },
      };
    }
    const inner = input.url || input.dataUri || input.filePath || input.path || input.base64;
    if (typeof inner === 'string') {
      return resolveMediaInput(inner, options);
    }
    throw new Error('Unsupported media input object (expected url, dataUri, filePath, base64, imageUri, or vid)');
  }

  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('Media input must be a non-empty URL, data URI, file path, Buffer, or uploaded descriptor');
  }

  const trimmed = input.trim();

  // 1. Base64 Data URI
  const dataUriMatch = trimmed.match(/^data:([^;,\s]+)?;base64,([A-Za-z0-9+/=\s]+)$/i);
  if (dataUriMatch) {
    const buf = Buffer.from(dataUriMatch[2].replace(/\s+/g, ''), 'base64');
    if (buf.length === 0) throw new Error('Decoded base64 data URI is empty');
    if (buf.length > maxBytes) throw new Error(`Decoded data URI (${buf.length} bytes) exceeds limit (${maxBytes} bytes)`);
    return { buffer: buf, filename: 'inline.bin', mimeType: dataUriMatch[1] || 'application/octet-stream' };
  }

  // 2. Remote HTTP(S) URL
  if (/^https?:\/\//i.test(trimmed)) {
    const u = new URL(trimmed);
    if (!allowPrivateUrls && isBlockedPrivateHost(u.hostname)) {
      throw new Error(`Refusing to fetch media from private/loopback host: ${u.hostname}`);
    }
    const resp = await fetchFn(trimmed, { method: 'GET' });
    if (!resp.ok) {
      throw new Error(`Failed to fetch media URL (${resp.status}): ${trimmed}`);
    }
    const contentLen = Number(resp.headers?.get?.('content-length') || 0);
    if (contentLen > maxBytes) {
      throw new Error(`Remote media size (${contentLen} bytes) exceeds limit (${maxBytes} bytes)`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length === 0) throw new Error(`Remote media URL returned empty body: ${trimmed}`);
    if (buf.length > maxBytes) throw new Error(`Remote media size (${buf.length} bytes) exceeds limit (${maxBytes} bytes)`);
    const mimeType = resp.headers?.get?.('content-type') || 'application/octet-stream';
    const filename = path.basename(u.pathname || '') || 'remote.bin';
    return { buffer: buf, filename, mimeType };
  }

  // 3. Local file path (`file://...` or filesystem path)
  if (allowLocalFiles) {
    let localPath = trimmed;
    if (/^file:\/\//i.test(trimmed)) {
      localPath = decodeURIComponent(new URL(trimmed).pathname);
      if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(localPath)) {
        localPath = localPath.slice(1);
      }
    }
    if (fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
      const stat = fs.statSync(localPath);
      if (stat.size === 0) throw new Error(`Local media file is empty: ${localPath}`);
      if (stat.size > maxBytes) throw new Error(`Local media file (${stat.size} bytes) exceeds limit (${maxBytes} bytes)`);
      return {
        buffer: fs.readFileSync(localPath),
        filename: path.basename(localPath),
        mimeType: 'application/octet-stream',
      };
    }
  }

  // 4. Raw base64 fallback (only if long valid base64 without whitespace/slashes-as-path)
  if (trimmed.length >= 64 && /^[A-Za-z0-9+/]+=*$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length > 0 && buf.length <= maxBytes) {
      return { buffer: buf, filename: 'raw-base64.bin', mimeType: 'application/octet-stream' };
    }
  }

  throw new Error(`Could not resolve media input as URL, data URI, or readable local file: ${trimmed.slice(0, 120)}`);
}

async function rawHttpRequestViaRelay({ method, url, headers = {}, body = null, relayPort, timeoutMs = 60000 }) {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  const port = Number(u.port) || (isHttps ? 443 : 80);

  const sock = net.connect(relayPort, '127.0.0.1');
  sock.setTimeout(timeoutMs);
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
    sock.once('timeout', () => reject(new Error('Proxy relay connect timeout during media upload')));
  });

  sock.write(`CONNECT ${u.hostname}:${port} HTTP/1.1\r\nHost: ${u.hostname}:${port}\r\n\r\n`);
  const connectResp = await new Promise((resolve, reject) => {
    sock.once('data', resolve);
    sock.once('error', reject);
    sock.once('timeout', () => reject(new Error('Proxy relay CONNECT timeout during media upload')));
  });
  if (!/^HTTP\/1\.[01] 200\b/i.test(connectResp.toString('latin1'))) {
    sock.destroy();
    throw new Error('Proxy CONNECT tunnel rejected during media upload');
  }

  const transport = isHttps
    ? await new Promise((resolve, reject) => {
        const t = tls.connect({ socket: sock, servername: u.hostname }, () => resolve(t));
        t.once('error', reject);
      })
    : sock;
  transport.setTimeout(timeoutMs);

  const bodyBuf =
    body == null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
      ? body
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');

  const hdrLines = [
    `${String(method || 'GET').toUpperCase()} ${u.pathname}${u.search} HTTP/1.1`,
    `Host: ${u.host}`,
    'Accept-Encoding: identity',
    'Connection: close',
  ];
  let hasContentLength = false;
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    if (k.toLowerCase() === 'content-length') hasContentLength = true;
    hdrLines.push(`${k}: ${v}`);
  }
  if (!hasContentLength && (bodyBuf.length > 0 || String(method).toUpperCase() === 'POST')) {
    hdrLines.push(`Content-Length: ${bodyBuf.length}`);
  }
  transport.write(`${hdrLines.join('\r\n')}\r\n\r\n`);
  if (bodyBuf.length > 0) {
    transport.write(bodyBuf);
  }

  const chunks = [];
  for await (const c of transport) chunks.push(c);
  const parsed = parseHttpResponse(Buffer.concat(chunks));
  const text = parsed.body.toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return {
    status: parsed.statusCode,
    ok: parsed.statusCode >= 200 && parsed.statusCode < 300,
    json,
    text,
  };
}

async function performUploadHttp({ method, url, headers = {}, body = null, proxyUrl = null, httpRequest = null }) {
  if (typeof httpRequest === 'function') {
    return httpRequest({ method, url, headers, body });
  }
  if (proxyUrl) {
    const relay = await startLocalProxyRelay(proxyUrl, { timeoutMs: 25000 });
    try {
      return await rawHttpRequestViaRelay({ method, url, headers, body, relayPort: relay.port });
    } finally {
      await relay.close();
    }
  }
  const resp = await fetch(url, {
    method,
    headers,
    ...(body != null ? { body } : {}),
  });
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: resp.status, ok: resp.ok, json, text };
}

/**
 * Uploads an image (URL, data URI, local file, Buffer, or already-uploaded descriptor)
 * to Dreamina ImageX (`scene: 2`) and returns `{ uri, imageUri, width, height, format }`.
 */
async function uploadImageToDreamina({
  rpc,
  input,
  proxyUrl = null,
  allowLocalFiles = true,
  allowPrivateUrls = false,
  fetchImpl = null,
  httpRequest = null,
}) {
  const resolved = await resolveMediaInput(input, {
    maxBytes: DEFAULT_MAX_IMAGE_BYTES,
    allowLocalFiles,
    allowPrivateUrls,
    fetchImpl,
  });
  if (resolved.alreadyUploaded) {
    return resolved.alreadyUploaded;
  }

  const imageBuffer = resolved.buffer;
  const fileSize = imageBuffer.length;
  const crc32 = computeCrc32Hex(imageBuffer);

  // Step 1: Authenticated upload STS token via browser tab (webmssdk signed)
  const tokenData = await rpc.getUploadToken(2);
  const accessKeyId = tokenData?.access_key_id;
  const secretAccessKey = tokenData?.secret_access_key;
  const sessionToken = tokenData?.session_token;
  if (!accessKeyId || !secretAccessKey || !sessionToken) {
    throw new Error('[DreaminaUploader] get_upload_token(scene=2) missing STS credentials');
  }

  const ep = resolveUploadEndpoints(rpc.region || 'US', tokenData);
  const randomStr = crypto.randomBytes(6).toString('hex').slice(0, 10);
  const applyUrl =
    `${ep.imageHost}/?Action=ApplyImageUpload&Version=2018-08-01` +
    `&ServiceId=${encodeURIComponent(ep.serviceId)}&FileSize=${fileSize}&s=${randomStr}&device_platform=web`;

  // Step 2: ApplyImageUpload (AWS4-HMAC-SHA256, service=imagex)
  const amzDate = formatAmzDate();
  const applyAuth = signAwsV4({
    method: 'GET',
    url: applyUrl,
    headers: { 'x-amz-date': amzDate, 'x-amz-security-token': sessionToken },
    accessKeyId,
    secretAccessKey,
    sessionToken,
    payload: '',
    region: ep.awsRegion,
    service: 'imagex',
  });

  const applyRes = await performUploadHttp({
    method: 'GET',
    url: applyUrl,
    headers: {
      Accept: '*/*',
      Authorization: applyAuth,
      Origin: 'https://dreamina.capcut.com',
      Referer: 'https://dreamina.capcut.com/ai-tool/generate',
      'x-amz-date': amzDate,
      'x-amz-security-token': sessionToken,
    },
    proxyUrl,
    httpRequest,
  });
  if (!applyRes.ok || applyRes.json?.ResponseMetadata?.Error) {
    throw new Error(
      `[DreaminaUploader] ApplyImageUpload failed (${applyRes.status}): ${JSON.stringify(applyRes.json?.ResponseMetadata?.Error || applyRes.text?.slice(0, 300))}`
    );
  }

  const uploadAddress = applyRes.json?.Result?.UploadAddress;
  const storeInfo = uploadAddress?.StoreInfos?.[0];
  const uploadHost = uploadAddress?.UploadHosts?.[0];
  if (!storeInfo?.StoreUri || !storeInfo?.Auth || !uploadHost || !uploadAddress?.SessionKey) {
    throw new Error('[DreaminaUploader] ApplyImageUpload returned incomplete UploadAddress');
  }

  // Step 3: Binary POST to TOS upload node with Content-CRC32
  const uploadUrl = `https://${uploadHost}/upload/v1/${storeInfo.StoreUri}`;
  const putRes = await performUploadHttp({
    method: 'POST',
    url: uploadUrl,
    headers: {
      Accept: '*/*',
      Authorization: storeInfo.Auth,
      'Content-CRC32': crc32,
      'Content-Disposition': `attachment; filename="${resolved.filename.replace(/"/g, '')}"`,
      'Content-Type': 'application/octet-stream',
      Origin: 'https://dreamina.capcut.com',
      Referer: 'https://dreamina.capcut.com/ai-tool/generate',
    },
    body: imageBuffer,
    proxyUrl,
    httpRequest,
  });
  if (!putRes.ok) {
    throw new Error(`[DreaminaUploader] Image binary upload failed (${putRes.status}): ${(putRes.text || '').slice(0, 300)}`);
  }

  // Step 4: CommitImageUpload
  const commitUrl = `${ep.imageHost}/?Action=CommitImageUpload&Version=2018-08-01&ServiceId=${encodeURIComponent(ep.serviceId)}`;
  const commitPayload = JSON.stringify({ SessionKey: uploadAddress.SessionKey });
  const commitDate = formatAmzDate();
  const payloadHash = crypto.createHash('sha256').update(commitPayload, 'utf8').digest('hex');
  const commitAuth = signAwsV4({
    method: 'POST',
    url: commitUrl,
    headers: {
      'x-amz-date': commitDate,
      'x-amz-security-token': sessionToken,
      'x-amz-content-sha256': payloadHash,
    },
    accessKeyId,
    secretAccessKey,
    sessionToken,
    payload: commitPayload,
    region: ep.awsRegion,
    service: 'imagex',
  });

  const commitRes = await performUploadHttp({
    method: 'POST',
    url: commitUrl,
    headers: {
      Accept: '*/*',
      Authorization: commitAuth,
      'Content-Type': 'application/json',
      Origin: 'https://dreamina.capcut.com',
      Referer: 'https://dreamina.capcut.com/ai-tool/generate',
      'x-amz-date': commitDate,
      'x-amz-security-token': sessionToken,
      'x-amz-content-sha256': payloadHash,
    },
    body: commitPayload,
    proxyUrl,
    httpRequest,
  });
  if (!commitRes.ok || commitRes.json?.ResponseMetadata?.Error) {
    throw new Error(
      `[DreaminaUploader] CommitImageUpload failed (${commitRes.status}): ${JSON.stringify(commitRes.json?.ResponseMetadata?.Error || commitRes.text?.slice(0, 300))}`
    );
  }

  const firstResult = commitRes.json?.Result?.Results?.[0];
  if (!firstResult?.Uri || (firstResult.UriStatus !== undefined && firstResult.UriStatus !== 2000)) {
    throw new Error(`[DreaminaUploader] CommitImageUpload invalid result: ${JSON.stringify(firstResult || commitRes.json)}`);
  }

  const plugin = commitRes.json?.Result?.PluginResult?.[0] || {};
  return {
    kind: 'image',
    uri: firstResult.Uri,
    imageUri: firstResult.Uri,
    width: Number(plugin.ImageWidth) || 0,
    height: Number(plugin.ImageHeight) || 0,
    format: String(plugin.ImageFormat || ''),
    sizeBytes: fileSize,
  };
}

/**
 * Uploads a video (`fileType='video'`) or audio (`fileType='audio'`) asset to Dreamina VOD
 * (`scene: 1`) and returns `{ vid, uri, width, height, duration, durationMs, fps, format, codec }`.
 */
async function uploadVodMediaToDreamina({
  rpc,
  input,
  fileType = 'video',
  maxDurationSec = DEFAULT_MAX_VIDEO_DURATION_SEC,
  proxyUrl = null,
  allowLocalFiles = true,
  allowPrivateUrls = false,
  fetchImpl = null,
  httpRequest = null,
}) {
  const normalizedType = fileType === 'audio' ? 'audio' : 'video';
  const resolved = await resolveMediaInput(input, {
    maxBytes: normalizedType === 'audio' ? DEFAULT_MAX_AUDIO_BYTES : DEFAULT_MAX_VIDEO_BYTES,
    allowLocalFiles,
    allowPrivateUrls,
    fetchImpl,
  });
  if (resolved.alreadyUploaded) {
    return { ...resolved.alreadyUploaded, kind: normalizedType };
  }

  const mediaBuffer = resolved.buffer;
  const fileSize = mediaBuffer.length;
  const crc32 = computeCrc32Hex(mediaBuffer);

  // Step 1: Authenticated VOD upload token (`scene: 1`)
  const tokenData = await rpc.getUploadToken(1);
  const accessKeyId = tokenData?.access_key_id;
  const secretAccessKey = tokenData?.secret_access_key;
  const sessionToken = tokenData?.session_token;
  if (!accessKeyId || !secretAccessKey || !sessionToken) {
    throw new Error('[DreaminaUploader] get_upload_token(scene=1) missing VOD STS credentials');
  }

  const ep = resolveUploadEndpoints(rpc.region || 'US', tokenData);
  const randomStr = crypto.randomBytes(6).toString('hex').slice(0, 10);
  const applyUrl =
    `${ep.videoHost}/?Action=ApplyUploadInner&Version=2020-11-19` +
    `&SpaceName=${encodeURIComponent(ep.spaceName)}&FileType=${normalizedType}&IsInner=1&FileSize=${fileSize}&s=${randomStr}`;

  // Step 2: ApplyUploadInner (AWS4-HMAC-SHA256, service=vod)
  const amzDate = formatAmzDate();
  const applyAuth = signAwsV4({
    method: 'GET',
    url: applyUrl,
    headers: { 'x-amz-date': amzDate, 'x-amz-security-token': sessionToken },
    accessKeyId,
    secretAccessKey,
    sessionToken,
    payload: '',
    region: ep.awsRegion,
    service: 'vod',
  });

  const applyRes = await performUploadHttp({
    method: 'GET',
    url: applyUrl,
    headers: {
      Accept: '*/*',
      Authorization: applyAuth,
      Origin: 'https://dreamina.capcut.com',
      Referer: 'https://dreamina.capcut.com/ai-tool/generate',
      'x-amz-date': amzDate,
      'x-amz-security-token': sessionToken,
    },
    proxyUrl,
    httpRequest,
  });
  if (!applyRes.ok || applyRes.json?.ResponseMetadata?.Error) {
    throw new Error(
      `[DreaminaUploader] ApplyUploadInner failed (${applyRes.status}): ${JSON.stringify(applyRes.json?.ResponseMetadata?.Error || applyRes.text?.slice(0, 300))}`
    );
  }

  const uploadNode = applyRes.json?.Result?.InnerUploadAddress?.UploadNodes?.[0];
  const storeInfo = uploadNode?.StoreInfos?.[0];
  if (!uploadNode?.UploadHost || !uploadNode?.SessionKey || !storeInfo?.StoreUri || !storeInfo?.Auth) {
    throw new Error('[DreaminaUploader] ApplyUploadInner returned incomplete UploadNodes');
  }

  // Step 3: Binary POST to VOD edge node
  const uploadUrl = `https://${uploadNode.UploadHost}/upload/v1/${storeInfo.StoreUri}`;
  const putRes = await performUploadHttp({
    method: 'POST',
    url: uploadUrl,
    headers: {
      Accept: '*/*',
      Authorization: storeInfo.Auth,
      'Content-CRC32': crc32,
      'Content-Type': 'application/octet-stream',
      Origin: 'https://dreamina.capcut.com',
      Referer: 'https://dreamina.capcut.com/ai-tool/generate',
    },
    body: mediaBuffer,
    proxyUrl,
    httpRequest,
  });
  if (!putRes.ok || (putRes.json && putRes.json.code !== undefined && putRes.json.code !== 2000)) {
    throw new Error(
      `[DreaminaUploader] VOD binary upload failed (${putRes.status}): ${JSON.stringify(putRes.json || putRes.text?.slice(0, 300))}`
    );
  }

  // Step 4: CommitUploadInner
  const commitUrl = `${ep.videoHost}/?Action=CommitUploadInner&Version=2020-11-19&SpaceName=${encodeURIComponent(ep.spaceName)}`;
  const commitPayload = JSON.stringify({ SessionKey: uploadNode.SessionKey, Functions: [] });
  const commitDate = formatAmzDate();
  const payloadHash = crypto.createHash('sha256').update(commitPayload, 'utf8').digest('hex');
  const commitAuth = signAwsV4({
    method: 'POST',
    url: commitUrl,
    headers: {
      'x-amz-date': commitDate,
      'x-amz-security-token': sessionToken,
      'x-amz-content-sha256': payloadHash,
    },
    accessKeyId,
    secretAccessKey,
    sessionToken,
    payload: commitPayload,
    region: ep.awsRegion,
    service: 'vod',
  });

  const commitRes = await performUploadHttp({
    method: 'POST',
    url: commitUrl,
    headers: {
      Accept: '*/*',
      Authorization: commitAuth,
      'Content-Type': 'application/json',
      Origin: 'https://dreamina.capcut.com',
      Referer: 'https://dreamina.capcut.com/ai-tool/generate',
      'x-amz-date': commitDate,
      'x-amz-security-token': sessionToken,
      'x-amz-content-sha256': payloadHash,
    },
    body: commitPayload,
    proxyUrl,
    httpRequest,
  });
  if (!commitRes.ok || commitRes.json?.ResponseMetadata?.Error) {
    throw new Error(
      `[DreaminaUploader] CommitUploadInner failed (${commitRes.status}): ${JSON.stringify(commitRes.json?.ResponseMetadata?.Error || commitRes.text?.slice(0, 300))}`
    );
  }

  const firstResult = commitRes.json?.Result?.Results?.[0];
  const vid = firstResult?.Vid || uploadNode.Vid;
  if (!vid) {
    throw new Error(`[DreaminaUploader] CommitUploadInner missing Vid: ${JSON.stringify(firstResult || commitRes.json)}`);
  }

  const meta = firstResult?.VideoMeta || firstResult?.AudioMeta || {};
  const durationSec = Number(meta.Duration) || 0;
  if (normalizedType === 'video' && maxDurationSec > 0 && durationSec > maxDurationSec) {
    throw Object.assign(
      new Error(`Reference video duration ${durationSec.toFixed(2)}s exceeds Dreamina limit (${maxDurationSec}s)`),
      { code: 'VIDEO_DURATION_EXCEEDED', statusCode: 400 }
    );
  }

  return {
    kind: normalizedType,
    vid: String(vid),
    uri: String(meta.Uri || storeInfo.StoreUri || ''),
    width: Number(meta.Width) || 0,
    height: Number(meta.Height) || 0,
    duration: durationSec,
    durationMs: Math.round(durationSec * 1000),
    fps: Number(meta.Fps) || 0,
    bitrate: Number(meta.Bitrate) || 0,
    format: String(meta.Format || ''),
    codec: String(meta.Codec || ''),
    size: Number(meta.Size) || fileSize,
    md5: String(meta.Md5 || ''),
  };
}

module.exports = {
  UPLOAD_REGION_CONFIG,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_VIDEO_BYTES,
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_MAX_VIDEO_DURATION_SEC,
  computeCrc32Hex,
  signAwsV4,
  resolveUploadEndpoints,
  isBlockedPrivateHost,
  resolveMediaInput,
  uploadImageToDreamina,
  uploadVodMediaToDreamina,
};
