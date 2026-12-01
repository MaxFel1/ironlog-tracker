/* Auth helpers for the IRON.LOG Garmin Sync Worker:
   - Constant-time bearer token verification (IRONLOG_SYNC_TOKEN)
   - Garmin DI OAuth2 tokens from the in-app login, stored in KV (TOKEN_CACHE)
   - Automatic access-token refresh via diauth.{domain} with rotating refresh token */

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
const KV_DI_KEY = 'garmin_di_token_v1';
const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
// Keep the login (rotating DI refresh token) well beyond the access-token lifetime.
const DI_LOGIN_TTL_SEC = 86400 * 180;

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
  const exp = Number(decodeJwtPayload(token)?.exp);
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

export function normalizeGarminDomain(rawDomain) {
  const cleaned = String(rawDomain || 'garmin.com')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
  return cleaned || 'garmin.com';
}

export function hasKvStore(env) {
  return Boolean(env?.TOKEN_CACHE && typeof env.TOKEN_CACHE.get === 'function' && typeof env.TOKEN_CACHE.put === 'function');
}

function notConnectedError() {
  const err = new Error('Garmin nicht verbunden – bitte in den IRON.LOG-Einstellungen „Mit Garmin verbinden“.');
  err.httpStatus = 503;
  err.code = 'GARMIN_NOT_CONNECTED';
  return err;
}

/** DI token set saved in KV by the in-app Garmin login (and updated by refreshes). */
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
    connected_at: Date.now()
  };
  await env.TOKEN_CACHE.put(KV_DI_KEY, JSON.stringify(entry), { expirationTtl: DI_LOGIN_TTL_SEC });
  return entry;
}

/** Remove the stored Garmin login. */
export async function clearGarminLogin(env) {
  if (!hasKvStore(env)) return;
  await env.TOKEN_CACHE.delete(KV_DI_KEY).catch(() => {});
}

/** Expire the cached access token but keep the (possibly rotated) refresh token. */
export async function invalidateGarminAccessToken(env) {
  const stored = await getStoredGarminLogin(env);
  if (!stored) return;
  await env.TOKEN_CACHE.put(KV_DI_KEY, JSON.stringify({ ...stored, access_token: null, expires_at: 0 }), {
    expirationTtl: DI_LOGIN_TTL_SEC
  }).catch(() => {});
}

/**
 * Obtain a valid Garmin Connect Bearer access token from the stored login,
 * refreshing via diauth.{domain} when expired (or when forceRefresh is set).
 */
export async function getGarminAccessToken(env, fetchFn = fetch, options = {}) {
  const stored = await getStoredGarminLogin(env);
  if (!stored) throw notConnectedError();

  if (!options.forceRefresh && stored.access_token && Number(stored.expires_at) > Date.now() + 60_000) {
    return stored.access_token;
  }

  const domain = normalizeGarminDomain(env.GARMIN_DOMAIN);
  const resp = await fetchWithTimeout(fetchFn, `https://diauth.${domain}/di-oauth2-service/oauth/token`, {
    method: 'POST',
    headers: {
      ...GARMIN_NATIVE_HEADERS,
      'Authorization': `Basic ${btoa(`${stored.client_id}:`)}`,
      'Accept': 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cache-Control': 'no-cache'
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: stored.client_id,
      refresh_token: stored.refresh_token
    }).toString()
  });

  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    const rejected = resp.status === 401 || resp.status === 400;
    if (rejected) {
      // Refresh token revoked/expired: remember it so the app can show "neu anmelden".
      await env.TOKEN_CACHE.put(KV_DI_KEY, JSON.stringify({ ...stored, access_token: null, expires_at: 0, needs_relogin: true }), {
        expirationTtl: DI_LOGIN_TTL_SEC
      }).catch(() => {});
    }
    const hint = rejected ? ' Bitte in den IRON.LOG-Einstellungen erneut „Mit Garmin verbinden“.' : '';
    const err = new Error(`Garmin-Token-Erneuerung fehlgeschlagen (${resp.status}): ${detail.slice(0, 160)}${hint}`);
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  if (!data?.access_token) {
    throw new Error('Garmin-Refresh-Antwort enthält keinen access_token.');
  }

  await env.TOKEN_CACHE.put(KV_DI_KEY, JSON.stringify({
    ...stored,
    access_token: data.access_token,
    refresh_token: data.refresh_token || stored.refresh_token,
    client_id: decodeJwtPayload(data.access_token)?.client_id || stored.client_id,
    expires_at: jwtExpiresAtMs(data.access_token, Number(data.expires_in) || 3600)
  }), { expirationTtl: DI_LOGIN_TTL_SEC }).catch(() => {});

  return data.access_token;
}

export { GARMIN_MOBILE_UA, GARMIN_NATIVE_HEADERS };
