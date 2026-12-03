/* global chrome */
'use strict';

let configPromise = null;
let socket = null;
let reconnectTimer = null;
let keepAliveTimer = null;
let webRequestHookAttached = false;

async function loadRuntimeConfig() {
  if (!configPromise) {
    configPromise = fetch(chrome.runtime.getURL('runtime-config.json')).then((r) => r.json());
  }
  return configPromise;
}

function sendEvent(type, payload) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type, payload }));
  }
}

function sendResponse(id, result, error = null) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify(
        error ? { id, ok: false, error: String(error) } : { id, ok: true, result }
      )
    );
  }
}

/**
 * Executed transiently in world: "MAIN" via chrome.scripting.executeScript.
 * Contains zero eval and injects zero persistent DOM/window globals.
 */
async function mainWorldHandler(action, payload) {
  if (action === 'probe_env') {
    let webglVendor = null;
    let webglRenderer = null;
    try {
      const gl =
        document.createElement('canvas').getContext('webgl2') ||
        document.createElement('canvas').getContext('webgl');
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        webglVendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
        webglRenderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      }
    } catch {
      // Ignore WebGL probe error
    }

    let secChUaPlatform = null;
    try {
      if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
        const he = await navigator.userAgentData.getHighEntropyValues(['platform', 'platformVersion']);
        secChUaPlatform = he.platform || null;
      }
    } catch {
      // Ignore UA-CH failure
    }

    let worker = null;
    try {
      const workerCode = `
        self.onmessage = function() {
          self.postMessage({
            userAgent: navigator.userAgent,
            platform: navigator.platform,
            hardwareConcurrency: navigator.hardwareConcurrency,
            deviceMemory: navigator.deviceMemory ?? null,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          });
        };
      `;
      const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
      worker = await new Promise((resolve) => {
        let done = false;
        const finish = (val) => {
          if (done) return;
          done = true;
          try { URL.revokeObjectURL(blobUrl); } catch {}
          resolve(val);
        };
        const timer = setTimeout(() => finish(null), 1000);
        try {
          const w = new Worker(blobUrl);
          w.onmessage = (e) => {
            clearTimeout(timer);
            try { w.terminate(); } catch {}
            finish(e.data || null);
          };
          w.onerror = () => {
            clearTimeout(timer);
            try { w.terminate(); } catch {}
            finish(null);
          };
          w.postMessage('probe');
        } catch {
          clearTimeout(timer);
          finish(null);
        }
      });
    } catch {
      worker = null;
    }

    return {
      href: location.href,
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      secChUaPlatform,
      webdriver: navigator.webdriver,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory ?? null,
      language: navigator.language,
      languages: navigator.languages,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      tzOffset: new Date().getTimezoneOffset(),
      screenWidth: screen.width,
      screenHeight: screen.height,
      availWidth: screen.availWidth,
      availHeight: screen.availHeight,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      devicePixelRatio: window.devicePixelRatio,
      webglVendor,
      webglRenderer,
      worker,
    };
  }

  if (action === 'login_with_email') {
    const email = String(payload?.email || '').trim();
    const password = String(payload?.password || '');
    if (!email || !password) {
      throw new Error('email and password are required');
    }

    const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const hasVisibleCaptcha = () => {
      const sel = '[class*="captcha"], [id*="captcha"], iframe[src*="captcha"], iframe[src*="verify"], [class*="secsdk"]';
      const nodes = Array.from(document.querySelectorAll(sel));
      return nodes.some((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 40 && rect.height > 40;
      });
    };

    const setReactValue = (inputEl, val) => {
      inputEl.focus();
      const proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
      const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(inputEl, val);
      else inputEl.value = val;
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const findClickableByText = (re, root = document) => {
      const els = Array.from(root.querySelectorAll('button, [role="button"], [class*="btn" i]'));
      for (const el of els) {
        const txt = String(el.textContent || '').trim();
        if (!txt || txt.length > 48 || !re.test(txt)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 20 && rect.height > 20) return el;
      }
      return null;
    };

    const getAuthModalRoot = () => {
      const inp = findEmailInput(document) || document.querySelector('input[type="password"]');
      if (inp) {
        let cur = inp.parentElement;
        for (let depth = 0; depth < 6 && cur; depth++) {
          if (cur.querySelector && findClickableByText(/^Continue$/i, cur)) return cur;
          cur = cur.parentElement;
        }
      }
      return document;
    };

    const findEmailInput = (root) =>
      root.querySelector('input[type="email"], input[name*="email" i], input[placeholder*="email" i]') ||
      Array.from(root.querySelectorAll('input:not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"])')).find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 120 && rect.height > 20 && rect.top > 80;
      });

    if (hasVisibleCaptcha()) {
      return { ok: false, code: 'CAPTCHA_REQUIRED' };
    }

    // Step 1: Wait briefly for Dreamina's auto-opening sign-in dialog, otherwise click visible Sign in button
    let emailInput = null;
    let pwdInput = null;
    let signInClicks = 0;
    for (let i = 0; i < 14; i++) {
      const hasAuthButtons = Boolean(
        findClickableByText(/^Continue$/i) || findClickableByText(/Continue with Google/i)
      );
      pwdInput = document.querySelector('input[type="password"]');
      emailInput = hasAuthButtons ? findEmailInput(document) : null;
      if (emailInput || pwdInput) break;
      if ((i === 3 || i === 8) && signInClicks < 2) {
        const vpHeight = window.innerHeight || 1600;
        const matchSignIn = (selector, maxTop) =>
          Array.from(document.querySelectorAll(selector)).filter((el) => {
            const txt = String(el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return (
              r.width > 20 &&
              r.height > 14 &&
              r.top >= 0 &&
              r.top < maxTop &&
              /^Sign in(?:\s*Free credits|\s*to claim|\s*to start creating)?$/i.test(txt)
            );
          });
        const topCandidates = matchSignIn('button, [role="button"]', 200);
        const footerCandidates = matchSignIn('button, [role="button"]', vpHeight).filter((el) =>
          /Free credits|^Sign in$/i.test(String(el.textContent || '').trim())
        );
        const allCandidates = matchSignIn('button, [role="button"]', vpHeight);
        const ordered = [
          ...topCandidates,
          ...footerCandidates,
          ...allCandidates,
          ...matchSignIn('button, [role="button"], span, div', 200),
        ].filter((el, idx, arr) => arr.indexOf(el) === idx);
        const signBtn = ordered[signInClicks] || ordered[0];
        if (signBtn) {
          signInClicks += 1;
          signBtn.click();
        }
      }
      await waitMs(600);
    }

    if (!emailInput && !pwdInput) {
      if (hasVisibleCaptcha()) return { ok: false, code: 'CAPTCHA_REQUIRED' };
      const emailMethodBtn = findClickableByText(/Continue with email|Sign in with email/i);
      if (emailMethodBtn) {
        emailMethodBtn.click();
        await waitMs(900);
      }
      const root = getAuthModalRoot();
      emailInput = findEmailInput(root);
      pwdInput = document.querySelector('input[type="password"]');
    }

    // Two-step modal: fill email first -> click Continue -> wait for password step
    if (emailInput && !pwdInput) {
      setReactValue(emailInput, email);
      await waitMs(400);
      if (hasVisibleCaptcha()) return { ok: false, code: 'CAPTCHA_REQUIRED' };
      const root = getAuthModalRoot();
      const nextBtn = findClickableByText(/^Continue$/i, root) || findClickableByText(/^Continue$/i);
      if (!nextBtn) {
        const visibleButtons = Array.from(document.querySelectorAll('button, [role="button"]'))
          .map((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 15 && r.height > 15 ? String(el.textContent || '').trim().slice(0, 60) : '';
          })
          .filter(Boolean)
          .slice(0, 25);
        return { ok: false, code: 'CONTINUE_BUTTON_NOT_FOUND', visibleButtons };
      }
      nextBtn.click();
      for (let i = 0; i < 12; i++) {
        await waitMs(400);
        if (hasVisibleCaptcha()) return { ok: false, code: 'CAPTCHA_REQUIRED' };
        pwdInput = document.querySelector('input[type="password"]');
        if (pwdInput) break;
      }
    }

    if (!pwdInput) {
      const visibleButtons = Array.from(document.querySelectorAll('button, [role="button"], a'))
        .map((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 15 && r.height > 15 ? String(el.textContent || '').trim().slice(0, 60) : '';
        })
        .filter(Boolean)
        .slice(0, 30);
      const iframes = Array.from(document.querySelectorAll('iframe')).map((f) => f.src).filter(Boolean);
      return { ok: false, code: 'LOGIN_FORM_NOT_FOUND', visibleButtons, iframes };
    }

    // If single-step form had both inputs visible, ensure email is also filled
    const emailFieldNow = findEmailInput(getAuthModalRoot());
    if (emailFieldNow && String(emailFieldNow.value || '').trim() !== email) {
      setReactValue(emailFieldNow, email);
      await waitMs(150);
    }

    setReactValue(pwdInput, password);
    await waitMs(350);

    if (hasVisibleCaptcha()) {
      return { ok: false, code: 'CAPTCHA_REQUIRED' };
    }

    const submitBtn = findClickableByText(/^Continue$/i, getAuthModalRoot()) || findClickableByText(/^Continue$/i);
    if (!submitBtn) {
      return { ok: false, code: 'CONTINUE_BUTTON_NOT_FOUND' };
    }
    submitBtn.click();
    return { ok: true, submitted: true };
  }

  if (action === 'get_web_meta') {
    const cookieMap = {};
    for (const part of String(document.cookie || '').split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        cookieMap[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    let mwebOrigin = null;
    let commerceOrigin = null;
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const u = entries[i] && entries[i].name;
        if (!u) continue;
        if (!mwebOrigin && /^https:\/\/(?:mweb-api-[^/]+|dreamina-api[^/]*)\.capcut\.com\/mweb\//.test(u)) {
          mwebOrigin = new URL(u).origin;
        }
        if (!commerceOrigin && /^https:\/\/commerce[^/]*\.capcut\.com\/(?:commerce|lv)\//.test(u)) {
          commerceOrigin = new URL(u).origin;
        }
        if (mwebOrigin && commerceOrigin) break;
      }
    } catch {
      // Ignore performance entry lookup failure
    }
    let detectedRegion = null;
    if (mwebOrigin && mwebOrigin.includes('-sg.')) detectedRegion = 'SG';
    else if (mwebOrigin && mwebOrigin.includes('.us.')) detectedRegion = 'US';
    return {
      did: cookieMap._tea_web_id || cookieMap.ttwid || null,
      storeCountryCode: cookieMap['store-country-code'] || null,
      locationCountryCode: window.__locationCountryCode || null,
      mwebOrigin,
      commerceOrigin,
      detectedRegion,
      platform: navigator.platform || null,
      pageOrigin: window.location.origin,
    };
  }

  if (action === 'fetch_json') {
    const opts = {
      method: (payload && payload.method) || 'GET',
      credentials: 'include',
      headers: (payload && payload.headers) || {},
    };
    if (payload && payload.body !== undefined && payload.body !== null) {
      opts.body = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body);
      if (!opts.headers['Content-Type'] && !opts.headers['content-type']) {
        opts.headers['Content-Type'] = 'application/json';
      }
    }
    try {
      const resp = await window.fetch(payload.url, opts);
      const text = await resp.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // Non-JSON response
      }
      return {
        status: resp.status,
        ok: resp.ok,
        url: resp.url,
        json,
        text: json ? undefined : text.slice(0, 4000),
      };
    } catch (err) {
      return {
        status: 0,
        ok: false,
        url: payload && payload.url ? String(payload.url) : '',
        json: null,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  throw new Error(`Unknown mainWorldHandler action: ${action}`);
}

async function resolveTargetTab(tabId, urlPattern = 'https://dreamina.capcut.com/*') {
  if (Number.isInteger(tabId)) {
    return tabId;
  }
  const matches = await chrome.tabs.query({ url: urlPattern });
  if (matches && matches.length > 0 && matches[0].id != null) {
    return matches[0].id;
  }
  const all = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (all && all.length > 0 && all[0].id != null) {
    return all[0].id;
  }
  throw new Error('No matching tab open');
}

function attachCaptureListener() {
  if (webRequestHookAttached) return;
  webRequestHookAttached = true;

  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details.url.includes('127.0.0.1')) return;
      if (details.type !== 'xmlhttprequest' && details.type !== 'other') return;
      if (
        details.url.includes('mon-sg.capcutapi.com') ||
        details.url.includes('mon.capcutapi.com') ||
        details.url.includes('monitor_browser') ||
        details.url.includes('monitor_web')
      ) {
        return;
      }
      let bodyText = null;
      if (details.requestBody && details.requestBody.raw && details.requestBody.raw.length > 0) {
        try {
          const merged = details.requestBody.raw
            .filter((part) => part.bytes)
            .map((part) => new TextDecoder().decode(part.bytes))
            .join('');
          bodyText = merged.slice(0, 16384);
        } catch {
          bodyText = null;
        }
      }
      sendEvent('captured_request', {
        ts: Date.now(),
        method: details.method,
        url: details.url,
        type: details.type,
        bodyText,
      });
    },
    { urls: ['https://*.capcut.com/*', 'https://*.capcutapi.com/*', 'https://*.byteintl.com/*'] },
    ['requestBody']
  );
}

async function handleCommand(msg) {
  const { id, method, params } = msg;
  try {
    if (method === 'ping') {
      const cfg = await loadRuntimeConfig();
      sendResponse(id, { ok: true, profileId: cfg.profileId });
      return;
    }

    if (method === 'get_tabs') {
      const tabs = await chrome.tabs.query({});
      sendResponse(
        id,
        tabs.map((t) => ({ id: t.id, url: t.url || '', active: Boolean(t.active), title: t.title || '' }))
      );
      return;
    }

    if (method === 'navigate_or_open') {
      const targetUrl = String(params?.url || 'https://dreamina.capcut.com/ai-tool/generate');
      const urlPrefix = params?.matchPrefix || 'https://dreamina.capcut.com/*';
      const forceReload = Boolean(params?.forceReload);
      const waitForTabComplete = (tabId, timeoutMs = 25000) =>
        new Promise((resolve) => {
          let settled = false;
          const finish = (tabObj) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(onUpdated);
            resolve(tabObj);
          };
          const timer = setTimeout(async () => {
            try {
              const latest = await chrome.tabs.get(tabId);
              finish(latest);
            } catch {
              finish({ id: tabId, url: targetUrl });
            }
          }, timeoutMs);
          const onUpdated = (updatedId, changeInfo, tabInfo) => {
            if (updatedId !== tabId) return;
            const curUrl = (tabInfo && tabInfo.url) || changeInfo.url || '';
            const isTargetReady =
              curUrl &&
              !curUrl.startsWith('about:') &&
              !curUrl.startsWith('chrome:') &&
              (changeInfo.status === 'complete' || (tabInfo && tabInfo.status === 'complete'));
            if (isTargetReady) {
              setTimeout(() => finish(tabInfo), 1200);
            }
          };
          chrome.tabs.onUpdated.addListener(onUpdated);
          chrome.tabs
            .get(tabId)
            .then((cur) => {
              if (
                cur &&
                cur.status === 'complete' &&
                cur.url &&
                !cur.url.startsWith('about:') &&
                !cur.url.startsWith('chrome:')
              ) {
                setTimeout(() => finish(cur), 400);
              }
            })
            .catch(() => {});
        });

      const existing = await chrome.tabs.query({ url: urlPrefix });
      let tab;
      let needsWait = true;
      if (existing && existing.length > 0) {
        const hit = existing[0];
        let targetOrigin = '';
        try {
          targetOrigin = new URL(targetUrl).origin;
        } catch {
          targetOrigin = '';
        }
        const alreadyLoadedOnOrigin =
          !forceReload &&
          hit.status === 'complete' &&
          hit.url &&
          (hit.url.startsWith(targetUrl.split('?')[0]) || (targetOrigin && hit.url.startsWith(`${targetOrigin}/`)));
        if (alreadyLoadedOnOrigin) {
          tab = await chrome.tabs.update(hit.id, { active: true });
          needsWait = false;
        } else {
          tab = await chrome.tabs.update(hit.id, { url: targetUrl, active: true });
        }
      } else {
        const allTabs = await chrome.tabs.query({});
        const blank = allTabs.find((t) => t.url === 'about:blank' || t.url === 'chrome://newtab/');
        if (blank && blank.id != null) {
          tab = await chrome.tabs.update(blank.id, { url: targetUrl, active: true });
        } else {
          tab = await chrome.tabs.create({ url: targetUrl, active: true });
        }
      }
      if (needsWait) {
        tab = await waitForTabComplete(tab.id);
      }
      sendResponse(id, { tabId: tab.id, url: (tab && tab.url) || targetUrl });
      return;
    }

    if (method === 'set_cookies') {
      const cookies = Array.isArray(params?.cookies) ? params.cookies : [];
      const results = [];
      for (const c of cookies) {
        if (!c || !c.name || c.value === undefined) continue;
        const domain = String(c.domain || '.capcut.com');
        const cleanHost = domain.startsWith('.') ? domain.slice(1) : domain;
        const url = c.url || `https://${cleanHost}${c.path || '/'}`;
        const setInput = {
          url,
          name: String(c.name),
          value: String(c.value),
          path: c.path || '/',
          secure: c.secure !== undefined ? Boolean(c.secure) : true,
          httpOnly: Boolean(c.httpOnly),
        };
        if (!String(c.name).startsWith('__Host-') && domain) {
          setInput.domain = domain;
        }
        if (c.sameSite) {
          const ss = String(c.sameSite).toLowerCase();
          if (ss === 'lax') setInput.sameSite = 'lax';
          else if (ss === 'strict') setInput.sameSite = 'strict';
          else if (ss === 'none' || ss === 'no_restriction') setInput.sameSite = 'no_restriction';
        }
        if (Number.isFinite(Number(c.expirationDate ?? c.expires))) {
          setInput.expirationDate = Number(c.expirationDate ?? c.expires);
        }
        const applied = await chrome.cookies.set(setInput);
        results.push(Boolean(applied));
      }
      sendResponse(id, { setCount: results.filter(Boolean).length, total: cookies.length });
      return;
    }

    if (method === 'get_cookies') {
      const domain = params?.domain ? String(params.domain) : 'capcut.com';
      const includeValues = Boolean(params?.includeValues);
      const cookies = await chrome.cookies.getAll({ domain });
      sendResponse(
        id,
        cookies.map((c) => ({
          name: c.name,
          domain: c.domain,
          path: c.path,
          httpOnly: c.httpOnly,
          secure: c.secure,
          expirationDate: c.expirationDate,
          hasValue: Boolean(c.value),
          ...(includeValues ? { value: c.value, sameSite: c.sameSite } : {}),
        }))
      );
      return;
    }

    if (method === 'close_browser') {
      const wins = await chrome.windows.getAll({});
      sendResponse(id, { closingWindows: wins.length });
      for (const w of wins) {
        if (w && w.id != null) {
          chrome.windows.remove(w.id).catch(() => {});
        }
      }
      return;
    }

    if (method === 'exec_main') {
      const tabId = await resolveTargetTab(params?.tabId, params?.matchPrefix || undefined);
      const execResults = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: mainWorldHandler,
        args: [params?.action, params?.payload || null],
      });
      if (!execResults || execResults.length === 0) {
        throw new Error('chrome.scripting.executeScript returned no frames');
      }
      if (execResults[0].error) {
        throw new Error(execResults[0].error.message || JSON.stringify(execResults[0].error));
      }
      sendResponse(id, execResults[0].result);
      return;
    }

    throw new Error(`Unsupported method: ${method}`);
  } catch (err) {
    sendResponse(id, null, err && err.message ? err.message : String(err));
  }
}

async function connectLoop() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    const cfg = await loadRuntimeConfig();
    if (cfg.captureEnabled) {
      attachCaptureListener();
    }
    const wsUrl = `${cfg.bridgeWsUrl}?token=${encodeURIComponent(cfg.token)}`;
    const ws = new WebSocket(wsUrl);
    socket = ws;

    ws.addEventListener('open', () => {
      sendEvent('hello', { profileId: cfg.profileId, ts: Date.now() });
      if (keepAliveTimer) clearInterval(keepAliveTimer);
      keepAliveTimer = setInterval(() => {
        sendEvent('keepalive', { ts: Date.now() });
      }, 15000);
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg && msg.id && msg.method) {
        handleCommand(msg);
      }
    });

    const scheduleReconnect = () => {
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      if (socket === ws) socket = null;
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(connectLoop, 1000);
      }
    };

    ws.addEventListener('close', scheduleReconnect);
    ws.addEventListener('error', scheduleReconnect);
  } catch {
    reconnectTimer = setTimeout(connectLoop, 1500);
  }
}

chrome.runtime.onStartup.addListener(connectLoop);
chrome.runtime.onInstalled.addListener(connectLoop);
connectLoop();
