/* IRON.LOG Personal Garmin Sync Cloudflare Worker.
   Free-tier compatible personal relay between the IRON.LOG PWA (Firefox Android,
   iOS, desktop) and Garmin Connect.
   Routes:
     GET  /api/health
     POST /api/workouts/push
     GET  /api/activities?limit=10&startDate=YYYY-MM-DD
     GET  /api/activities/:id/fit */

import { canRefreshGarminToken, getGarminAccessToken, invalidateGarminAccessToken, isGarminConfigured, normalizeGarminDomain, verifySecretToken } from './oauth.js';
import { fetchActivityFitStream, fetchRecentStrengthActivities, pushWorkoutToConnect } from './garmin-api.js';

const MAX_PUSH_BODY_BYTES = 262_144; // 256 KB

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
    if (err && err.status === 401 && canRefreshGarminToken(env)) {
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
      const garminConfigured = isGarminConfigured(env);
      console.log(JSON.stringify({ message: 'health check', garminConfigured }));
      return jsonResponse({
        ok: true,
        service: 'ironlog-garmin-sync',
        garminConfigured,
        domain: normalizeGarminDomain(env.GARMIN_DOMAIN)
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
    console.error(JSON.stringify({ message: 'worker request failed', path, status, upstreamStatus: error?.status ?? null, error: message }));
    return jsonResponse({ error: message, ...(error?.status ? { upstreamStatus: error.status } : {}) }, status, request, env);
  }
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  }
};
