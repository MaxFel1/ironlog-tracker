/* Garmin Connect API client for IRON.LOG personal sync worker.
   - Push structured strength workouts + schedule on calendar (syncs to Forerunner 245 Music)
   - List recent strength activities + fetch exerciseSets
   - Stream original activity FIT archive */

import { fetchWithTimeout, GARMIN_NATIVE_HEADERS, normalizeGarminDomain } from './oauth.js';

function apiHost(env) {
  return `connectapi.${normalizeGarminDomain(env?.GARMIN_DOMAIN)}`;
}

function toPositiveNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toPositiveInt(raw) {
  const n = toPositiveNumber(raw);
  return n !== null ? Math.round(n) : null;
}

function apiBase(env) {
  return `https://${apiHost(env)}`;
}

function authHeaders(env, accessToken, extra = {}) {
  return {
    ...GARMIN_NATIVE_HEADERS,
    'Authorization': `Bearer ${accessToken}`,
    'DI-Backend': apiHost(env),
    'Accept': 'application/json',
    ...extra
  };
}

function garminError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function pickPrimaryExercise(exercises) {
  if (!Array.isArray(exercises) || !exercises.length) return {};
  let best = exercises[0] || {};
  let bestProb = Number.isFinite(Number(best.probability)) ? Number(best.probability) : -Infinity;
  for (let i = 1; i < exercises.length; i++) {
    const item = exercises[i];
    const prob = Number.isFinite(Number(item?.probability)) ? Number(item.probability) : -Infinity;
    if (prob > bestProb) {
      best = item;
      bestProb = prob;
    }
  }
  return best || {};
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx], idx);
    }
  }));
  return results;
}

function isStrengthActivity(act) {
  const typeKey = String(act?.activityType?.typeKey || '').toLowerCase();
  return typeKey.includes('strength') || typeKey === 'fitness_equipment';
}

/**
 * Normalize Garmin Connect exerciseSets weight into kilograms.
 * Garmin's /exerciseSets endpoint returns weight in grams (e.g. 80000 = 80 kg)
 * or -1 / 0 / null for bodyweight sets.
 */
export function normalizeSetWeightKg(rawWeight) {
  const n = Number(rawWeight);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Values >= 500 are grams (0.5 kg = 500 g); smaller positive values are already kg
  const kg = n >= 500 ? n / 1000 : n;
  return Math.round(kg * 100) / 100;
}

function sanitizeWorkoutSteps(steps) {
  if (!Array.isArray(steps)) return steps;
  return steps.map(step => {
    if (!step || typeof step !== 'object') return step;
    const copy = { ...step };
    // Older watches like Forerunner 245 Music reject workouts with skipLastRestStep set
    delete copy.skipLastRestStep;
    if (Array.isArray(copy.workoutSteps)) {
      copy.workoutSteps = sanitizeWorkoutSteps(copy.workoutSteps);
    }
    return copy;
  });
}

function sanitizeWorkoutPayload(workout) {
  if (!workout || typeof workout !== 'object') return workout;
  const copy = { ...workout };
  if (Array.isArray(copy.workoutSegments)) {
    copy.workoutSegments = copy.workoutSegments.map(seg =>
      seg && typeof seg === 'object'
        ? { ...seg, workoutSteps: sanitizeWorkoutSteps(seg.workoutSteps) }
        : seg
    );
  }
  return copy;
}

export async function pushWorkoutToConnect(env, accessToken, workout, options = {}, fetchFn = fetch) {
  const base = apiBase(env);
  const payload = sanitizeWorkoutPayload(workout);
  const createResp = await fetchWithTimeout(fetchFn, `${base}/workout-service/workout`, {
    method: 'POST',
    headers: authHeaders(env, accessToken, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload)
  });

  if (!createResp.ok) {
    const detail = await createResp.text().catch(() => '');
    throw garminError(`Garmin Workout-Upload fehlgeschlagen (${createResp.status}): ${detail.slice(0, 200)}`, createResp.status);
  }

  const created = await createResp.json();
  const workoutId = created?.workoutId ?? created?.id ?? null;

  let scheduled = false;
  let scheduleDate = null;
  let scheduleError = null;
  if (workoutId && options.scheduleDate && /^\d{4}-\d{2}-\d{2}$/.test(options.scheduleDate)) {
    const schedResp = await fetchWithTimeout(fetchFn, `${base}/workout-service/schedule/${encodeURIComponent(String(workoutId))}`, {
      method: 'POST',
      headers: authHeaders(env, accessToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ date: options.scheduleDate })
    });
    if (schedResp.ok) {
      scheduled = true;
      scheduleDate = options.scheduleDate;
    } else {
      const detail = await schedResp.text().catch(() => '');
      scheduleError = `HTTP ${schedResp.status}${detail ? `: ${detail.slice(0, 120)}` : ''}`;
    }
  }

  return {
    workoutId,
    workoutName: created?.workoutName || workout?.workoutName || 'IRON.LOG',
    scheduled,
    scheduleDate,
    ...(scheduleError ? { scheduleError } : {})
  };
}

export async function fetchRecentStrengthActivities(env, accessToken, { limit = 10, startDate = null } = {}, fetchFn = fetch) {
  const base = apiBase(env);
  const clampedLimit = Math.max(1, Math.min(20, Number(limit) || 10));
  const params = new URLSearchParams({
    start: '0',
    limit: String(clampedLimit),
    activityType: 'fitness_equipment'
  });
  if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    params.set('startDate', startDate);
  }

  const listResp = await fetchWithTimeout(fetchFn, `${base}/activitylist-service/activities/search/activities?${params.toString()}`, {
    method: 'GET',
    headers: authHeaders(env, accessToken)
  });

  if (!listResp.ok) {
    const detail = await listResp.text().catch(() => '');
    throw garminError(`Garmin Aktivitäten konnten nicht geladen werden (${listResp.status}): ${detail.slice(0, 200)}`, listResp.status);
  }

  const rawList = await listResp.json();
  const candidates = (Array.isArray(rawList) ? rawList : []).filter(isStrengthActivity);

  const enriched = await mapWithConcurrency(candidates, 4, async (act) => {
    const activityId = act.activityId;
    let exerciseSets = [];
    if (activityId != null) {
      const setsResp = await fetchWithTimeout(fetchFn, `${base}/activity-service/activity/${encodeURIComponent(String(activityId))}/exerciseSets`, {
        method: 'GET',
        headers: authHeaders(env, accessToken)
      });
      if (setsResp.status === 401) {
        throw garminError('Garmin OAuth2-Token abgelaufen (401).', 401);
      }
      if (setsResp.ok) {
        const setsJson = await setsResp.json().catch(() => null);
        const rawSets = Array.isArray(setsJson?.exerciseSets) ? setsJson.exerciseSets : [];
        exerciseSets = rawSets
          .filter(s => String(s?.setType || '').toUpperCase() === 'ACTIVE')
          .map(s => {
            const primary = pickPrimaryExercise(s.exercises);
            return {
              category: primary.category || primary.exerciseCategory || s.category || null,
              exerciseName: primary.name || primary.exerciseName || s.exerciseName || null,
              reps: toPositiveInt(s.repetitionCount),
              weightKg: normalizeSetWeightKg(s.weight),
              durationSec: toPositiveInt(s.duration),
              startTime: s.startTime || null,
              wktStepIndex: s.wktStepIndex ?? null
            };
          });
      }
    }

    return {
      activityId,
      activityName: act.activityName || 'Garmin Krafttraining',
      activityType: act?.activityType?.typeKey || 'strength_training',
      startTimeLocal: act.startTimeLocal || null,
      startTimeGMT: act.startTimeGMT || null,
      durationSec: toPositiveInt(act.duration),
      calories: toPositiveInt(act.calories),
      avgHR: toPositiveInt(act.averageHR),
      maxHR: toPositiveInt(act.maxHR),
      exerciseSets
    };
  });

  return enriched.filter(a => a.exerciseSets.length > 0);
}

export async function fetchActivityFitStream(env, accessToken, activityId, fetchFn = fetch) {
  const base = apiBase(env);
  const resp = await fetchWithTimeout(fetchFn, `${base}/download-service/files/activity/${encodeURIComponent(String(activityId))}`, {
    method: 'GET',
    headers: authHeaders(env, accessToken, { 'Accept': '*/*' })
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw garminError(`Garmin Aktivitäts-Download fehlgeschlagen (${resp.status}): ${detail.slice(0, 160)}`, resp.status);
  }
  return resp;
}
