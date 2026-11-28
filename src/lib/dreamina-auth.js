'use strict';

/**
 * Automated Zero-CDP CapCut/Dreamina Email Sign-In Module.
 *
 * Extracted from scripts/dreamina-login.js so both the CLI initializer and
 * live self-serve onboarding (`POST /v1/accounts/connect`) share one serialized,
 * fail-closed browser login workflow.
 */

const path = require('node:path');
const { DreaminaBridgeSession } = require('./dreamina-bridge-host');
const { DreaminaDirectRpc } = require('./dreamina-direct-rpc');

let loginLockTail = Promise.resolve();

/**
 * Runs `fn` strictly sequentially so concurrent Zero-CDP browser logins on `:99`
 * do not race Xvfb focus or viewport input clicks.
 */
function withLoginLock(fn) {
  const run = loginLockTail.then(fn, fn);
  loginLockTail = run.catch(() => {});
  return run;
}

function mapLoginFailure(loginStep) {
  const code = String(loginStep?.code || 'LOGIN_FAILED');
  if (code === 'CAPTCHA_REQUIRED') {
    return Object.assign(
      new Error('Dreamina presented a CAPTCHA / verification challenge during sign-in.'),
      { statusCode: 422, code: 'CAPTCHA_REQUIRED' }
    );
  }
  if (code === 'LOGIN_FORM_NOT_FOUND' || code === 'CONTINUE_BUTTON_NOT_FOUND') {
    return Object.assign(
      new Error(`Dreamina login UI did not present the email/password form (${code}).`),
      { statusCode: 502, code }
    );
  }
  return Object.assign(
    new Error(`Dreamina email login rejected (${code}).`),
    { statusCode: 401, code }
  );
}

/**
 * Signs in a Dreamina account natively inside an isolated AliasMode profile + proxy,
 * verifies live session + credits, and returns session cookies + origin metadata.
 */
async function loginDreaminaAccount({
  dataDir,
  profileId,
  email,
  password,
  proxy = null,
  proxyCountry = null,
  maxConcurrency = 2,
  sessionFactory = null,
  rpcFactory = null,
  timeoutMs = 20000,
}) {
  return withLoginLock(async () => {
    const userDataDir = path.join(dataDir, 'dreamina-profiles', profileId);
    const session = sessionFactory
      ? await sessionFactory({ profileId, userDataDir, proxy, proxyCountry })
      : new DreaminaBridgeSession({
          profileId,
          userDataDir,
          proxy,
          proxyCountry,
        });

    try {
      await session.start({ skipProxyPreflight: !proxy });

      const nav = await session.navigateOrOpen(
        'https://dreamina.capcut.com/ai-tool/generate',
        'https://dreamina.capcut.com/*'
      );

      if (typeof session.probeFingerprintAndAudit === 'function') {
        const audit = await session.probeFingerprintAndAudit(nav.tabId);
        if (!audit.passed) {
          throw Object.assign(
            new Error(`FINGERPRINT_AUDIT_FAILED: ${(audit.violations || []).join(', ')}`),
            { statusCode: 500, code: 'FINGERPRINT_AUDIT_FAILED' }
          );
        }
      }

      const preInfo = await session
        .fetchInPage(nav.tabId, {
          url: 'https://dreamina.capcut.com/passport/web/account/info/',
        })
        .catch(() => null);
      let accountInfo = preInfo?.json?.data || null;
      let loggedIn = Boolean(accountInfo?.app_id && !accountInfo?.error_code);

      if (!loggedIn) {
        await new Promise((r) => setTimeout(r, 2500));
        const loginStep = await session.loginWithEmail(nav.tabId, { email, password });
        if (!loginStep || !loginStep.ok) {
          throw mapLoginFailure(loginStep);
        }

        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1500));
          const info = await session
            .fetchInPage(nav.tabId, {
              url: 'https://dreamina.capcut.com/passport/web/account/info/',
            })
            .catch(() => null);
          const data = info?.json?.data;
          if (data?.app_id && !data?.error_code && data?.biz_target_idc) {
            accountInfo = data;
            loggedIn = true;
            break;
          }
        }
      }

      if (!loggedIn) {
        throw Object.assign(
          new Error('Dreamina authentication timed out or credentials were rejected before session established.'),
          { statusCode: 401, code: 'LOGIN_AUTH_FAILED' }
        );
      }

      await new Promise((r) => setTimeout(r, 5000));

      const rpc = rpcFactory
        ? rpcFactory({ session, tabId: nav.tabId })
        : new DreaminaDirectRpc({ session, tabId: nav.tabId });

      let credits = null;
      let lastCredErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          credits = await rpc.getCredits();
          break;
        } catch (err) {
          lastCredErr = err;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      if (!credits) {
        throw lastCredErr || Object.assign(new Error('Failed to fetch Dreamina credits'), { statusCode: 502, code: 'CREDITS_FETCH_FAILED' });
      }

      let exportedCookies = [];
      for (let i = 0; i < 10; i++) {
        exportedCookies = await session.exportCookies('capcut.com').catch(() => []);
        if (exportedCookies.some((c) => c && c.name === 'sessionid' && c.value)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }

      const accountUid =
        accountInfo?.user_id ||
        accountInfo?.uid ||
        accountInfo?.user_id_str ||
        null;

      return {
        profileId,
        email,
        proxy,
        proxyCountry: proxyCountry || null,
        mwebOrigin: rpc.mwebOrigin || null,
        commerceOrigin: rpc.commerceOrigin || null,
        did: rpc.did || null,
        accountUid: accountUid ? String(accountUid) : null,
        cookies: exportedCookies,
        creditsRemaining: credits.totalCredits,
        vipLevel: credits.vipLevel || null,
        maxConcurrency: Number(maxConcurrency) > 0 ? Number(maxConcurrency) : 2,
        status: credits.totalCredits > 0 ? 'active' : 'exhausted',
      };
    } finally {
      await session.close().catch(() => {});
    }
  });
}

module.exports = {
  withLoginLock,
  loginDreaminaAccount,
};
