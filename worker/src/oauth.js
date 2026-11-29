/* Web Crypto helpers for IRON.LOG Garmin Sync Worker:
   - Constant-time bearer token verification
   - OAuth 1.0a HMAC-SHA1 request signing (Web Crypto)
   - Garmin OAuth1 -> OAuth2 access token exchange (+ optional KV cache) */

const GARMIN_MOBILE_UA = 'com.garmin.android.apps.connectmobile';
const OAUTH_CONSUMER_URL = 'https://thegarth.s3.amazonaws.com/oauth_consumer.json';
const KV_OAUTH2_KEY = 'garmin_oauth2_token_v1';
const KV_CONSUMER_KEY = 'garmin_oauth_consumer_v1';
const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;

// Isolate-level in-memory caches (helps when KV TOKEN_CACHE is not bound on free tier)
let memConsumerCache = null; // { consumerKey, consumerSecret, expiresAt }
const memTokenCache = new Map(); // `${domain}:${oauth1Token}` -> { access_token, expires_at }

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

function memTokenKey(env) {
  return `${normalizeGarminDomain(env?.GARMIN_DOMAIN)}:${env?.GARMIN_OAUTH1_TOKEN || ''}`;
}

export async function invalidateGarminAccessToken(env) {
  memTokenCache.delete(memTokenKey(env));
  if (env?.TOKEN_CACHE && typeof env.TOKEN_CACHE.delete === 'function') {
    await env.TOKEN_CACHE.delete(KV_OAUTH2_KEY).catch(() => {});
  }
}

export function normalizeGarminDomain(rawDomain) {
  const cleaned = String(rawDomain || 'garmin.com')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
  return cleaned || 'garmin.com';
}

/**
 * Obtain a valid Garmin Connect OAuth2 Bearer access token.
 * Priority:
 *  1) Direct GARMIN_OAUTH2_TOKEN secret (optional, e.g. quick testing)
 *  2) Cached OAuth2 token in optional KV binding TOKEN_CACHE or isolate memory (unless forceRefresh)
 *  3) Exchange GARMIN_OAUTH1_TOKEN + GARMIN_OAUTH1_SECRET (+ optional GARMIN_MFA_TOKEN) for fresh OAuth2 token
 */
export async function getGarminAccessToken(env, fetchFn = fetch, options = {}) {
  if (env.GARMIN_OAUTH2_TOKEN) {
    return env.GARMIN_OAUTH2_TOKEN;
  }
  if (!env.GARMIN_OAUTH1_TOKEN || !env.GARMIN_OAUTH1_SECRET) {
    const err = new Error('Garmin-Zugangsdaten fehlen im Worker (GARMIN_OAUTH1_TOKEN / GARMIN_OAUTH1_SECRET).');
    err.httpStatus = 503;
    throw err;
  }

  const cacheKey = memTokenKey(env);
  const hasKv = Boolean(env.TOKEN_CACHE && typeof env.TOKEN_CACHE.get === 'function');

  // Optional KV cache check (takes precedence when configured)
  if (!options.forceRefresh && hasKv) {
    try {
      const cached = await env.TOKEN_CACHE.get(KV_OAUTH2_KEY, { type: 'json' });
      if (cached && cached.access_token && Number(cached.expires_at) > Date.now() + 60_000) {
        return cached.access_token;
      }
    } catch (_) {
      // Cache miss or KV error: fall through to fresh exchange
    }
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
      'User-Agent': GARMIN_MOBILE_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json'
    },
    ...(bodyParams ? { body: new URLSearchParams(bodyParams).toString() } : {})
  });

  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    const hint = resp.status === 401
      ? ' OAuth1-Token ist abgelaufen oder ungültig – bitte per garth neu erzeugen.'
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

export { GARMIN_MOBILE_UA };
