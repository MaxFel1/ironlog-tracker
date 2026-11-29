/* Web Crypto helpers for IRON.LOG Garmin Sync Worker:
   - Constant-time bearer token verification
   - Garmin 2026 DI OAuth2 access token + refresh_token flow (diauth.garmin.com)
   - Legacy OAuth 1.0a HMAC-SHA1 -> OAuth2 exchange (backwards compatible)
   - Optional KV cache + isolate-level in-memory cache */

const GARMIN_MOBILE_UA = 'GCM-Android-5.23';
const GARMIN_NATIVE_HEADERS = {
  'User-Agent': GARMIN_MOBILE_UA,
  'X-Garmin-User-Agent': 'com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; Android/33; Dalvik/2.1.0',
  'X-Garmin-Paired-App-Version': '10861',
  'X-Garmin-Client-Platform': 'Android',
  'X-App-Ver': '10861',
  'X-Lang': 'en',
  'X-GCExperience': 'GC5',
  'Accept-Language': 'en-US,en;q=0.9'
};
const OAUTH_CONSUMER_URL = 'https://thegarth.s3.amazonaws.com/oauth_consumer.json';
const KV_OAUTH2_KEY = 'garmin_oauth2_token_v1';
const KV_DI_KEY = 'garmin_di_token_v1';
const KV_CONSUMER_KEY = 'garmin_oauth_consumer_v1';
const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;

// Isolate-level in-memory caches (helps when KV TOKEN_CACHE is not bound on free tier)
let memConsumerCache = null; // { consumerKey, consumerSecret, expiresAt }
const memTokenCache = new Map(); // cacheKey -> { access_token, refresh_token?, client_id?, expires_at }

export async function fetchWithTimeout(fetchFn, url, init = {}, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS) {
  if (init?.signal || typeof AbortController !== 'function' || !(timeoutMs > 0)) {
    return fetchFn(url, init);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const timeoutErr = new Error('Zeitüberschreitung bei Garmin Connect.');
      timeoutErr.httpStatus = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function percentEncode(str) {
  return encodeURIComponent(String(str))
    .replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function randomHex(byteCount) {
  const buf = new Uint8Array(byteCount);
  crypto.getRandomValues(buf);
  return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(atob(padded));
  } catch (_) {
    return null;
  }
}

function jwtExpiresAtMs(token, fallbackSec = 3600) {
  const payload = decodeJwtPayload(token);
  const exp = Number(payload?.exp);
  if (Number.isFinite(exp) && exp > 0) return exp * 1000;
  return Date.now() + fallbackSec * 1000;
}

/**
 * Constant-time token comparison using fixed-size SHA-256 digests.
 */
export async function verifySecretToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const encoder = new TextEncoder();
  const [aBuf, bBuf] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected))
  ]);
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(aBuf, bBuf);
  }
  const a = new Uint8Array(aBuf);
  const b = new Uint8Array(bBuf);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Build an OAuth 1.0a Authorization header signed with HMAC-SHA1 via Web Crypto.
 */
export async function buildOAuth1Header({ method, url, consumerKey, consumerSecret, token, tokenSecret, timestamp, nonce, bodyParams }) {
  const parsed = new URL(url);
  const baseUrl = `${parsed.origin}${parsed.pathname}`;
  const oauthParams = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce || randomHex(16),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp ?? Math.floor(Date.now() / 1000)),
    oauth_token: token,
    oauth_version: '1.0'
  };

  const pairs = [];
  for (const [k, v] of parsed.searchParams.entries()) pairs.push([percentEncode(k), percentEncode(v)]);
  if (bodyParams && typeof bodyParams === 'object') {
    const entries = bodyParams instanceof URLSearchParams ? bodyParams.entries() : Object.entries(bodyParams);
    for (const [k, v] of entries) {
      if (v !== undefined && v !== null && v !== '') pairs.push([percentEncode(k), percentEncode(v)]);
    }
  }
  for (const [k, v] of Object.entries(oauthParams)) pairs.push([percentEncode(k), percentEncode(v)]);
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));

  const paramString = pairs.map(([k, v]) => `${k}=${v}`).join('&');
  const signatureBase = `${method.toUpperCase()}&${percentEncode(baseUrl)}&${percentEncode(paramString)}`;
  const signingKey = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;

  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(signingKey),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(signatureBase));
  oauthParams.oauth_signature = bytesToBase64(new Uint8Array(sigBuf));

  const headerParts = Object.keys(oauthParams)
    .sort()
    .map(k => `${percentEncode(k)}="${percentEncode(oauthParams[k])}"`);
  return `OAuth ${headerParts.join(', ')}`;
}

async function resolveConsumerCredentials(env, fetchFn) {
  if (env.GARMIN_CONSUMER_KEY && env.GARMIN_CONSUMER_SECRET) {
    return { consumerKey: env.GARMIN_CONSUMER_KEY, consumerSecret: env.GARMIN_CONSUMER_SECRET };
  }
  if (memConsumerCache && memConsumerCache.expiresAt > Date.now()) {
    return { consumerKey: memConsumerCache.consumerKey, consumerSecret: memConsumerCache.consumerSecret };
  }
  if (env.TOKEN_CACHE && typeof env.TOKEN_CACHE.get === 'function') {
    try {
      const cached = await env.TOKEN_CACHE.get(KV_CONSUMER_KEY, { type: 'json' });
      if (cached && cached.consumerKey && cached.consumerSecret) {
        memConsumerCache = { ...cached, expiresAt: Date.now() + 86_400_000 };
        return cached;
      }
    } catch (_) {}
  }
  const resp = await fetchWithTimeout(fetchFn, OAUTH_CONSUMER_URL, { headers: { 'User-Agent': GARMIN_MOBILE_UA } });
  if (!resp.ok) {
    const err = new Error(`Garmin OAuth consumer config konnte nicht geladen werden (${resp.status}). Setze GARMIN_CONSUMER_KEY/SECRET als Worker-Secret.`);
    err.status = resp.status;
    throw err;
  }
  const data = await resp.json();
  if (!data?.consumer_key || !data?.consumer_secret) {
    throw new Error('Ungültige Garmin OAuth consumer config.');
  }
  const creds = { consumerKey: data.consumer_key, consumerSecret: data.consumer_secret };
  memConsumerCache = { ...creds, expiresAt: Date.now() + 86_400_000 };
  if (env.TOKEN_CACHE && typeof env.TOKEN_CACHE.put === 'function') {
    await env.TOKEN_CACHE.put(KV_CONSUMER_KEY, JSON.stringify(creds), { expirationTtl: 86400 }).catch(() => {});
  }
  return creds;
}

// Keep the in-app login (rotating DI refresh token) well beyond the access-token lifetime.
const DI_LOGIN_TTL_SEC = 86400 * 180;

function hasKvStore(env) {
  return Boolean(env?.TOKEN_CACHE && typeof env.TOKEN_CACHE.get === 'function' && typeof env.TOKEN_CACHE.put === 'function');
}

/** DI token set saved in KV by the in-app Garmin login (or by a previous refresh). */
export async function getStoredGarminLogin(env) {
  if (!hasKvStore(env)) return null;
  const cached = await env.TOKEN_CACHE.get(KV_DI_KEY, { type: 'json' }).catch(() => null);
  return cached && cached.refresh_token && cached.client_id ? cached : null;
}

/** Persist tokens from the in-app Garmin login. Requires the TOKEN_CACHE KV binding. */
export async function storeGarminLogin(env, { diToken, diRefreshToken, diClientId, expiresIn }) {
  if (!hasKvStore(env)) {
    const err = new Error('KV-Namespace TOKEN_CACHE ist nicht gebunden – Garmin-Login kann nicht gespeichert werden.');
    err.httpStatus = 503;
    throw err;
  }
  if (!diRefreshToken || !diClientId) {
    const err = new Error('Garmin lieferte keinen Refresh-Token – Login kann nicht dauerhaft gespeichert werden.');
    err.httpStatus = 502;
    throw err;
  }
  const entry = {
    access_token: diToken || null,
    refresh_token: diRefreshToken,
    client_id: decodeJwtPayload(diToken)?.client_id || diClientId,
    expires_at: diToken ? jwtExpiresAtMs(diToken, Number(expiresIn) || 3600) : 0,
    source: 'app-login',
    connected_at: Date.now()
  };
  await env.TOKEN_CACHE.put(KV_DI_KEY, JSON.stringify(entry), { expirationTtl: DI_LOGIN_TTL_SEC });
  await env.TOKEN_CACHE.delete(KV_OAUTH2_KEY).catch(() => {});
  return entry;
}

/** Remove the stored in-app Garmin login (and any cached access tokens). */
export async function clearGarminLogin(env) {
  memTokenCache.clear();
  if (!hasKvStore(env)) return;
  await env.TOKEN_CACHE.delete(KV_DI_KEY).catch(() => {});
  await env.TOKEN_CACHE.delete(KV_OAUTH2_KEY).catch(() => {});
}

export function normalizeGarminDomain(rawDomain) {
  const cleaned = String(rawDomain || 'garmin.com')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
  return cleaned || 'garmin.com';
}

export function isGarminConfigured(env) {
  if (!env) return false;
  return Boolean(
    env.GARMIN_DI_TOKEN ||
    (env.GARMIN_DI_REFRESH_TOKEN && env.GARMIN_DI_CLIENT_ID) ||
    env.GARMIN_OAUTH2_TOKEN ||
    (env.GARMIN_OAUTH1_TOKEN && env.GARMIN_OAUTH1_SECRET)
  );
}

export function canRefreshGarminToken(env) {
  if (!env) return false;
  return Boolean(
    (env.GARMIN_DI_REFRESH_TOKEN && env.GARMIN_DI_CLIENT_ID) ||
    (!env.GARMIN_OAUTH2_TOKEN && !env.GARMIN_DI_TOKEN && env.GARMIN_OAUTH1_TOKEN && env.GARMIN_OAUTH1_SECRET)
  );
}

function memTokenKey(env) {
  const domain = normalizeGarminDomain(env?.GARMIN_DOMAIN);
  if (env?.GARMIN_DI_REFRESH_TOKEN || env?.GARMIN_DI_TOKEN) {
    return `di:${domain}:${env.GARMIN_DI_CLIENT_ID || ''}:${(env.GARMIN_DI_REFRESH_TOKEN || env.GARMIN_DI_TOKEN || '').slice(0, 24)}`;
  }
  return `o1:${domain}:${env?.GARMIN_OAUTH1_TOKEN || ''}`;
}

export async function invalidateGarminAccessToken(env) {
  const key = memTokenKey(env);
  const existing = memTokenCache.get(key);
  if (existing && existing.refresh_token) {
    // Keep any rotated refresh_token, only expire the access_token
    memTokenCache.set(key, { ...existing, access_token: null, expires_at: 0 });
  } else {
    memTokenCache.delete(key);
  }
  if (env?.TOKEN_CACHE && typeof env.TOKEN_CACHE.delete === 'function') {
    await env.TOKEN_CACHE.delete(KV_OAUTH2_KEY).catch(() => {});
    if (typeof env.TOKEN_CACHE.get === 'function') {
      const cached = await env.TOKEN_CACHE.get(KV_DI_KEY, { type: 'json' }).catch(() => null);
      if (cached && cached.refresh_token) {
        await env.TOKEN_CACHE.put(KV_DI_KEY, JSON.stringify({ ...cached, access_token: null, expires_at: 0 })).catch(() => {});
      } else {
        await env.TOKEN_CACHE.delete(KV_DI_KEY).catch(() => {});
      }
    }
  }
}

async function getDiAccessToken(env, fetchFn, options) {
  const domain = normalizeGarminDomain(env.GARMIN_DOMAIN);
  const cacheKey = memTokenKey(env);
  const hasKv = Boolean(env.TOKEN_CACHE && typeof env.TOKEN_CACHE.get === 'function');

  let cached = null;
  if (hasKv) {
    cached = await env.TOKEN_CACHE.get(KV_DI_KEY, { type: 'json' }).catch(() => null);
  } else {
    cached = memTokenCache.get(cacheKey) || null;
  }

  // 1) Return cached refreshed access token if still valid
  if (!options.forceRefresh && cached?.access_token && Number(cached.expires_at) > Date.now() + 60_000) {
    return cached.access_token;
  }

  // 2) Return configured initial GARMIN_DI_TOKEN if still valid and not forcing refresh
  if (!options.forceRefresh && env.GARMIN_DI_TOKEN) {
    const expMs = jwtExpiresAtMs(env.GARMIN_DI_TOKEN, 3600);
    if (expMs > Date.now() + 60_000) {
      return env.GARMIN_DI_TOKEN;
    }
  }

  // 3) Refresh via diauth.{domain}/di-oauth2-service/oauth/token
  const refreshToken = cached?.refresh_token || env.GARMIN_DI_REFRESH_TOKEN;
  const clientId = cached?.client_id || env.GARMIN_DI_CLIENT_ID || decodeJwtPayload(env.GARMIN_DI_TOKEN)?.client_id;
  if (!refreshToken || !clientId) {
    if (env.GARMIN_DI_TOKEN && !options.forceRefresh) return env.GARMIN_DI_TOKEN;
    const err = new Error('Garmin DI-Token abgelaufen und kein GARMIN_DI_REFRESH_TOKEN / GARMIN_DI_CLIENT_ID hinterlegt.');
    err.status = 401;
    throw err;
  }

  const tokenUrl = `https://diauth.${domain}/di-oauth2-service/oauth/token`;
  const resp = await fetchWithTimeout(fetchFn, tokenUrl, {
    method: 'POST',
    headers: {
      ...GARMIN_NATIVE_HEADERS,
      'Authorization': `Basic ${btoa(`${clientId}:`)}`,
      'Accept': 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cache-Control': 'no-cache'
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken
    }).toString()
  });

  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    const hint = resp.status === 401 || resp.status === 400
      ? ' Bitte in den IRON.LOG-Einstellungen erneut „Mit Garmin verbinden“.'
      : '';
    const err = new Error(`Garmin DI-Token-Refresh fehlgeschlagen (${resp.status}): ${detail.slice(0, 160)}${hint}`);
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  if (!data?.access_token) {
    throw new Error('Garmin DI-Refresh-Antwort enthält keinen access_token.');
  }

  const nextClientId = decodeJwtPayload(data.access_token)?.client_id || clientId;
  const nextRefresh = data.refresh_token || refreshToken;
  const expiresAt = jwtExpiresAtMs(data.access_token, Number(data.expires_in) || 3600);
  const entry = {
    access_token: data.access_token,
    refresh_token: nextRefresh,
    client_id: nextClientId,
    expires_at: expiresAt
  };

  if (hasKv && typeof env.TOKEN_CACHE.put === 'function') {
    // Store longer than access token so rotated refresh_token survives
    await env.TOKEN_CACHE.put(KV_DI_KEY, JSON.stringify(entry), { expirationTtl: DI_LOGIN_TTL_SEC }).catch(() => {});
  } else {
    memTokenCache.set(cacheKey, entry);
  }

  return data.access_token;
}

/**
 * Obtain a valid Garmin Connect Bearer access token.
 * Priority:
 *  1) Garmin 2026 DI OAuth2 tokens (GARMIN_DI_TOKEN / GARMIN_DI_REFRESH_TOKEN + GARMIN_DI_CLIENT_ID)
 *  2) Direct GARMIN_OAUTH2_TOKEN secret
 *  3) Legacy OAuth1 -> OAuth2 exchange (GARMIN_OAUTH1_TOKEN + GARMIN_OAUTH1_SECRET)
 */
export async function getGarminAccessToken(env, fetchFn = fetch, options = {}) {
  if (env.GARMIN_DI_TOKEN || (env.GARMIN_DI_REFRESH_TOKEN && env.GARMIN_DI_CLIENT_ID)) {
    return getDiAccessToken(env, fetchFn, options);
  }
  if (await getStoredGarminLogin(env)) {
    return getDiAccessToken(env, fetchFn, options);
  }
  if (env.GARMIN_OAUTH2_TOKEN) {
    return env.GARMIN_OAUTH2_TOKEN;
  }
  if (!env.GARMIN_OAUTH1_TOKEN || !env.GARMIN_OAUTH1_SECRET) {
    const err = new Error('Garmin nicht verbunden – bitte in den IRON.LOG-Einstellungen „Mit Garmin verbinden“ (oder Worker-Secrets GARMIN_DI_* setzen).');
    err.httpStatus = 503;
    throw err;
  }

  const cacheKey = memTokenKey(env);
  const hasKv = Boolean(env.TOKEN_CACHE && typeof env.TOKEN_CACHE.get === 'function');

  if (!options.forceRefresh && hasKv) {
    try {
      const cached = await env.TOKEN_CACHE.get(KV_OAUTH2_KEY, { type: 'json' });
      if (cached && cached.access_token && Number(cached.expires_at) > Date.now() + 60_000) {
        return cached.access_token;
      }
    } catch (_) {}
  } else if (!options.forceRefresh && !hasKv) {
    const mem = memTokenCache.get(cacheKey);
    if (mem && mem.access_token && Number(mem.expires_at) > Date.now() + 60_000) {
      return mem.access_token;
    }
  }

  const domain = normalizeGarminDomain(env.GARMIN_DOMAIN);
  const exchangeUrl = `https://connectapi.${domain}/oauth-service/oauth/exchange/user/2.0`;
  const { consumerKey, consumerSecret } = await resolveConsumerCredentials(env, fetchFn);
  const mfaToken = String(env.GARMIN_MFA_TOKEN || '').trim();
  const bodyParams = mfaToken ? { mfa_token: mfaToken } : null;
  const authHeader = await buildOAuth1Header({
    method: 'POST',
    url: exchangeUrl,
    consumerKey,
    consumerSecret,
    token: env.GARMIN_OAUTH1_TOKEN,
    tokenSecret: env.GARMIN_OAUTH1_SECRET,
    bodyParams
  });

  const resp = await fetchWithTimeout(fetchFn, exchangeUrl, {
    method: 'POST',
    headers: {
      'Authorization': authHeader,
      'User-Agent': 'com.garmin.android.apps.connectmobile',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json'
    },
    ...(bodyParams ? { body: new URLSearchParams(bodyParams).toString() } : {})
  });

  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    const hint = resp.status === 401
      ? ' OAuth1-Token ist abgelaufen oder ungültig – bitte neu anmelden.'
      : '';
    const err = new Error(`Garmin OAuth2-Token-Austausch fehlgeschlagen (${resp.status}): ${detail.slice(0, 160)}${hint}`);
    err.status = resp.status;
    throw err;
  }

  const tokenData = await resp.json();
  if (!tokenData?.access_token) {
    throw new Error('Garmin OAuth2-Antwort enthält keinen access_token.');
  }

  const expiresInSec = Math.max(60, Number(tokenData.expires_in) || 3600);
  const payload = {
    access_token: tokenData.access_token,
    expires_at: Date.now() + expiresInSec * 1000
  };
  if (hasKv && typeof env.TOKEN_CACHE.put === 'function') {
    await env.TOKEN_CACHE.put(KV_OAUTH2_KEY, JSON.stringify(payload), {
      expirationTtl: Math.max(60, expiresInSec - 30)
    }).catch(() => {});
  } else {
    memTokenCache.set(cacheKey, payload);
  }

  return tokenData.access_token;
}

export { GARMIN_MOBILE_UA, GARMIN_NATIVE_HEADERS };
