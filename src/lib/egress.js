'use strict';

/**
 * Shared egress / proxy configuration layer.
 *
 * SYNC NOTE: this file exists byte-identically in two repos -
 *   gemini-nicer-maker/lib/egress.js  and  veoforge/lib/egress.js
 * They are separate deployments with no shared package, so the copy is
 * intentional. Edit one, copy it to the other; the files should always hash the
 * same.
 *
 * WHY THIS EXISTS
 * ---------------
 * The point of egress control here is *per-worker diversity*: N concurrent
 * browser workers exiting on N different public IPs, so throughput scales
 * without every request landing on one address.
 *
 * The hard constraint that shapes the whole API: Patchright/Playwright's
 * per-context `proxy` option speaks HTTP and SOCKS only. It CANNOT bind a
 * WireGuard/OpenVPN tunnel. eduVPN (HTWD) moves *all* host traffic, so pointing
 * workers at it directly gives every worker the SAME exit IP. That is the exact
 * failure this module is built to make impossible to do by accident.
 *
 * Three kinds, and what each can actually do:
 *
 *   'direct'    - no proxy. Worker exits on the host's current public IP,
 *                 whatever lib/vpn-egress.js last switched that to.
 *                 Per-worker diversity: NO (all workers share it).
 *
 *   'proxy'     - an HTTP/SOCKS URL applied per browser context. This is the
 *                 only kind that gives true per-worker diversity out of the box.
 *                 Per-worker diversity: YES.
 *
 *   'interface' - a *named host-level egress* (eduVPN / WireGuard / a second
 *                 tunnel) reached through a local SOCKS/HTTP listener that is
 *                 bound to that interface. One listener per interface:
 *                   wg-htwd  -> socks5://127.0.0.1:1081
 *                   wg-htwd2 -> socks5://127.0.0.1:1082
 *                   direct   -> socks5://127.0.0.1:1080
 *                 With a listener, this behaves exactly like 'proxy' and DOES
 *                 give per-worker diversity. Without one (`hostGlobal: true`)
 *                 it is a host-global switch and gives NONE - resolveEgress
 *                 returns proxy:null and describe() says so in capitals.
 *
 * COMPOSITION WITH lib/vpn-egress.js
 * ----------------------------------
 * lib/vpn-egress.js is the host-global switch: it shells out to
 * /opt/veo-proxy/egress.sh and moves the whole machine's route. This module
 * does not duplicate, wrap, or replace it and deliberately does not require()
 * it (veoforge has no copy of it). A host-global profile simply carries
 * `hostGlobalMode`, the mode string a caller hands to vpnEgress.rotate().
 * Everything else here is per-context and composes underneath whatever global
 * mode is currently active.
 *
 * SECRETS
 * -------
 * Proxy credentials are secrets. They are never logged, never placed in
 * `label`, and never interpolated into an error message - every string that
 * leaves this module goes through redact(). There is a documented history in
 * this repo of credentials landing in source and logs; do not add to it.
 *
 * No npm dependencies. A SOCKS listener is host infrastructure the operator
 * runs (see docs/egress.md), not something installed here.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

const KINDS = Object.freeze(['direct', 'proxy', 'interface']);

// Schemes we will hand to Chromium. socks5h/socks4a are accepted as input and
// normalised, because Chromium does not know those spellings even though
// socks5:// already performs remote DNS resolution.
const SCHEME_ALIASES = Object.freeze({
  'http:': 'http',
  'https:': 'https',
  'socks5:': 'socks5',
  'socks5h:': 'socks5',
  'socks4:': 'socks4',
  'socks4a:': 'socks4'
});

const PROFILES_ENV_VAR = 'EGRESS_PROFILES_FILE';
const DEFAULT_PROFILES_FILE = path.join(__dirname, '..', 'profiles', 'egress.json');

const DEFAULT_CHECK_URL = 'https://api.ipify.org/?format=json';
const DEFAULT_CHECK_TIMEOUT_MS = 10000;
const MAX_CHECK_BODY_BYTES = 64 * 1024;

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_RE = /^[0-9a-f:]{2,45}$/i;

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

class EgressError extends Error {
  constructor(message, code) {
    super(redact(message));
    this.name = 'EgressError';
    this.code = code || 'EGRESS_ERROR';
  }
}

class InvalidEgressSpecError extends EgressError {
  constructor(message) {
    super(message, 'INVALID_EGRESS_SPEC');
    this.name = 'InvalidEgressSpecError';
  }
}

class UnknownEgressProfileError extends EgressError {
  constructor(name, known) {
    super(
      `Unknown egress profile "${String(name)}". Known profiles: ${known.length ? known.join(', ') : '(none - profiles/egress.json missing or empty)'}`,
      'UNKNOWN_EGRESS_PROFILE'
    );
    this.name = 'UnknownEgressProfileError';
    this.profileName = String(name);
  }
}

class MalformedEgressProfilesError extends EgressError {
  constructor(file, detail) {
    super(`Egress profile registry ${file} is unusable: ${detail}`, 'MALFORMED_EGRESS_PROFILES');
    this.name = 'MalformedEgressProfilesError';
    this.file = file;
  }
}

class EgressCheckError extends EgressError {
  constructor(message, code) {
    super(message, code || 'EGRESS_CHECK_FAILED');
    this.name = 'EgressCheckError';
  }
}

/* -------------------------------------------------------------------------- */
/* Redaction                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Strips userinfo out of anything that looks like a URL or a `user:pass@host`
 * pair. Applied to every label and every error message this module produces.
 * Not a security boundary on its own - the real rule is "never interpolate a
 * password" - but it catches the case where a whole spec string is echoed back.
 */
function redact(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/\/\/[^/@\s]*@/g, '//<redacted>@')
    .replace(/(^|[\s(=[,])[^\s/@]+:[^\s/@]*@/g, '$1<redacted>@');
}

/* -------------------------------------------------------------------------- */
/* Spec parsing                                                                */
/* -------------------------------------------------------------------------- */

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Parses a proxy endpoint string into Playwright's shape.
 *
 * Playwright wants credentials as separate `username`/`password` fields, NOT
 * embedded in `server`, so `http://u:p@host:8000` is split apart here. An
 * explicit port is required: a missing port silently becomes :80 in Chromium,
 * and a worker quietly exiting on the wrong port is exactly the misroute this
 * module exists to prevent.
 *
 * @returns {{server:string, username?:string, password?:string, scheme:string, warnings:string[]}}
 */
function parseProxyUrl(raw, where) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidEgressSpecError(`${where} must be a non-empty string`);
  }
  const warnings = [];
  let text = raw.trim();

  if (!text.includes('://')) {
    text = `http://${text}`;
    warnings.push('no scheme given, assuming http:// (write socks5:// explicitly if that is what you meant)');
  }

  let url;
  try {
    url = new URL(text);
  } catch (err) {
    throw new InvalidEgressSpecError(`${where} "${redact(raw)}" is not a valid URL`);
  }

  const scheme = SCHEME_ALIASES[url.protocol];
  if (!scheme) {
    throw new InvalidEgressSpecError(
      `${where} uses unsupported scheme "${url.protocol.replace(':', '')}". ` +
      `Supported: http, https, socks4, socks4a, socks5, socks5h. ` +
      `A WireGuard/OpenVPN tunnel is NOT a proxy scheme - use a named "interface" profile instead.`
    );
  }
  if (url.protocol === 'socks5h:' || url.protocol === 'socks4a:') {
    warnings.push(`scheme ${url.protocol.replace(':', '')} normalised to ${scheme} for Chromium (remote DNS is already the default)`);
  }
  if (!url.hostname) {
    throw new InvalidEgressSpecError(`${where} "${redact(raw)}" has no host`);
  }
  if (!url.port) {
    throw new InvalidEgressSpecError(
      `${where} "${redact(raw)}" has no port. An explicit port is required so a ` +
      `misconfigured endpoint fails loudly instead of silently defaulting to :80.`
    );
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new InvalidEgressSpecError(`${where} port must be 1-65535, got "${url.port}"`);
  }
  if (url.pathname && url.pathname !== '/' && url.pathname !== '') {
    throw new InvalidEgressSpecError(`${where} "${redact(raw)}" must not have a path`);
  }

  const out = {
    scheme,
    server: `${scheme}://${url.hostname}:${port}`,
    warnings
  };
  if (url.username) out.username = decodeURIComponent(url.username);
  if (url.password) out.password = decodeURIComponent(url.password);
  return out;
}

/**
 * Normalises a {server, username, password, bypass} object into Playwright's
 * shape. `server` itself may carry credentials; if it does, they are split out.
 * Setting the same credential in both places with two different values is
 * refused rather than silently resolved - guessing which one the operator meant
 * is how a worker ends up authenticating as somebody else.
 */
function parseProxyObject(obj, where) {
  const { server, username, password, bypass, ...rest } = obj;
  const unknown = Object.keys(rest);
  if (unknown.length) {
    throw new InvalidEgressSpecError(`${where} has unsupported field(s): ${unknown.join(', ')}`);
  }
  const parsed = parseProxyUrl(server, `${where}.server`);
  const warnings = parsed.warnings.slice();

  for (const [k, v] of Object.entries({ username, password })) {
    if (v !== undefined && v !== null && typeof v !== 'string') {
      throw new InvalidEgressSpecError(`${where}.${k} must be a string when present`);
    }
    if (typeof v === 'string' && parsed[k] !== undefined && parsed[k] !== v) {
      throw new InvalidEgressSpecError(
        `${where} sets ${k} both inside server and as its own field, and they disagree. ` +
        `Pick one.`
      );
    }
  }
  if (bypass !== undefined && bypass !== null && typeof bypass !== 'string') {
    throw new InvalidEgressSpecError(`${where}.bypass must be a string when present`);
  }

  const out = { server: parsed.server };
  const user = typeof username === 'string' ? username : parsed.username;
  const pass = typeof password === 'string' ? password : parsed.password;
  if (user !== undefined) out.username = user;
  if (pass !== undefined) out.password = pass;
  if (typeof bypass === 'string') out.bypass = bypass;

  // Chromium does not implement SOCKS username/password authentication
  // (RFC 1929). Credentials on a socks:// endpoint are accepted here - and DO
  // work for checkEgress, which speaks SOCKS5 itself - but the browser will
  // ignore them and the connection will fail if the listener demands auth.
  if (parsed.scheme.startsWith('socks') && (out.username !== undefined || out.password !== undefined)) {
    warnings.push(
      'Chromium ignores SOCKS username/password auth - bind this listener to 127.0.0.1 ' +
      'and leave it unauthenticated, or put an authenticated HTTP proxy in front of it'
    );
  }
  return { proxy: out, scheme: parsed.scheme, warnings };
}

/** Log-safe one-token description of a proxy endpoint. Never contains secrets. */
function proxyLabel(proxy) {
  if (!proxy) return 'direct';
  const hasCreds = proxy.username !== undefined || proxy.password !== undefined;
  if (!hasCreds) return redact(proxy.server);
  const withoutScheme = proxy.server.replace(/^[a-z0-9+.-]+:\/\//i, '');
  const scheme = proxy.server.slice(0, proxy.server.length - withoutScheme.length);
  return `${scheme}<redacted>@${withoutScheme}`;
}

/* -------------------------------------------------------------------------- */
/* Named-profile registry                                                      */
/* -------------------------------------------------------------------------- */

let profileCache = null;

function profilesFile() {
  const override = process.env[PROFILES_ENV_VAR];
  if (typeof override === 'string' && override.trim()) return override.trim();
  return DEFAULT_PROFILES_FILE;
}

/**
 * Validates one registry entry. Entries are operator-authored, so every error
 * names the offending profile and field.
 */
function normaliseProfileEntry(entry, index, file) {
  const where = `profiles[${index}]`;
  if (!isPlainObject(entry)) {
    throw new MalformedEgressProfilesError(file, `${where} must be an object, got ${typeof entry}`);
  }
  const name = entry.name;
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new MalformedEgressProfilesError(
      file,
      `${where}.name must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}, got ${JSON.stringify(entry.name)}`
    );
  }
  const kind = entry.kind;
  if (!KINDS.includes(kind)) {
    throw new MalformedEgressProfilesError(
      file,
      `profile "${name}".kind must be one of ${KINDS.join(' | ')}, got ${JSON.stringify(kind)}`
    );
  }

  const out = {
    name,
    kind,
    notes: typeof entry.notes === 'string' ? entry.notes : null,
    interfaceName: null,
    hostGlobal: false,
    hostGlobalMode: null,
    proxy: null,
    warnings: []
  };

  if (kind === 'direct') {
    return out;
  }

  if (kind === 'proxy') {
    if (entry.hostGlobal === true) {
      throw new MalformedEgressProfilesError(
        file,
        `profile "${name}" is kind "proxy" but sets hostGlobal:true. A per-context proxy is never host-global; use kind "interface".`
      );
    }
    const parsed = parseProfileEndpoint(pickProxyFields(entry, name, file), `profile "${name}"`, file);
    out.proxy = parsed.proxy;
    out.warnings = parsed.warnings;
    return out;
  }

  // kind === 'interface'
  if (typeof entry.interface !== 'string' || !entry.interface.trim()) {
    throw new MalformedEgressProfilesError(
      file,
      `profile "${name}" is kind "interface" and must name the host interface or tunnel it uses, e.g. "interface": "wg-htwd"`
    );
  }
  out.interfaceName = entry.interface.trim();
  out.hostGlobal = entry.hostGlobal === true;

  if (out.hostGlobal) {
    if (entry.listener !== undefined && entry.listener !== null) {
      throw new MalformedEgressProfilesError(
        file,
        `profile "${name}" sets both hostGlobal:true and a listener. Those are the two opposite options: a listener makes it per-context, hostGlobal makes it machine-wide. Pick one.`
      );
    }
    if (entry.hostGlobalMode !== undefined && entry.hostGlobalMode !== null) {
      if (typeof entry.hostGlobalMode !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(entry.hostGlobalMode)) {
        throw new MalformedEgressProfilesError(
          file,
          `profile "${name}".hostGlobalMode must be a short lowercase mode name understood by lib/vpn-egress.js`
        );
      }
      out.hostGlobalMode = entry.hostGlobalMode;
    }
    return out;
  }

  if (typeof entry.listener !== 'string' || !entry.listener.trim()) {
    throw new MalformedEgressProfilesError(
      file,
      `profile "${name}" is kind "interface" without hostGlobal:true, so it needs a "listener" - the local SOCKS/HTTP endpoint bound to ${out.interfaceName}, e.g. "socks5://127.0.0.1:1081". Patchright cannot bind a WireGuard interface directly; only a listener makes it per-context.`
    );
  }
  const parsed = parseProfileEndpoint(
    pickProxyFields({ ...entry, server: entry.listener }, name, file),
    `profile "${name}".listener`,
    file
  );
  out.proxy = parsed.proxy;
  out.warnings = parsed.warnings;
  return out;
}

/**
 * Registry entries are operator-authored config, so a bad endpoint inside one is
 * a *registry* fault, not a caller fault. Re-tag it so the thrown error names
 * the file the operator has to go and fix.
 */
function parseProfileEndpoint(fields, where, file) {
  try {
    return parseProxyObject(fields, where);
  } catch (err) {
    if (err instanceof InvalidEgressSpecError) {
      throw new MalformedEgressProfilesError(file, err.message);
    }
    throw err;
  }
}

function pickProxyFields(entry, name, file) {
  const server = entry.server;
  if (typeof server !== 'string' || !server.trim()) {
    throw new MalformedEgressProfilesError(
      file,
      `profile "${name}" needs a "server" endpoint string, e.g. "http://gateway.example:8000"`
    );
  }
  const out = { server };
  if (entry.username !== undefined && entry.username !== null) out.username = entry.username;
  if (entry.password !== undefined && entry.password !== null) out.password = entry.password;
  if (entry.bypass !== undefined && entry.bypass !== null) out.bypass = entry.bypass;
  return out;
}

/**
 * Loads and caches profiles/egress.json. A missing file is not an error - it
 * just means no named profiles are configured. A present-but-broken file IS an
 * error, because silently ignoring it would route a worker somewhere the
 * operator did not intend.
 */
function loadProfiles(force) {
  const file = profilesFile();
  if (!force && profileCache && profileCache.file === file) return profileCache;

  const empty = { file, profiles: new Map(), exists: false };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      profileCache = empty;
      return profileCache;
    }
    throw new MalformedEgressProfilesError(file, `cannot be read (${err.message})`);
  }

  if (!raw.trim()) {
    throw new MalformedEgressProfilesError(file, 'file is empty (likely a truncated or interrupted write)');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new MalformedEgressProfilesError(file, `not valid JSON (${err.message})`);
  }
  if (!isPlainObject(parsed)) {
    throw new MalformedEgressProfilesError(file, `top level must be an object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}`);
  }
  if (!Array.isArray(parsed.profiles)) {
    throw new MalformedEgressProfilesError(file, `"profiles" must be an array, got ${typeof parsed.profiles}`);
  }

  const profiles = new Map();
  parsed.profiles.forEach((entry, i) => {
    const normalised = normaliseProfileEntry(entry, i, file);
    if (profiles.has(normalised.name)) {
      throw new MalformedEgressProfilesError(file, `duplicate profile name "${normalised.name}" at profiles[${i}]`);
    }
    profiles.set(normalised.name, normalised);
  });

  profileCache = { file, profiles, exists: true };
  return profileCache;
}

/** Drops the cached registry. Call after editing profiles/egress.json. */
function reloadProfiles() {
  profileCache = null;
  return loadProfiles(true);
}

/**
 * Every configured profile, secret-free and safe to print or serve over the API.
 */
function listProfiles() {
  const { profiles } = loadProfiles(false);
  return Array.from(profiles.values()).map((p) => ({
    name: p.name,
    kind: p.kind,
    label: profileLabel(p),
    interface: p.interfaceName,
    hostGlobal: p.hostGlobal,
    hostGlobalMode: p.hostGlobalMode,
    perContext: p.proxy !== null,
    endpoint: p.proxy ? proxyLabel(p.proxy) : null,
    notes: p.notes,
    warnings: p.warnings.slice()
  }));
}

function profileLabel(p) {
  if (p.kind === 'direct') return `${p.name} -> direct`;
  if (p.hostGlobal) return `${p.name} -> host-global:${p.hostGlobalMode || p.interfaceName}`;
  return `${p.name} -> ${proxyLabel(p.proxy)}`;
}

/* -------------------------------------------------------------------------- */
/* resolveEgress                                                               */
/* -------------------------------------------------------------------------- */

function directResult(label) {
  return {
    proxy: null,
    label: label || 'direct',
    kind: 'direct',
    hostGlobal: false,
    hostGlobalMode: null,
    perContext: false,
    profile: null,
    interfaceName: null,
    warnings: []
  };
}

/**
 * Turns any accepted spec into a launch-ready result.
 *
 *   spec: null | undefined | 'direct'
 *       | 'socks5://host:port' | 'http://user:pass@host:port'
 *       | {server, username?, password?, bypass?}
 *       | {profile: '<named>'}
 *
 *   -> { proxy: {server, username?, password?} | null,
 *        label,                 // redacted, safe to log
 *        kind: 'direct'|'proxy'|'interface',
 *        hostGlobal,            // true = machine-wide, NOT per-worker
 *        hostGlobalMode,        // mode string for lib/vpn-egress.js rotate()
 *        perContext,            // true = this really does give worker diversity
 *        profile, interfaceName, warnings }
 *
 * `proxy` is exactly the object to hand to patchright's `proxy` launch option,
 * or null when nothing should be passed.
 */
function resolveEgress(spec) {
  if (spec === null || spec === undefined) return directResult();

  if (typeof spec === 'string') {
    const trimmed = spec.trim();
    if (!trimmed) {
      throw new InvalidEgressSpecError('egress spec is an empty string; use null or "direct" for no proxy');
    }
    if (trimmed === 'direct') return directResult();
    if (/^profile:/.test(trimmed)) {
      return resolveEgress({ profile: trimmed.slice('profile:'.length) });
    }
    const parsed = parseProxyObject({ server: trimmed }, 'egress spec');
    return {
      proxy: parsed.proxy,
      label: proxyLabel(parsed.proxy),
      kind: 'proxy',
      hostGlobal: false,
      hostGlobalMode: null,
      perContext: true,
      profile: null,
      interfaceName: null,
      warnings: parsed.warnings
    };
  }

  if (!isPlainObject(spec)) {
    throw new InvalidEgressSpecError(
      `egress spec must be null, a string, or an object, got ${Array.isArray(spec) ? 'array' : typeof spec}`
    );
  }

  if (spec.profile !== undefined) {
    const extras = Object.keys(spec).filter((k) => k !== 'profile');
    if (extras.length) {
      throw new InvalidEgressSpecError(
        `egress spec {profile} cannot be combined with other field(s): ${extras.join(', ')}. ` +
        `Put those in profiles/egress.json instead.`
      );
    }
    if (typeof spec.profile !== 'string' || !spec.profile.trim()) {
      throw new InvalidEgressSpecError('egress spec .profile must be a non-empty string');
    }
    const { profiles } = loadProfiles(false);
    const found = profiles.get(spec.profile.trim());
    if (!found) throw new UnknownEgressProfileError(spec.profile, Array.from(profiles.keys()));

    return {
      proxy: found.proxy ? { ...found.proxy } : null,
      label: profileLabel(found),
      kind: found.kind,
      hostGlobal: found.hostGlobal,
      hostGlobalMode: found.hostGlobalMode,
      perContext: found.proxy !== null,
      profile: found.name,
      interfaceName: found.interfaceName,
      warnings: found.warnings.slice()
    };
  }

  if (spec.server === undefined) {
    throw new InvalidEgressSpecError(
      'egress spec object must have either {server} for an ad-hoc proxy or {profile} for a named one'
    );
  }

  const parsed = parseProxyObject(spec, 'egress spec');
  return {
    proxy: parsed.proxy,
    label: proxyLabel(parsed.proxy),
    kind: 'proxy',
    hostGlobal: false,
    hostGlobalMode: null,
    perContext: true,
    profile: null,
    interfaceName: null,
    warnings: parsed.warnings
  };
}

/**
 * One line saying what a spec will ACTUALLY do, including whether it buys you
 * per-worker diversity. Print this at launch; conflating host-global with
 * per-context is how someone ends up with 5 workers on 1 IP believing they
 * have 5.
 */
function describe(spec) {
  let r;
  try {
    r = resolveEgress(spec);
  } catch (err) {
    return `INVALID egress spec: ${redact(err.message)}`;
  }
  const suffix = r.warnings.length ? `  [warn: ${r.warnings.map(redact).join('; ')}]` : '';

  if (r.kind === 'direct') {
    return `direct - no proxy; exits on the host's current public IP, shared with every other worker and with whatever mode lib/vpn-egress.js last set. Per-worker diversity: NO.${suffix}`;
  }
  if (r.kind === 'proxy') {
    return `proxy ${r.label} - applied per browser context. Per-worker diversity: YES.${suffix}`;
  }
  if (r.hostGlobal) {
    const mode = r.hostGlobalMode ? ` via lib/vpn-egress.js rotate('${r.hostGlobalMode}')` : '';
    return `interface "${r.interfaceName}" - HOST-GLOBAL${mode}: no per-context proxy is applied, so switching it moves EVERY worker and every other process on this host onto one exit IP. Per-worker diversity: NO. To get diversity, bind a SOCKS listener to ${r.interfaceName} and give the profile a "listener" instead.${suffix}`;
  }
  return `interface "${r.interfaceName}" via local listener ${r.label} - applied per browser context. Per-worker diversity: YES, provided one listener is bound per interface and the listener is actually up (run checkEgress first).${suffix}`;
}

/* -------------------------------------------------------------------------- */
/* HTTP response parsing (pure - offline testable)                             */
/* -------------------------------------------------------------------------- */

/**
 * Minimal HTTP/1.1 response parser. We speak HTTP by hand because the check has
 * to run through a SOCKS tunnel, and Node has no built-in SOCKS client and this
 * module takes no dependencies.
 */
function parseHttpResponse(buf) {
  const sep = buf.indexOf('\r\n\r\n', 0, 'latin1');
  if (sep === -1) throw new EgressCheckError('truncated HTTP response (no header terminator)');
  const head = buf.toString('latin1', 0, sep);
  const lines = head.split('\r\n');
  const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0] || '');
  if (!m) throw new EgressCheckError(`malformed HTTP status line "${redact((lines[0] || '').slice(0, 120))}"`);
  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].indexOf(':');
    if (c === -1) continue;
    headers[lines[i].slice(0, c).trim().toLowerCase()] = lines[i].slice(c + 1).trim();
  }
  let body = buf.slice(sep + 4);
  if ((headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
    body = decodeChunkedBody(body);
  }
  return { statusCode: Number(m[1]), statusText: m[2] || '', headers, body };
}

function decodeChunkedBody(buf) {
  const parts = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i, 'latin1');
    if (nl === -1) throw new EgressCheckError('truncated chunked body (no chunk-size line)');
    const size = parseInt(buf.toString('latin1', i, nl).split(';')[0].trim(), 16);
    if (!Number.isInteger(size) || size < 0) throw new EgressCheckError('malformed chunk size');
    if (size === 0) return Buffer.concat(parts);
    const start = nl + 2;
    const end = start + size;
    if (end > buf.length) throw new EgressCheckError('truncated chunked body (chunk shorter than declared)');
    parts.push(buf.slice(start, end));
    i = end + 2;
  }
  throw new EgressCheckError('truncated chunked body (no terminating zero chunk)');
}

/** True for a syntactically plausible public-IP literal. */
function isIpLiteral(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (IPV4_RE.test(v)) return true;
  return v.includes(':') && IPV6_RE.test(v);
}

/**
 * Pulls the IP out of whatever the echo service returned. Handles
 * `{"ip":"1.2.3.4"}` (ipify/ipinfo style) and a bare `1.2.3.4` body.
 */
function parseIpBody(body) {
  const text = (Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '')).trim();
  if (!text) throw new EgressCheckError('IP echo service returned an empty body', 'EGRESS_CHECK_BAD_RESPONSE');
  if (text[0] === '{') {
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (err) {
      throw new EgressCheckError(`IP echo service returned unparseable JSON (${err.message})`, 'EGRESS_CHECK_BAD_RESPONSE');
    }
    for (const key of ['ip', 'origin', 'address', 'clientIp', 'client_ip', 'YourFuckingIPAddress']) {
      const v = obj && obj[key];
      if (typeof v === 'string' && isIpLiteral(v.split(',')[0])) return v.split(',')[0].trim();
    }
    throw new EgressCheckError('IP echo service JSON contained no recognisable IP field', 'EGRESS_CHECK_BAD_RESPONSE');
  }
  const first = text.split(/[\s,]+/)[0];
  if (isIpLiteral(first)) return first;
  throw new EgressCheckError(
    `IP echo service returned something that is not an IP: "${redact(text.slice(0, 80))}". ` +
    `A captive portal or a proxy error page looks exactly like this.`,
    'EGRESS_CHECK_BAD_RESPONSE'
  );
}

/**
 * Pure assertion, split out from the network path so it is testable offline
 * (same shape as the sibling uploader repo's stealth_preflight assertions).
 * Fails closed: a missing observation is never a pass.
 */
function assertExpectedIp(observed, expected) {
  if (!isIpLiteral(observed)) return { ok: false, reason: 'no exit IP observed (fail-closed)' };
  if (expected === undefined || expected === null) return { ok: true, reason: `exit IP ${observed}` };
  const list = Array.isArray(expected) ? expected : [expected];
  for (const e of list) {
    if (typeof e !== 'string' || !e.trim()) continue;
    const want = e.trim();
    if (want.includes('/')) {
      if (ipv4InCidr(observed, want)) return { ok: true, reason: `exit IP ${observed} is inside ${want}` };
      continue;
    }
    if (want === observed) return { ok: true, reason: `exit IP ${observed} matches expectation` };
  }
  return {
    ok: false,
    reason: `exit IP mismatch: expected ${list.join(' or ')} but this egress exits on ${observed}`
  };
}

function ipv4ToInt(ip) {
  if (!IPV4_RE.test(ip)) return null;
  return ip.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
}

function ipv4InCidr(ip, cidr) {
  const [base, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(base);
  if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

/* -------------------------------------------------------------------------- */
/* Socket plumbing for checkEgress                                             */
/* -------------------------------------------------------------------------- */

/**
 * Promise-based framed reader over a socket, used only for the proxy handshakes.
 * One `pending` request at a time; `release()` detaches every listener and
 * unshifts anything already buffered back onto the socket, so the tunnelled
 * stream can be handed straight to TLS without losing bytes.
 */
function makeReader(socket) {
  let buf = Buffer.alloc(0);
  let pending = null;
  let failure = null;

  const settle = () => {
    if (!pending) return;
    if (failure) {
      const { reject } = pending;
      pending = null;
      reject(failure);
      return;
    }
    if (pending.n !== undefined) {
      if (buf.length < pending.n) return;
      const { n, resolve } = pending;
      pending = null;
      const out = buf.slice(0, n);
      buf = buf.slice(n);
      resolve(out);
      return;
    }
    const idx = buf.indexOf(pending.needle, 0, 'latin1');
    if (idx === -1) {
      if (buf.length > pending.max) {
        const { reject } = pending;
        pending = null;
        reject(new EgressCheckError('proxy response header exceeded the size cap'));
      }
      return;
    }
    const { needle, resolve } = pending;
    pending = null;
    const out = buf.slice(0, idx + needle.length);
    buf = buf.slice(idx + needle.length);
    resolve(out);
  };

  const onData = (d) => { buf = Buffer.concat([buf, d]); settle(); };
  const onEnd = () => {
    failure = failure || new EgressCheckError('connection closed mid-handshake', 'EGRESS_CHECK_UNREACHABLE');
    settle();
  };
  const onErr = (e) => {
    failure = new EgressCheckError(`socket error: ${redact(e.message)}`, 'EGRESS_CHECK_UNREACHABLE');
    settle();
  };

  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('close', onEnd);
  socket.on('error', onErr);

  const request = (req) => new Promise((resolve, reject) => {
    if (pending) return reject(new EgressCheckError('concurrent read on the handshake reader'));
    pending = { ...req, resolve, reject };
    settle();
  });

  return {
    read: (n) => request({ n }),
    readUntil: (needle, max) => request({ needle, max }),
    release() {
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onEnd);
      socket.removeListener('error', onErr);
      socket.pause();
      const leftover = buf;
      buf = Buffer.alloc(0);
      if (leftover.length) socket.unshift(leftover);
      return leftover;
    }
  };
}

function tcpConnect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(timeoutMs);
    const fail = (msg, code) => {
      socket.destroy();
      reject(new EgressCheckError(msg, code || 'EGRESS_CHECK_UNREACHABLE'));
    };
    socket.once('connect', () => {
      socket.removeAllListeners('error');
      socket.removeAllListeners('timeout');
      socket.setTimeout(0);
      // Placeholder so a stray error between here and the next handler being
      // attached cannot become an uncaught exception and take the process down.
      socket.on('error', () => {});
      resolve(socket);
    });
    socket.once('error', (e) => fail(`cannot reach ${host}:${port} (${redact(e.message)})`));
    socket.once('timeout', () => fail(`timed out connecting to ${host}:${port}`, 'EGRESS_CHECK_TIMEOUT'));
  });
}

const SOCKS5_ERRORS = Object.freeze({
  1: 'general SOCKS server failure',
  2: 'connection not allowed by ruleset',
  3: 'network unreachable (is the tunnel this listener is bound to actually up?)',
  4: 'host unreachable',
  5: 'connection refused',
  6: 'TTL expired',
  7: 'command not supported',
  8: 'address type not supported'
});

/**
 * SOCKS5 client (RFC 1928 + RFC 1929). Hand-rolled because there is no built-in
 * and no dependency budget. Always sends the target as a domain name (ATYP 3)
 * so DNS is resolved at the far end of the tunnel - resolving locally would
 * leak the lookup onto the host's own resolver and defeat the whole point.
 */
async function socks5Handshake(socket, target, auth) {
  const reader = makeReader(socket);
  const wantAuth = typeof auth.username === 'string' && auth.username.length > 0;
  const methods = wantAuth ? [0x00, 0x02] : [0x00];
  socket.write(Buffer.from([0x05, methods.length, ...methods]));

  const greeting = await reader.read(2);
  if (greeting[0] !== 0x05) throw new EgressCheckError('SOCKS5 listener replied with a non-SOCKS5 version byte');
  if (greeting[1] === 0xff) {
    throw new EgressCheckError('SOCKS5 listener rejected all offered auth methods', 'EGRESS_CHECK_AUTH');
  }
  if (greeting[1] === 0x02) {
    if (!wantAuth) throw new EgressCheckError('SOCKS5 listener demands username/password but none was configured', 'EGRESS_CHECK_AUTH');
    const u = Buffer.from(auth.username, 'utf8');
    const p = Buffer.from(auth.password || '', 'utf8');
    socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
    const res = await reader.read(2);
    if (res[1] !== 0x00) throw new EgressCheckError('SOCKS5 username/password authentication rejected', 'EGRESS_CHECK_AUTH');
  } else if (greeting[1] !== 0x00) {
    throw new EgressCheckError(`SOCKS5 listener chose unsupported auth method 0x${greeting[1].toString(16)}`, 'EGRESS_CHECK_AUTH');
  }

  const hostBuf = Buffer.from(target.host, 'utf8');
  if (hostBuf.length > 255) throw new EgressCheckError('target hostname too long for SOCKS5');
  socket.write(Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
    hostBuf,
    Buffer.from([(target.port >> 8) & 0xff, target.port & 0xff])
  ]));

  const reply = await reader.read(4);
  if (reply[1] !== 0x00) {
    throw new EgressCheckError(
      `SOCKS5 CONNECT failed: ${SOCKS5_ERRORS[reply[1]] || `code 0x${reply[1].toString(16)}`}`,
      'EGRESS_CHECK_UNREACHABLE'
    );
  }
  const atyp = reply[3];
  if (atyp === 0x01) await reader.read(4 + 2);
  else if (atyp === 0x04) await reader.read(16 + 2);
  else if (atyp === 0x03) {
    const len = await reader.read(1);
    await reader.read(len[0] + 2);
  } else throw new EgressCheckError(`SOCKS5 reply used unknown address type 0x${atyp.toString(16)}`);

  reader.release();
  return socket;
}

/** HTTP CONNECT tunnel (RFC 7231 §4.3.6). */
async function httpConnectTunnel(socket, target, auth) {
  const reader = makeReader(socket);
  const hostPort = `${target.host}:${target.port}`;
  const lines = [`CONNECT ${hostPort} HTTP/1.1`, `Host: ${hostPort}`, 'Proxy-Connection: keep-alive'];
  if (typeof auth.username === 'string' && auth.username.length > 0) {
    const token = Buffer.from(`${auth.username}:${auth.password || ''}`, 'utf8').toString('base64');
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);

  const head = await reader.readUntil('\r\n\r\n', 16 * 1024);
  const statusLine = head.toString('latin1').split('\r\n')[0];
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine);
  if (!m) throw new EgressCheckError(`proxy sent a malformed CONNECT response "${redact(statusLine.slice(0, 120))}"`);
  const status = Number(m[1]);
  if (status === 407) {
    throw new EgressCheckError('proxy requires authentication and rejected the credentials (HTTP 407)', 'EGRESS_CHECK_AUTH');
  }
  if (status !== 200) {
    throw new EgressCheckError(`proxy refused CONNECT with HTTP ${status}`, 'EGRESS_CHECK_UNREACHABLE');
  }
  reader.release();
  return socket;
}

async function maybeTls(socket, useTls, servername, timeoutMs) {
  if (!useTls) return socket;
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername, ALPNProtocols: ['http/1.1'] });
    const timer = setTimeout(() => {
      secure.destroy();
      reject(new EgressCheckError('TLS handshake timed out', 'EGRESS_CHECK_TIMEOUT'));
    }, timeoutMs);
    secure.once('secureConnect', () => { clearTimeout(timer); resolve(secure); });
    secure.once('error', (e) => {
      clearTimeout(timer);
      reject(new EgressCheckError(`TLS handshake failed: ${redact(e.message)}`, 'EGRESS_CHECK_TLS'));
    });
  });
}

function httpGetOverStream(stream, url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.destroy();
      fn(arg);
    };
    const timer = setTimeout(
      () => finish(reject, new EgressCheckError('timed out waiting for the IP echo response', 'EGRESS_CHECK_TIMEOUT')),
      timeoutMs
    );
    stream.on('data', (d) => {
      chunks.push(d);
      total += d.length;
      if (total > MAX_CHECK_BODY_BYTES) {
        finish(reject, new EgressCheckError('IP echo response exceeded the size cap', 'EGRESS_CHECK_BAD_RESPONSE'));
      }
    });
    stream.on('error', (e) => finish(reject, new EgressCheckError(`transport error: ${redact(e.message)}`, 'EGRESS_CHECK_UNREACHABLE')));
    stream.on('end', () => finish(resolve, Buffer.concat(chunks)));
    stream.on('close', () => finish(resolve, Buffer.concat(chunks)));

    const pathAndQuery = `${url.pathname || '/'}${url.search || ''}`;
    stream.write(
      `GET ${pathAndQuery} HTTP/1.1\r\n` +
      `Host: ${url.host}\r\n` +
      'User-Agent: veoflow-egress-check/1\r\n' +
      'Accept: application/json, text/plain\r\n' +
      'Connection: close\r\n\r\n'
    );
    stream.resume();
  });
}

/* -------------------------------------------------------------------------- */
/* checkEgress                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Health / liveness pre-flight. Resolves the observed public IP THROUGH the
 * given egress and hands it back, so a caller can assert an expected exit
 * before driving a logged-in account.
 *
 * This is not optional decoration: a dead or misconfigured proxy that silently
 * falls back to the host route puts a logged-in Google account on an unexpected
 * IP, and that is the failure mode that gets accounts flagged. Call this before
 * createInstance, not after.
 *
 * Never throws for a network-level failure - it returns {ok:false, error} so a
 * pre-flight can report on every worker in one pass. It DOES throw for an
 * invalid spec, because that is a programming error, not a runtime condition.
 *
 * @param {*} spec              anything resolveEgress accepts
 * @param {object} [opts]
 * @param {string} [opts.url]        IP echo endpoint (default api.ipify.org)
 * @param {number} [opts.timeoutMs]  default 10000
 * @param {string|string[]} [opts.expectIp]  exact IP(s) or IPv4 CIDR(s) to assert
 * @returns {Promise<{ok, ip, label, kind, hostGlobal, perContext, elapsedMs, url, expectation, error, code, warnings}>}
 */
async function checkEgress(spec, opts = {}) {
  const resolved = resolveEgress(spec); // throws on a bad spec, deliberately
  const started = Date.now();
  const urlText = typeof opts.url === 'string' && opts.url.trim() ? opts.url.trim() : DEFAULT_CHECK_URL;
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_CHECK_TIMEOUT_MS;

  const base = {
    ok: false,
    ip: null,
    label: resolved.label,
    kind: resolved.kind,
    hostGlobal: resolved.hostGlobal,
    perContext: resolved.perContext,
    url: urlText,
    warnings: resolved.warnings.slice(),
    expectation: null,
    elapsedMs: 0,
    error: null,
    code: null
  };

  let target;
  try {
    target = new URL(urlText);
  } catch (err) {
    throw new InvalidEgressSpecError(`checkEgress url "${redact(urlText)}" is not a valid URL`);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new InvalidEgressSpecError(`checkEgress url must be http: or https:, got "${target.protocol}"`);
  }
  const useTls = target.protocol === 'https:';
  const targetPort = Number(target.port) || (useTls ? 443 : 80);

  if (resolved.hostGlobal) {
    base.warnings.push(
      'this profile is host-global, so the check reports the HOST\'s current exit IP, which every worker shares'
    );
  }

  let socket = null;
  try {
    let scheme = 'direct';
    let proxyHost = null;
    let proxyPort = 0;
    if (resolved.proxy) {
      const pu = new URL(resolved.proxy.server);
      scheme = pu.protocol.replace(':', '');
      proxyHost = pu.hostname;
      proxyPort = Number(pu.port);
    }

    if (scheme === 'socks4') {
      throw new EgressCheckError(
        'checkEgress does not implement SOCKS4; use socks5:// or an http:// proxy for endpoints you want to pre-flight',
        'EGRESS_CHECK_UNSUPPORTED'
      );
    }

    if (scheme === 'direct') {
      socket = await tcpConnect(target.hostname, targetPort, timeoutMs);
    } else if (scheme === 'socks5') {
      socket = await tcpConnect(proxyHost, proxyPort, timeoutMs);
      socket.setTimeout(0);
      await socks5Handshake(socket, { host: target.hostname, port: targetPort }, resolved.proxy);
    } else if (scheme === 'http' || scheme === 'https') {
      socket = await tcpConnect(proxyHost, proxyPort, timeoutMs);
      socket.setTimeout(0);
      if (scheme === 'https') {
        socket = await maybeTls(socket, true, proxyHost, timeoutMs);
      }
      await httpConnectTunnel(socket, { host: target.hostname, port: targetPort }, resolved.proxy);
    } else {
      throw new EgressCheckError(`checkEgress cannot speak "${scheme}"`, 'EGRESS_CHECK_UNSUPPORTED');
    }

    const stream = await maybeTls(socket, useTls, target.hostname, timeoutMs);
    const raw = await httpGetOverStream(stream, target, timeoutMs);
    const res = parseHttpResponse(raw);
    if (res.statusCode !== 200) {
      throw new EgressCheckError(`IP echo service answered HTTP ${res.statusCode}`, 'EGRESS_CHECK_BAD_RESPONSE');
    }
    const ip = parseIpBody(res.body);
    const expectation = assertExpectedIp(ip, opts.expectIp);

    base.ip = ip;
    base.expectation = expectation;
    base.ok = expectation.ok;
    base.elapsedMs = Date.now() - started;
    if (!expectation.ok) {
      base.error = expectation.reason;
      base.code = 'EGRESS_CHECK_UNEXPECTED_IP';
    }
    return base;
  } catch (err) {
    if (socket && !socket.destroyed) socket.destroy();
    base.elapsedMs = Date.now() - started;
    base.error = redact(err && err.message ? err.message : String(err));
    base.code = (err && err.code) || 'EGRESS_CHECK_FAILED';
    return base;
  }
}

/**
 * Convenience pre-flight over several specs at once. Returns one row per spec
 * and, usefully for the throughput goal, `distinctIps` - if that is 1 while you
 * asked for N workers, you do not have the diversity you think you have.
 */
async function checkAll(specs, opts = {}) {
  const rows = await Promise.all(specs.map((s) => checkEgress(s, opts)));
  const ips = new Set(rows.filter((r) => r.ip).map((r) => r.ip));
  return { rows, distinctIps: ips.size, ips: Array.from(ips) };
}

module.exports = {
  KINDS,
  PROFILES_ENV_VAR,
  DEFAULT_PROFILES_FILE,
  DEFAULT_CHECK_URL,
  EgressError,
  InvalidEgressSpecError,
  UnknownEgressProfileError,
  MalformedEgressProfilesError,
  EgressCheckError,
  resolveEgress,
  describe,
  listProfiles,
  reloadProfiles,
  profilesFile,
  checkEgress,
  checkAll,
  // Pure helpers, exported so they can be exercised without a socket.
  redact,
  proxyLabel,
  parseProxyUrl,
  parseHttpResponse,
  decodeChunkedBody,
  parseIpBody,
  isIpLiteral,
  assertExpectedIp,
  ipv4InCidr
};
