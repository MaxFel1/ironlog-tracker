/* IRON.LOG Personal Garmin Sync Cloudflare Worker.
   Free-tier compatible personal relay between the IRON.LOG PWA (Firefox Android,
   iOS, desktop) and Garmin Connect.
   Routes:
     GET  /api/health
     POST /api/auth/login   (in-app Garmin login: {email,password} or {mfaSession,mfaCode})
     POST /api/auth/logout
     POST /api/workouts/push
     GET  /api/activities?limit=10&startDate=YYYY-MM-DD
     GET  /api/activities/:id/fit */

import { canRefreshGarminToken, clearGarminLogin, getGarminAccessToken, getStoredGarminLogin, invalidateGarminAccessToken, isGarminConfigured, normalizeGarminDomain, storeGarminLogin, verifySecretToken } from './oauth.js';
import { fetchActivityFitStream, fetchRecentStrengthActivities, pushWorkoutToConnect } from './garmin-api.js';
import { completeGarminMfaDirect, loginGarminDirect, probeGarminSso } from './garmin-sso.js';

const MAX_PUSH_BODY_BYTES = 262_144; // 256 KB
const MFA_PENDING_PREFIX = 'garmin_mfa_pending_v1:';
const MFA_PENDING_TTL_SEC = 600;

function hasKv(env) {
  return Boolean(env?.TOKEN_CACHE && typeof env.TOKEN_CACHE.put === 'function');
}

function randomId() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function corsHeaders(request, env, extra = {}) {
  const origin = (request.headers.get('Origin') || '').replace(/\/+$/, '');
  const allowed = String(env?.ALLOWED_ORIGINS || '*')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  let allowOrigin = '';
  if (allowed.includes('*')) {
    allowOrigin = origin || '*';
  } else if (origin && allowed.includes(origin)) {
    allowOrigin = origin;
  }

  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
    ...extra
  };
  if (allowOrigin) headers['Access-Control-Allow-Origin'] = allowOrigin;
  return headers;
}

function jsonResponse(data, status, request, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(request, env)
    }
  });
}

function extractBearer(request) {
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

async function withGarminAuth(env, fetchFn, fn) {
  const accessToken = await getGarminAccessToken(env, fetchFn);
  try {
    return await fn(accessToken);
  } catch (err) {
    if (err && err.status === 401 && (canRefreshGarminToken(env) || await getStoredGarminLogin(env))) {
      await invalidateGarminAccessToken(env);
      const freshToken = await getGarminAccessToken(env, fetchFn, { forceRefresh: true });
      return await fn(freshToken);
    }
    throw err;
  }
}

export async function handleRequest(request, env, _ctx, fetchFn = fetch) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  }

  if (!env?.IRONLOG_SYNC_TOKEN) {
    console.error(JSON.stringify({ message: 'missing worker secret', secret: 'IRONLOG_SYNC_TOKEN' }));
    return jsonResponse({ error: 'Worker nicht konfiguriert: IRONLOG_SYNC_TOKEN Secret fehlt.' }, 503, request, env);
  }

  const providedToken = extractBearer(request);
  const authorized = await verifySecretToken(providedToken, env.IRONLOG_SYNC_TOKEN);
  if (!authorized) {
    return jsonResponse({ error: 'Nicht autorisiert. Bitte Sync-Token in den IRON.LOG-Einstellungen prüfen.' }, 401, request, env);
  }

  try {
    if (request.method === 'GET' && path === '/api/health') {
      const stored = await getStoredGarminLogin(env);
      const garminConfigured = isGarminConfigured(env) || Boolean(stored);
      const authSource = stored?.source === 'app-login' ? 'app-login' : (isGarminConfigured(env) ? 'secrets' : (stored ? 'kv' : null));
      console.log(JSON.stringify({ message: 'health check', garminConfigured, authSource }));
      return jsonResponse({
        ok: true,
        service: 'ironlog-garmin-sync',
        garminConfigured,
        authSource,
        connectedAt: stored?.connected_at || null,
        kvBound: hasKv(env),
        domain: normalizeGarminDomain(env.GARMIN_DOMAIN)
      }, 200, request, env);
    }

    if (request.method === 'POST' && path === '/api/auth/login') {
      if (!hasKv(env)) {
        return jsonResponse({ error: 'KV-Namespace TOKEN_CACHE ist im Worker nicht gebunden – In-App-Login nicht möglich.' }, 503, request, env);
      }
      let body;
      try {
        body = await request.json();
      } catch (_) {
        return jsonResponse({ error: 'Ungültiger JSON-Body.' }, 400, request, env);
      }
      let res;
      if (body?.mfaSession) {
        const sessionId = String(body.mfaSession);
        if (!/^[0-9a-f]{36}$/.test(sessionId)) {
          return jsonResponse({ error: 'Ungültige 2FA-Sitzung.' }, 400, request, env);
        }
        const pendingKey = MFA_PENDING_PREFIX + sessionId;
        const pending = await env.TOKEN_CACHE.get(pendingKey, { type: 'json' }).catch(() => null);
        if (!pending) {
          return jsonResponse({ error: '2FA-Sitzung abgelaufen – bitte erneut anmelden.', code: 'MFA_SESSION_EXPIRED' }, 410, request, env);
        }
        res = await completeGarminMfaDirect(env, {
          mfaCode: body.mfaCode,
          mfaMethod: pending.mfaMethod || 'email',
          cookies: pending.cookies || {}
        }, fetchFn);
        await env.TOKEN_CACHE.delete(pendingKey).catch(() => {});
      } else {
        res = await loginGarminDirect(env, {
          email: body?.email,
          password: body?.password,
          delayMs: body?.delayMs ?? 2500
        }, fetchFn);
      }

      if (res.status === 'mfa_required') {
        const mfaSession = randomId();
        await env.TOKEN_CACHE.put(MFA_PENDING_PREFIX + mfaSession, JSON.stringify({
          cookies: res.cookies,
          mfaMethod: res.mfaMethod
        }), { expirationTtl: MFA_PENDING_TTL_SEC });
        console.log(JSON.stringify({ message: 'garmin login mfa_required', mfaMethod: res.mfaMethod }));
        return jsonResponse({ ok: true, status: 'mfa_required', mfaMethod: res.mfaMethod, mfaSession }, 200, request, env);
      }

      const entry = await storeGarminLogin(env, res);
      console.log(JSON.stringify({ message: 'garmin login stored', clientId: entry.client_id }));
      return jsonResponse({ ok: true, status: 'connected', connectedAt: entry.connected_at }, 200, request, env);
    }

    if (request.method === 'POST' && path === '/api/auth/logout') {
      await clearGarminLogin(env);
      console.log(JSON.stringify({ message: 'garmin login cleared' }));
      return jsonResponse({ ok: true, status: 'disconnected', garminConfigured: isGarminConfigured(env) }, 200, request, env);
    }

    if (request.method === 'GET' && path === '/api/auth/probe') {
      const probe = await probeGarminSso(env, fetchFn);
      console.log(JSON.stringify({ message: 'sso probe', status: probe.status, blocked: probe.blocked, cookies: probe.cookieCount }));
      return jsonResponse(probe, 200, request, env);
    }

    if (request.method === 'POST' && path === '/api/auth/test-login') {
      let body;
      try {
        body = await request.json();
      } catch (_) {
        return jsonResponse({ error: 'Ungültiger JSON-Body.' }, 400, request, env);
      }
      const res = body?.mfaCode
        ? await completeGarminMfaDirect(env, {
            mfaCode: body.mfaCode,
            mfaMethod: body.mfaMethod || 'email',
            cookies: body.cookies || {}
          }, fetchFn)
        : await loginGarminDirect(env, {
            email: body?.email,
            password: body?.password,
            delayMs: body?.delayMs ?? 2500
          }, fetchFn);

      if (res.status === 'mfa_required') {
        console.log(JSON.stringify({ message: 'sso test login mfa_required', mfaMethod: res.mfaMethod }));
        return jsonResponse({ ok: true, status: 'mfa_required', mfaMethod: res.mfaMethod, cookies: res.cookies }, 200, request, env);
      }
      console.log(JSON.stringify({ message: 'sso test login ok', clientId: res.diClientId }));
      return jsonResponse({
        ok: true,
        status: 'authenticated',
        hasDiToken: Boolean(res.diToken),
        hasRefreshToken: Boolean(res.diRefreshToken),
        diClientId: res.diClientId,
        expiresIn: res.expiresIn
      }, 200, request, env);
    }

    if (request.method === 'POST' && path === '/api/workouts/push') {
      const contentLength = Number(request.headers.get('Content-Length') || 0);
      if (Number.isFinite(contentLength) && contentLength > MAX_PUSH_BODY_BYTES) {
        return jsonResponse({ error: 'Workout-Payload ist zu groß (max. 256 KB).' }, 413, request, env);
      }
      const rawText = await request.text();
      if (new TextEncoder().encode(rawText).length > MAX_PUSH_BODY_BYTES) {
        return jsonResponse({ error: 'Workout-Payload ist zu groß (max. 256 KB).' }, 413, request, env);
      }
      let body;
      try {
        body = rawText ? JSON.parse(rawText) : null;
      } catch (_) {
        return jsonResponse({ error: 'Ungültiger JSON-Body.' }, 400, request, env);
      }
      const workout = body?.workout;
      if (!workout || typeof workout !== 'object' || !Array.isArray(workout.workoutSegments) || workout.workoutSegments.length === 0) {
        return jsonResponse({ error: 'Feld "workout" mit gültigen workoutSegments erforderlich.' }, 400, request, env);
      }
      let scheduleDate = null;
      if (body.scheduleDate !== null && body.scheduleDate !== undefined && body.scheduleDate !== '') {
        if (typeof body.scheduleDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.scheduleDate)) {
          return jsonResponse({ error: 'Feld "scheduleDate" muss im Format YYYY-MM-DD sein.' }, 400, request, env);
        }
        scheduleDate = body.scheduleDate;
      }
      const updateExisting = body.updateExisting === true;
      const existingWorkoutId = body.existingWorkoutId != null ? String(body.existingWorkoutId).trim() : null;
      if (existingWorkoutId && !/^\d+$/.test(existingWorkoutId)) {
        return jsonResponse({ error: 'Feld "existingWorkoutId" muss numerisch sein.' }, 400, request, env);
      }
      const result = await withGarminAuth(env, fetchFn, token =>
        pushWorkoutToConnect(env, token, workout, { scheduleDate, updateExisting, existingWorkoutId }, fetchFn)
      );
      console.log(JSON.stringify({ message: 'workout pushed', workoutId: result.workoutId, updated: result.updated, scheduled: result.scheduled }));
      return jsonResponse({ ok: true, ...result }, 200, request, env);
    }

    if (request.method === 'GET' && path === '/api/activities') {
      const limit = Number(url.searchParams.get('limit')) || 10;
      const startDate = url.searchParams.get('startDate') || null;
      const includeCardio = url.searchParams.get('includeCardio') === '1' || url.searchParams.get('includeCardio') === 'true';
      if (startDate && !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
        return jsonResponse({ error: 'Parameter "startDate" muss im Format YYYY-MM-DD sein.' }, 400, request, env);
      }
      const activities = await withGarminAuth(env, fetchFn, token =>
        fetchRecentStrengthActivities(env, token, { limit, startDate, includeCardio }, fetchFn)
      );
      console.log(JSON.stringify({ message: 'activities fetched', count: activities.length, includeCardio }));
      return jsonResponse({ ok: true, activities }, 200, request, env);
    }

    const fitMatch = /^\/api\/activities\/(\d+)\/fit$/.exec(path);
    if (request.method === 'GET' && fitMatch) {
      const activityId = fitMatch[1];
      const upstream = await withGarminAuth(env, fetchFn, token =>
        fetchActivityFitStream(env, token, activityId, fetchFn)
      );
      const headers = new Headers(corsHeaders(request, env, { 'Access-Control-Expose-Headers': 'Content-Disposition' }));
      headers.set('Content-Type', upstream.headers.get('Content-Type') || 'application/zip');
      headers.set('Content-Disposition', `attachment; filename="garmin-activity-${activityId}.zip"`);
      return new Response(upstream.body, { status: 200, headers });
    }

    return jsonResponse({ error: 'Route nicht gefunden.' }, 404, request, env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = Number.isInteger(error?.httpStatus) ? error.httpStatus : 502;
    console.error(JSON.stringify({
      message: 'worker request failed',
      path,
      status,
      step: error?.step || null,
      code: error?.code || null,
      upstreamStatus: error?.status ?? null,
      error: message
    }));
    return jsonResponse({
      error: message,
      ...(error?.step ? { step: error.step } : {}),
      ...(error?.code ? { code: error.code } : {}),
      ...(error?.status ? { upstreamStatus: error.status } : {})
    }, status, request, env);
  }
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  }
};
