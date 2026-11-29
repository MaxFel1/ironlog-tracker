/* Pure-JS Garmin Connect 2026 Mobile SSO + DI OAuth2 ticket exchange.
   Designed to run natively inside Cloudflare Workers (no Python / curl_cffi).
   Never logs credentials, cookies, tickets, or tokens. */

import { fetchWithTimeout, GARMIN_NATIVE_HEADERS, normalizeGarminDomain } from './oauth.js';

const IOS_SSO_CLIENT_ID = 'GCM_IOS_DARK';
const IOS_LOGIN_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

const DI_CLIENT_IDS = [
  'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2',
  'GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4',
  'GARMIN_CONNECT_MOBILE_ANDROID_DI',
  'GARMIN_CONNECT_MOBILE_IOS_DI'
];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function ssoBase(domain) {
  return `https://sso.${domain}`;
}

function iosServiceUrl(domain) {
  return `https://mobile.integration.${domain}/gcm/ios`;
}

function extractSetCookies(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const single = headers.get('set-cookie');
  if (!single) return [];
  // Split comma-separated Set-Cookie headers safely (ignoring Expires=Mon, 01 Jan ...)
  return single.split(/,(?=\s*[^;=,\s]+=)/g);
}

function mergeCookies(jar, headers) {
  const next = { ...(jar || {}) };
  for (const raw of extractSetCookies(headers)) {
    const pair = String(raw || '').split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      if (name) next[name] = val;
    }
  }
  return next;
}

function formatCookieHeader(jar) {
  return Object.entries(jar || {})
    .filter(([k, v]) => k && v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function makeSsoError(message, { step, upstreamStatus = null, httpStatus = 502, code = 'SSO_FAILED' } = {}) {
  const err = new Error(message);
  err.step = step;
  err.status = upstreamStatus;
  err.httpStatus = httpStatus;
  err.code = code;
  return err;
}

/**
 * Step 1 probe (no credentials): checks whether Cloudflare Worker egress
 * can load Garmin's mobile sign-in page and obtain session cookies without 403/429.
 */
export async function probeGarminSso(env, fetchFn = fetch) {
  const domain = normalizeGarminDomain(env?.GARMIN_DOMAIN);
  const service = iosServiceUrl(domain);
  const qs = new URLSearchParams({ clientId: IOS_SSO_CLIENT_ID, service });
  const signinUrl = `${ssoBase(domain)}/mobile/sso/en_US/sign-in?${qs.toString()}`;

  const resp = await fetchWithTimeout(fetchFn, signinUrl, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      'User-Agent': IOS_LOGIN_UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });

  const jar = mergeCookies({}, resp.headers);
  const cookieNames = Object.keys(jar);
  const contentType = resp.headers.get('content-type') || '';

  return {
    ok: resp.status >= 200 && resp.status < 300,
    domain,
    status: resp.status,
    blocked: resp.status === 403 || resp.status === 429,
    contentType,
    cookieCount: cookieNames.length,
    cookieNames,
    hasSessionCookie: cookieNames.some(c => /^session/i.test(c)),
    hasCfBm: cookieNames.includes('__cf_bm')
  };
}

/**
 * Step 3: Exchange a Garmin CAS service ticket (ST-...) for native DI OAuth2 tokens.
 * Reusable for both direct Worker SSO (Path 1) and browser-assisted ticket login (Path 2).
 */
export async function exchangeServiceTicketForDiTokens(env, serviceTicket, serviceUrl = null, fetchFn = fetch) {
  const domain = normalizeGarminDomain(env?.GARMIN_DOMAIN);
  const ticket = String(serviceTicket || '').trim();
  if (!ticket) {
    throw makeSsoError('Kein Garmin Service-Ticket erhalten.', { step: 'ticket_exchange', httpStatus: 400, code: 'MISSING_TICKET' });
  }
  const tokenUrl = `https://diauth.${domain}/di-oauth2-service/oauth/token`;
  const grantType = `https://connectapi.${domain}/di-oauth2-service/oauth/grant/service_ticket`;
  const svcUrl = serviceUrl || iosServiceUrl(domain);

  let lastStatus = null;
  let lastDetail = '';
  for (const clientId of DI_CLIENT_IDS) {
    const body = new URLSearchParams({
      client_id: clientId,
      service_ticket: ticket,
      grant_type: grantType,
      service_url: svcUrl
    }).toString();

    const resp = await fetchWithTimeout(fetchFn, tokenUrl, {
      method: 'POST',
      headers: {
        ...GARMIN_NATIVE_HEADERS,
        'Authorization': `Basic ${btoa(`${clientId}:`)}`,
        'Accept': 'application/json,text/html;q=0.9,*/*;q=0.8',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cache-Control': 'no-cache'
      },
      body
    });

    lastStatus = resp.status;
    if (resp.ok) {
      const data = await resp.json().catch(() => null);
      if (data?.access_token) {
        return {
          diToken: data.access_token,
          diRefreshToken: data.refresh_token || '',
          diClientId: clientId,
          expiresIn: Number(data.expires_in) || 3600
        };
      }
    } else {
      lastDetail = (await resp.text().catch(() => '')).slice(0, 140);
    }
  }

  throw makeSsoError(
    `Garmin DI-Token-Austausch fehlgeschlagen (${lastStatus || 'unknown'}): ${lastDetail}`,
    { step: 'ticket_exchange', upstreamStatus: lastStatus, httpStatus: 502, code: 'TICKET_EXCHANGE_FAILED' }
  );
}

/**
 * Pure-JS 3-step Garmin Mobile iOS SSO login inside Cloudflare Workers.
 * Returns either:
 *   { status: 'authenticated', diToken, diRefreshToken, diClientId, expiresIn }
 *   { status: 'mfa_required', mfaMethod, cookies }
 */
export async function loginGarminDirect(env, { email, password, delayMs = 2500 } = {}, fetchFn = fetch) {
  const user = String(email || '').trim();
  const pass = String(password || '');
  if (!user || !pass) {
    throw makeSsoError('E-Mail und Passwort erforderlich.', { step: 'validate', httpStatus: 400, code: 'MISSING_CREDENTIALS' });
  }

  const domain = normalizeGarminDomain(env?.GARMIN_DOMAIN);
  const service = iosServiceUrl(domain);
  const signinParams = new URLSearchParams({ clientId: IOS_SSO_CLIENT_ID, service });
  const signinUrl = `${ssoBase(domain)}/mobile/sso/en_US/sign-in?${signinParams.toString()}`;

  // Step 1: Load sign-in page to establish SESSION / __cf_bm cookies
  const getResp = await fetchWithTimeout(fetchFn, signinUrl, {
    method: 'GET',
    headers: {
      'User-Agent': IOS_LOGIN_UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });

  if (getResp.status === 429 || getResp.status === 427) {
    throw makeSsoError(`Garmin SSO blockiert Schritt 1 (HTTP ${getResp.status}).`, {
      step: 'signin_get', upstreamStatus: getResp.status, httpStatus: 429, code: 'WAF_RATE_LIMITED'
    });
  }
  if (getResp.status === 403) {
    throw makeSsoError('Garmin SSO Cloudflare-Bot-Challenge in Schritt 1 (HTTP 403).', {
      step: 'signin_get', upstreamStatus: 403, httpStatus: 502, code: 'WAF_BLOCKED'
    });
  }
  if (!getResp.ok) {
    throw makeSsoError(`Garmin Sign-In-Seite fehlgeschlagen (HTTP ${getResp.status}).`, {
      step: 'signin_get', upstreamStatus: getResp.status, httpStatus: 502, code: 'SIGNIN_GET_FAILED'
    });
  }

  let jar = mergeCookies({}, getResp.headers);
  // Drain response body so connection can be cleanly reused
  await getResp.text().catch(() => '');

  // Human-like pause to avoid rapid GET->POST WAF trigger
  const waitMs = Math.max(0, Math.min(8000, Number(delayMs) || 0));
  if (waitMs > 0) await sleep(waitMs);

  // Step 2: Submit credentials to /mobile/api/login
  const loginParams = new URLSearchParams({
    clientId: IOS_SSO_CLIENT_ID,
    locale: 'en-US',
    service
  });
  const loginUrl = `${ssoBase(domain)}/mobile/api/login?${loginParams.toString()}`;
  const cookieHeader = formatCookieHeader(jar);
  const postResp = await fetchWithTimeout(fetchFn, loginUrl, {
    method: 'POST',
    headers: {
      'User-Agent': IOS_LOGIN_UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/json',
      'Origin': ssoBase(domain),
      'Referer': signinUrl,
      ...(cookieHeader ? { 'Cookie': cookieHeader } : {})
    },
    body: JSON.stringify({
      username: user,
      password: pass,
      rememberMe: true,
      captchaToken: ''
    })
  });

  jar = mergeCookies(jar, postResp.headers);

  if (postResp.status === 429 || postResp.status === 427) {
    throw makeSsoError(`Garmin Login blockiert (HTTP ${postResp.status}).`, {
      step: 'login_post', upstreamStatus: postResp.status, httpStatus: 429, code: 'WAF_RATE_LIMITED'
    });
  }
  if (postResp.status === 403) {
    throw makeSsoError('Garmin Login Cloudflare-Bot-Challenge (HTTP 403).', {
      step: 'login_post', upstreamStatus: 403, httpStatus: 502, code: 'WAF_BLOCKED'
    });
  }

  const res = await postResp.json().catch(() => null);
  if (!res || typeof res !== 'object') {
    throw makeSsoError(`Garmin Login lieferte kein JSON (HTTP ${postResp.status}).`, {
      step: 'login_post', upstreamStatus: postResp.status, httpStatus: 502, code: 'NON_JSON'
    });
  }

  const respType = res?.responseStatus?.type;
  if (respType === 'INVALID_USERNAME_PASSWORD') {
    throw makeSsoError('Garmin E-Mail oder Passwort ungültig.', {
      step: 'login_post', upstreamStatus: 401, httpStatus: 401, code: 'INVALID_CREDENTIALS'
    });
  }
  if (respType === 'CAPTCHA_REQUIRED') {
    throw makeSsoError('Garmin verlangt ein CAPTCHA (Bot-Schutz ausgelöst).', {
      step: 'login_post', upstreamStatus: postResp.status, httpStatus: 502, code: 'CAPTCHA_REQUIRED'
    });
  }
  if (String(res?.error?.['status-code'] || '') === '429') {
    throw makeSsoError('Garmin Login Rate-Limit im JSON-Body (429).', {
      step: 'login_post', upstreamStatus: 429, httpStatus: 429, code: 'WAF_RATE_LIMITED'
    });
  }
  if (respType === 'MFA_REQUIRED') {
    return {
      status: 'mfa_required',
      mfaMethod: res?.customerMfaInfo?.mfaLastMethodUsed || 'email',
      cookies: jar
    };
  }
  if (respType === 'SUCCESSFUL' && res.serviceTicketId) {
    const tokens = await exchangeServiceTicketForDiTokens(env, res.serviceTicketId, service, fetchFn);
    return { status: 'authenticated', ...tokens };
  }

  throw makeSsoError(`Unerwartete Garmin-Antwort (HTTP ${postResp.status}, type=${respType || 'unknown'}).`, {
    step: 'login_post', upstreamStatus: postResp.status, httpStatus: 502, code: 'UNEXPECTED_RESPONSE'
  });
}

/**
 * Complete MFA for pure-JS Mobile iOS SSO flow and exchange ticket for DI tokens.
 */
export async function completeGarminMfaDirect(env, { mfaCode, mfaMethod = 'email', cookies = {} } = {}, fetchFn = fetch) {
  const code = String(mfaCode || '').trim();
  if (!code) {
    throw makeSsoError('2FA-Code erforderlich.', { step: 'mfa_verify', httpStatus: 400, code: 'MISSING_MFA_CODE' });
  }
  const domain = normalizeGarminDomain(env?.GARMIN_DOMAIN);
  const service = iosServiceUrl(domain);
  const signinUrl = `${ssoBase(domain)}/mobile/sso/en_US/sign-in?${new URLSearchParams({ clientId: IOS_SSO_CLIENT_ID, service }).toString()}`;
  const mfaUrl = `${ssoBase(domain)}/mobile/api/mfa/verifyCode?${new URLSearchParams({ clientId: IOS_SSO_CLIENT_ID, locale: 'en-US', service }).toString()}`;
  const cookieHeader = formatCookieHeader(cookies);

  const resp = await fetchWithTimeout(fetchFn, mfaUrl, {
    method: 'POST',
    headers: {
      'User-Agent': IOS_LOGIN_UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/json',
      'Origin': ssoBase(domain),
      'Referer': signinUrl,
      ...(cookieHeader ? { 'Cookie': cookieHeader } : {})
    },
    body: JSON.stringify({
      mfaMethod,
      mfaVerificationCode: code,
      rememberMyBrowser: true,
      reconsentList: [],
      mfaSetup: false
    })
  });

  if (resp.status === 429 || resp.status === 427 || resp.status === 403) {
    throw makeSsoError(`Garmin 2FA blockiert (HTTP ${resp.status}).`, {
      step: 'mfa_verify', upstreamStatus: resp.status, httpStatus: resp.status === 403 ? 502 : 429, code: 'WAF_BLOCKED'
    });
  }

  const res = await resp.json().catch(() => null);
  const respType = res?.responseStatus?.type;
  if (respType === 'SUCCESSFUL' && res.serviceTicketId) {
    const tokens = await exchangeServiceTicketForDiTokens(env, res.serviceTicketId, service, fetchFn);
    return { status: 'authenticated', ...tokens };
  }

  throw makeSsoError(`Garmin 2FA fehlgeschlagen (${respType || resp.status}).`, {
    step: 'mfa_verify', upstreamStatus: resp.status, httpStatus: 401, code: 'MFA_FAILED'
  });
}
