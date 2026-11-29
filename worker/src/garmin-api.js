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

function isCardioOrWodActivity(act) {
  const typeKey = String(act?.activityType?.typeKey || '').toLowerCase();
  return /(?:cardio|running|treadmill|track_running|trail_running|indoor_rowing|rowing|cycling|indoor_cycling|hiit|elliptical|stair_climbing|cross_country|functional)/i.test(typeKey);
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

function normalizeWorkoutId(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  return /^\d+$/.test(s) ? s : null;
}

async function findExistingWorkoutIdByName(env, accessToken, workoutName, fetchFn) {
  const target = String(workoutName || '').trim().toLowerCase();
  if (!target) return null;
  const base = apiBase(env);
  const resp = await fetchWithTimeout(fetchFn, `${base}/workout-service/workouts?start=0&limit=50`, {
    method: 'GET',
    headers: authHeaders(env, accessToken)
  });
  if (resp.status === 401) {
    throw garminError('Garmin OAuth2-Token abgelaufen (401).', 401);
  }
  if (!resp.ok) return null;
  const list = await resp.json().catch(() => null);
  if (!Array.isArray(list)) return null;
  const hit = list.find(w => String(w?.workoutName || '').trim().toLowerCase() === target);
  return normalizeWorkoutId(hit?.workoutId ?? hit?.id);
}

export async function pushWorkoutToConnect(env, accessToken, workout, options = {}, fetchFn = fetch) {
  const base = apiBase(env);
  const payload = sanitizeWorkoutPayload(workout);
  let workoutId = null;
  let workoutName = payload?.workoutName || 'IRON.LOG';
  let updated = false;

  if (options.updateExisting) {
    const preferredId = normalizeWorkoutId(options.existingWorkoutId);
    const candidateId = preferredId || await findExistingWorkoutIdByName(env, accessToken, workoutName, fetchFn);
    const tryUpdate = async (targetId) => {
      const numericId = Number(targetId);
      const putPayload = { ...payload, workoutId: Number.isSafeInteger(numericId) ? numericId : targetId };
      const putResp = await fetchWithTimeout(fetchFn, `${base}/workout-service/workout/${encodeURIComponent(String(targetId))}`, {
        method: 'PUT',
        headers: authHeaders(env, accessToken, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(putPayload)
      });
      if (putResp.status === 401) {
        throw garminError('Garmin OAuth2-Token abgelaufen (401).', 401);
      }
      if (!putResp.ok) return null;
      const text = await putResp.text().catch(() => '');
      let bodyJson = null;
      try { bodyJson = text ? JSON.parse(text) : null; } catch (_) {}
      return {
        workoutId: bodyJson?.workoutId ?? bodyJson?.id ?? (Number.isSafeInteger(numericId) ? numericId : targetId),
        workoutName: bodyJson?.workoutName || workoutName
      };
    };

    let putResult = candidateId ? await tryUpdate(candidateId) : null;
    // If stored workoutId was deleted in Garmin Connect, try lookup by name once before creating a new workout
    if (!putResult && preferredId) {
      const byNameId = await findExistingWorkoutIdByName(env, accessToken, workoutName, fetchFn);
      if (byNameId && byNameId !== preferredId) {
        putResult = await tryUpdate(byNameId);
      }
    }
    if (putResult) {
      workoutId = putResult.workoutId;
      workoutName = putResult.workoutName;
      updated = true;
    }
  }

  if (!updated) {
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
    workoutId = created?.workoutId ?? created?.id ?? null;
    workoutName = created?.workoutName || workoutName;
  }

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
    workoutName,
    updated,
    scheduled,
    scheduleDate,
    ...(scheduleError ? { scheduleError } : {})
  };
}

export async function fetchRecentStrengthActivities(env, accessToken, { limit = 10, startDate = null, includeCardio = false } = {}, fetchFn = fetch) {
  const base = apiBase(env);
  const clampedLimit = Math.max(1, Math.min(20, Number(limit) || 10));
  const params = new URLSearchParams({
    start: '0',
    limit: String(clampedLimit)
  });
  if (!includeCardio) {
    params.set('activityType', 'fitness_equipment');
  }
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
  const candidates = (Array.isArray(rawList) ? rawList : []).filter(act =>
    isStrengthActivity(act) || (includeCardio && isCardioOrWodActivity(act))
  );

  const enriched = await mapWithConcurrency(candidates, 4, async (act) => {
    const activityId = act.activityId;
    const isStrength = isStrengthActivity(act);
    let exerciseSets = [];
    if (isStrength && activityId != null) {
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

    const isCardio = !isStrength && isCardioOrWodActivity(act);
    return {
      activityId,
      activityName: act.activityName || (isCardio ? 'Garmin Cardio' : 'Garmin Krafttraining'),
      activityType: act?.activityType?.typeKey || 'strength_training',
      isCardio,
      startTimeLocal: act.startTimeLocal || null,
      startTimeGMT: act.startTimeGMT || null,
      durationSec: toPositiveInt(act.duration),
      distanceMeters: toPositiveNumber(act.distance),
      calories: toPositiveInt(act.calories),
      avgHR: toPositiveInt(act.averageHR),
      maxHR: toPositiveInt(act.maxHR),
      exerciseSets
    };
  });

  return enriched.filter(a => a.exerciseSets.length > 0 || (includeCardio && a.isCardio && (a.durationSec || a.distanceMeters)));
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
