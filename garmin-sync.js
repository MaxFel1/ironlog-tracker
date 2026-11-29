/* Garmin Connect Cloud Sync client for IRON.LOG PWA.
   Speaks to the personal Cloudflare Worker (worker/src/index.js) over HTTPS.
   Works in Firefox Android, Safari, Chrome, and Node tests (injectable fetchFn). */
(function (root) {
  'use strict';

  function normalizeWorkerUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) throw new Error('Bitte zuerst die Cloudflare Worker-URL in den Einstellungen hinterlegen.');
    if (!/^https?:\/\/.+/i.test(trimmed)) {
      throw new Error('Ungültige Worker-URL (muss mit https:// beginnen).');
    }
    return trimmed;
  }

  function requireConfig(cfg) {
    const workerUrl = normalizeWorkerUrl(cfg && cfg.workerUrl);
    const token = String((cfg && cfg.token) || '').trim();
    if (!token) throw new Error('Bitte das Sync-Token in den Einstellungen hinterlegen.');
    const autoScheduleToday = cfg?.autoScheduleToday !== false;
    const scheduleMode = cfg?.scheduleMode === 'tomorrow' || cfg?.scheduleMode === 'none' || cfg?.scheduleMode === 'today'
      ? cfg.scheduleMode
      : (autoScheduleToday ? 'today' : 'none');
    const updateExisting = cfg?.updateExisting !== false;
    const includeCardio = cfg?.includeCardio === true;
    const lastPushedWorkouts = (cfg?.lastPushedWorkouts && typeof cfg.lastPushedWorkouts === 'object')
      ? cfg.lastPushedWorkouts
      : {};
    return { workerUrl, token, autoScheduleToday, scheduleMode, updateExisting, includeCardio, lastPushedWorkouts };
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

  function parseTimestampMs(raw, assumeUtc = false) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    const s = String(raw || '').trim();
    if (!s) return NaN;
    let iso = s.replace(' ', 'T');
    if (assumeUtc && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso)) iso += 'Z';
    return Date.parse(iso);
  }

  async function apiRequest(cfg, path, options = {}, fetchFn = root.fetch.bind(root)) {
    const { workerUrl, token } = requireConfig(cfg);
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 20000;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let resp;
    try {
      resp = await fetchFn(`${workerUrl}${path}`, {
        method: options.method || 'GET',
        headers: {
          'Authorization': `Bearer ${token}`,
          ...(options.body ? { 'Content-Type': 'application/json' } : {})
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        ...(controller ? { signal: controller.signal } : {})
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('Zeitüberschreitung beim Garmin-Sync. Bitte Verbindung prüfen und erneut versuchen.');
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const text = await resp.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) {}
    if (!resp.ok) {
      throw new Error((data && data.error) || `Garmin Sync Fehler (HTTP ${resp.status}).`);
    }
    return data;
  }

  async function checkHealth(cfg, fetchFn) {
    return apiRequest(cfg, '/api/health', { method: 'GET' }, fetchFn);
  }

  // In-app Garmin login: credentials go only to the user's own Worker, which runs
  // the Garmin SSO and keeps the resulting tokens in KV. Nothing is stored locally.
  async function loginGarmin(cfg, { email, password } = {}, fetchFn) {
    return apiRequest(cfg, '/api/auth/login', { method: 'POST', body: { email, password }, timeoutMs: 45000 }, fetchFn);
  }

  async function completeGarminMfa(cfg, { mfaSession, mfaCode } = {}, fetchFn) {
    return apiRequest(cfg, '/api/auth/login', { method: 'POST', body: { mfaSession, mfaCode }, timeoutMs: 45000 }, fetchFn);
  }

  async function logoutGarmin(cfg, fetchFn) {
    return apiRequest(cfg, '/api/auth/logout', { method: 'POST', body: {} }, fetchFn);
  }

  function localDateStr(offsetDays = 0) {
    const d = new Date();
    if (offsetDays) d.setDate(d.getDate() + offsetDays);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function localTodayStr() {
    return localDateStr(0);
  }

  function resolveScheduleDate(cfg) {
    if (cfg.scheduleMode === 'tomorrow') return localDateStr(1);
    if (cfg.scheduleMode === 'none') return null;
    return localDateStr(0);
  }

  async function pushWorkout(cfg, day, history, options = {}, fetchFn) {
    if (!root.GarminConnectAdapter) throw new Error('garmin-connect.js nicht geladen.');
    const normalizedCfg = requireConfig(cfg);
    const workout = root.GarminConnectAdapter.buildWorkout(day, history, { allowFallback: true });
    const stepCount = typeof root.GarminConnectAdapter.countWorkoutSteps === 'function'
      ? root.GarminConnectAdapter.countWorkoutSteps(workout)
      : 0;
    const scheduleDate = options.scheduleDate !== undefined
      ? options.scheduleDate
      : resolveScheduleDate(normalizedCfg);
    const updateExisting = options.updateExisting !== undefined
      ? Boolean(options.updateExisting)
      : normalizedCfg.updateExisting;
    const dayKey = String(day?.code || day?.name || '').trim();
    const remembered = dayKey ? normalizedCfg.lastPushedWorkouts[dayKey] : null;
    const existingWorkoutId = options.existingWorkoutId !== undefined
      ? options.existingWorkoutId
      : (remembered?.workoutId || null);

    const res = await apiRequest(normalizedCfg, '/api/workouts/push', {
      method: 'POST',
      body: {
        workout,
        scheduleDate,
        updateExisting,
        ...(existingWorkoutId ? { existingWorkoutId } : {})
      }
    }, fetchFn);

    return {
      ...res,
      workoutName: res?.workoutName || workout.workoutName,
      exerciseCount: (day.exercises || []).length,
      stepCount,
      stepLimitWarning: stepCount > 50
    };
  }

  function orderPlans(plans, activePlanId) {
    const list = Array.isArray(plans) ? plans : [];
    if (!activePlanId) return list;
    const active = list.filter(p => p && p.id === activePlanId);
    const rest = list.filter(p => !p || p.id !== activePlanId);
    return [...active, ...rest];
  }

  function resolvePlanExercise(name, category, exerciseName, plans, activePlanId) {
    const ordered = orderPlans(plans, activePlanId);
    const norm = s => String(s || '').trim().toLocaleLowerCase('de');
    const targetNorm = norm(name);
    const cat = String(category || '').toUpperCase();
    const exCode = String(exerciseName || '').toUpperCase();
    const catalogTarget = root.GarminCatalog
      ? (root.GarminCatalog.findByConnect(cat, exCode) || root.GarminCatalog.findByName(name))
      : null;

    for (const plan of ordered) {
      for (const day of plan.days || []) {
        for (const ex of day.exercises || []) {
          if (norm(ex.name) === targetNorm) return ex;
        }
      }
    }
    if (root.GarminCatalog && (catalogTarget || (cat && exCode))) {
      for (const plan of ordered) {
        for (const day of plan.days || []) {
          for (const ex of day.exercises || []) {
            const hit = root.GarminCatalog.findByName(ex.name);
            if (!hit) continue;
            if (cat && exCode && hit.connect && hit.connect[0] === cat && hit.connect[1] === exCode) {
              return ex;
            }
            if (catalogTarget && hit.name === catalogTarget.name) {
              return ex;
            }
          }
        }
      }
    }
    // Category-only fallback (common on Forerunner 245 Music auto-detection when subtype is null):
    // only match if a single distinct exercise in the active/ordered plan has that category.
    if (root.GarminCatalog && cat && !exCode) {
      const catHits = [];
      for (const plan of ordered) {
        for (const day of plan.days || []) {
          for (const ex of day.exercises || []) {
            const hit = root.GarminCatalog.findByName(ex.name);
            if (hit && hit.connect && hit.connect[0] === cat) {
              catHits.push(ex);
            }
          }
        }
        if (catHits.length === 1) return catHits[0];
        if (catHits.length > 1) return null; // ambiguous within this plan
      }
    }
    return null;
  }

  function extractDateString(act) {
    const local = String(act?.startTimeLocal || '');
    const gmt = String(act?.startTimeGMT || '');
    const mLocal = /^(\d{4}-\d{2}-\d{2})/.exec(local);
    if (mLocal) return mLocal[1];
    const mGmt = /^(\d{4}-\d{2}-\d{2})/.exec(gmt);
    if (mGmt) return mGmt[1];
    return localTodayStr();
  }

  function activityToHistoryEntry(act, plans, options = {}) {
    const orderedPlans = orderPlans(plans, options.activePlanId);
    const rawSets = Array.isArray(act?.exerciseSets) ? act.exerciseSets : [];
    const exercises = [];
    const groupMap = new Map();

    for (const s of rawSets) {
      const cat = s.category || null;
      const exCode = s.exerciseName || null;
      const displayName = root.GarminCatalog
        ? root.GarminCatalog.displayNameForConnect(cat, exCode)
        : (exCode || cat || 'Garmin Übung');
      const matched = resolvePlanExercise(displayName, cat, exCode, orderedPlans, options.activePlanId);
      const finalName = matched ? matched.name : displayName;
      const groupKey = s.wktStepIndex !== null && s.wktStepIndex !== undefined
        ? `step:${s.wktStepIndex}:${finalName}`
        : `ex:${cat || ''}:${exCode || ''}:${finalName}`;

      let ex = groupMap.get(groupKey);
      if (!ex) {
        ex = { id: matched ? matched.id : null, name: finalName, sets: [] };
        groupMap.set(groupKey, ex);
        exercises.push(ex);
      }

      const setObj = {};
      const weightKg = toPositiveNumber(s.weightKg);
      if (weightKg !== null) {
        setObj.w = Math.round(weightKg * 100) / 100;
      }
      const reps = toPositiveInt(s.reps);
      const dur = toPositiveInt(s.durationSec);
      if (reps !== null) {
        setObj.r = reps;
      } else if (dur !== null) {
        setObj.time_s = dur;
      }
      if (s.startTime) setObj.startTime = s.startTime;
      if (setObj.w != null || setObj.r != null || setObj.time_s != null) {
        ex.sets.push(setObj);
      }
    }

    const nonEmpty = exercises.filter(ex => ex.sets.length > 0);
    if (!nonEmpty.length) {
      const durationSec = toPositiveInt(act?.durationSec);
      const distanceMeters = toPositiveNumber(act?.distanceMeters);
      if (!act?.isCardio || (!durationSec && !distanceMeters)) return null;
      const cardioSet = {};
      if (durationSec) cardioSet.time = Math.round((durationSec / 60) * 10) / 10;
      if (distanceMeters) cardioSet.dist_km = Math.round((distanceMeters / 1000) * 100) / 100;
      const avgHR = toPositiveInt(act?.avgHR);
      if (avgHR) cardioSet.hr = avgHR;
      const actName = String(act.activityName || 'Garmin Cardio').trim();
      const allDays = orderedPlans.flatMap(p => (p.days || []).map(d => ({ plan: p, day: d })));
      const inferred = allDays.find(x => x.day.name === actName || x.day.code === actName);
      const date = extractDateString(act);
      const parsedTs = act.startTimeGMT
        ? parseTimestampMs(act.startTimeGMT, true)
        : parseTimestampMs(act.startTimeLocal, false);
      return {
        date,
        timestamp: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
        dayCode: inferred?.day.code || '',
        dayName: actName || inferred?.day.name || 'Garmin Cardio',
        format: inferred?.day.format || 'standard',
        exercises: [{
          id: null,
          name: actName,
          type: 'cardio',
          sets: [cardioSet]
        }],
        garmin: {
          source: 'Garmin Connect Sync',
          activityId: act.activityId != null ? String(act.activityId) : null,
          workoutName: actName || null,
          activityType: act.activityType || 'cardio_training',
          durationSec,
          distanceMeters: distanceMeters ? Math.round(distanceMeters) : null,
          calories: toPositiveInt(act.calories),
          avgHR,
          maxHR: toPositiveInt(act.maxHR),
          totalSets: 1
        }
      };
    }

    const allDays = orderedPlans.flatMap(p => (p.days || []).map(d => ({ plan: p, day: d })));
    const actName = String(act.activityName || '').trim();
    let inferred = allDays.find(x => x.day.name === actName || x.day.code === actName);
    if (!inferred) {
      const names = new Set(nonEmpty.map(e => e.name.trim().toLocaleLowerCase('de')));
      const scored = allDays
        .map(x => ({
          ...x,
          score: (x.day.exercises || []).filter(e => names.has(String(e.name || '').trim().toLocaleLowerCase('de'))).length
        }))
        .sort((a, b) => b.score - a.score);
      if (scored[0]?.score >= 2) inferred = scored[0];
    }

    const date = extractDateString(act);
    const totalSets = nonEmpty.reduce((sum, ex) => sum + ex.sets.length, 0);
    const parsedTs = act.startTimeGMT
      ? parseTimestampMs(act.startTimeGMT, true)
      : parseTimestampMs(act.startTimeLocal, false);

    return {
      date,
      timestamp: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
      dayCode: inferred?.day.code || '',
      dayName: actName || inferred?.day.name || 'Garmin Krafttraining',
      format: 'standard',
      exercises: nonEmpty,
      garmin: {
        source: 'Garmin Connect Sync',
        activityId: act.activityId != null ? String(act.activityId) : null,
        workoutName: actName || null,
        durationSec: toPositiveInt(act.durationSec),
        calories: toPositiveInt(act.calories),
        avgHR: toPositiveInt(act.avgHR),
        maxHR: toPositiveInt(act.maxHR),
        totalSets
      }
    };
  }

  function isDuplicateActivity(entry, history) {
    const id = entry?.garmin?.activityId;
    const entryTs = parseTimestampMs(entry?.timestamp, true);
    return (history || []).some(w => {
      if (id && w.garmin?.activityId && String(w.garmin.activityId) === String(id)) return true;
      // Also avoid double-import if the same session was already imported manually via .FIT
      if (w.garmin && w.garmin.totalSets === entry.garmin.totalSets &&
          w.garmin.durationSec != null && entry.garmin.durationSec != null &&
          Math.abs(w.garmin.durationSec - entry.garmin.durationSec) <= 5) {
        if (w.date === entry.date) return true;
        const wTs = parseTimestampMs(w.timestamp, true);
        if (Number.isFinite(entryTs) && Number.isFinite(wTs) && Math.abs(wTs - entryTs) <= 120_000) {
          return true;
        }
      }
      return false;
    });
  }

  function localDateFromMs(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function reconcileWithActiveWorkout(entry, activeWorkout) {
    if (!entry || !activeWorkout) return { matched: false, entry };
    const norm = s => String(s || '').trim().toLocaleLowerCase('de');

    // Recency guard: only reconcile if started on same local date or within 24h
    const startedMs = Number(activeWorkout.started);
    const entryMs = parseTimestampMs(entry.timestamp, true);
    const sameDate = Number.isFinite(startedMs) && entry.date && localDateFromMs(startedMs) === entry.date;
    const within24h = Number.isFinite(startedMs) && Number.isFinite(entryMs) && Math.abs(entryMs - startedMs) <= 86_400_000;
    if (Number.isFinite(startedMs) && !sameDate && !within24h) {
      return { matched: false, entry };
    }

    const activeExs = Array.isArray(activeWorkout.exercises) ? activeWorkout.exercises : [];
    const entryExs = Array.isArray(entry.exercises) ? entry.exercises : [];

    const sameDayCode = Boolean(activeWorkout.dayCode && entry.dayCode && norm(activeWorkout.dayCode) === norm(entry.dayCode));
    const sameDayName = Boolean(activeWorkout.dayName && (
      norm(activeWorkout.dayName) === norm(entry.dayName) ||
      norm(activeWorkout.dayName) === norm(entry.garmin?.workoutName)
    ));
    const activeNames = new Set(activeExs.map(e => norm(e.name)).filter(Boolean));
    const overlap = entryExs.filter(e => activeNames.has(norm(e.name))).length;
    const minOverlap = activeExs.length <= 1 ? 1 : 2;

    if (!sameDayCode && !sameDayName && overlap < minOverlap) {
      return { matched: false, entry };
    }

    if (!entry.dayCode && activeWorkout.dayCode) entry.dayCode = activeWorkout.dayCode;
    if ((!entry.dayName || entry.dayName === 'Garmin Krafttraining') && activeWorkout.dayName) {
      entry.dayName = activeWorkout.dayName;
    }

    const usedActiveIdx = new Set();
    entryExs.forEach((ex, idx) => {
      let matchIdx = activeExs.findIndex((ae, ai) =>
        !usedActiveIdx.has(ai) && ((ex.id && ae.id === ex.id) || norm(ae.name) === norm(ex.name))
      );
      if (matchIdx < 0 && !ex.id && root.GarminCatalog) {
        const entryCat = root.GarminCatalog.findByName(ex.name);
        if (entryCat) {
          matchIdx = activeExs.findIndex((ae, ai) => {
            if (usedActiveIdx.has(ai)) return false;
            const activeCat = root.GarminCatalog.findByName(ae.name);
            return activeCat && activeCat.name === entryCat.name;
          });
        }
      }
      if (matchIdx < 0 && !ex.id && idx < activeExs.length && !usedActiveIdx.has(idx)) {
        matchIdx = idx;
      }
      if (matchIdx >= 0) {
        usedActiveIdx.add(matchIdx);
        const ae = activeExs[matchIdx];
        if (!ex.id && ae.name) {
          ex.id = ae.id || null;
          ex.name = ae.name;
        }
        if (ae.swappedFrom) ex.swappedFrom = ae.swappedFrom;
        if (ae.addedInSession) ex.addedInSession = true;
        // Backfill weight only from sets explicitly checked off in the active phone session
        const activeSets = Array.isArray(ae.sets) ? ae.sets : [];
        (ex.sets || []).forEach((s, si) => {
          const as = activeSets[si];
          if ((s.w === undefined || s.w === null) && as && as.done && toPositiveNumber(as.w) !== null) {
            s.w = Math.round(toPositiveNumber(as.w) * 100) / 100;
          }
        });
      }
    });

    if (entry.garmin) entry.garmin.reconciledWithActive = true;
    return { matched: true, entry };
  }

  async function syncActivities(cfg, history, plans, options = {}, fetchFn) {
    const limit = Math.max(1, Math.min(20, Number(options.limit) || 10));
    const qs = new URLSearchParams({ limit: String(limit) });
    if (options.startDate) qs.set('startDate', options.startDate);
    if (options.includeCardio || cfg?.includeCardio) qs.set('includeCardio', '1');

    const data = await apiRequest(cfg, `/api/activities?${qs.toString()}`, { method: 'GET' }, fetchFn);
    const activities = Array.isArray(data?.activities) ? data.activities : [];

    const imported = [];
    let skipped = 0;
    let reconciledActive = false;
    const seen = [...(history || [])];

    for (const act of activities) {
      const entry = activityToHistoryEntry(act, plans, { activePlanId: options.activePlanId });
      if (!entry) continue;
      if (isDuplicateActivity(entry, seen)) {
        skipped++;
        continue;
      }
      if (options.activeWorkout && !reconciledActive) {
        const rec = reconcileWithActiveWorkout(entry, options.activeWorkout);
        if (rec.matched) reconciledActive = true;
      }
      imported.push(entry);
      seen.push(entry);
    }

    // Chronologisch aufsteigend (älteste zuerst), damit die jüngste Aktivität
    // am Ende der Historie steht (Progressions- & Gewichts-Vorbelegung).
    imported.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

    return { imported, skipped, reconciledActive, totalFetched: activities.length };
  }

  root.GarminSync = {
    normalizeWorkerUrl,
    checkHealth,
    loginGarmin,
    completeGarminMfa,
    logoutGarmin,
    pushWorkout,
    activityToHistoryEntry,
    reconcileWithActiveWorkout,
    syncActivities
  };
})(typeof window !== 'undefined' ? window : globalThis);
