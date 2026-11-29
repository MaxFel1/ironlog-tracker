const { test, expect } = require('@playwright/test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { expectToast, importFit, readHistory } = require('./helpers/app');
const { strengthActivity } = require('./helpers/fit');

async function loadWorkerModule() {
  const modPath = path.resolve(__dirname, '../worker/src/index.js');
  return import(pathToFileURL(modPath).href);
}

test('Cloudflare Worker enforces auth, CORS, OAuth1->OAuth2 exchange, workout push+schedule, and activity sync', async () => {
  const { handleRequest } = await loadWorkerModule();
  const env = {
    IRONLOG_SYNC_TOKEN: 'super-secret-token-123',
    GARMIN_OAUTH1_TOKEN: 'oauth1-tok',
    GARMIN_OAUTH1_SECRET: 'oauth1-sec',
    GARMIN_CONSUMER_KEY: 'ckey',
    GARMIN_CONSUMER_SECRET: 'csec',
    GARMIN_DOMAIN: 'garmin.com',
    ALLOWED_ORIGINS: 'https://jo3rg.github.io'
  };

  // 1. CORS preflight
  const preflight = await handleRequest(new Request('https://worker.example/api/health', {
    method: 'OPTIONS',
    headers: { Origin: 'https://jo3rg.github.io' }
  }), env);
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('https://jo3rg.github.io');

  // 2. Unauthorized rejected
  const unauth = await handleRequest(new Request('https://worker.example/api/health', {
    headers: { Authorization: 'Bearer wrong-token' }
  }), env);
  expect(unauth.status).toBe(401);

  // 3. Health OK
  const health = await handleRequest(new Request('https://worker.example/api/health', {
    headers: { Authorization: 'Bearer super-secret-token-123' }
  }), env);
  expect(health.status).toBe(200);
  expect(await health.json()).toMatchObject({ ok: true, garminConfigured: true });

  // 4. Push workout + schedule via OAuth1 exchange
  const calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    if (String(url).includes('/oauth-service/oauth/exchange/user/2.0')) {
      expect(init.headers.Authorization).toMatch(/^OAuth /);
      expect(init.headers.Authorization).toContain('oauth_signature_method="HMAC-SHA1"');
      return new Response(JSON.stringify({ access_token: 'bearer-xyz', expires_in: 3600 }), { status: 200 });
    }
    if (String(url).endsWith('/workout-service/workout')) {
      expect(init.headers.Authorization).toBe('Bearer bearer-xyz');
      const sent = JSON.parse(init.body);
      expect(sent.workoutSegments[0].workoutSteps[0]?.skipLastRestStep).toBeUndefined();
      return new Response(JSON.stringify({ workoutId: 987654, workoutName: 'Upper A' }), { status: 200 });
    }
    if (String(url).endsWith('/workout-service/schedule/987654')) {
      expect(JSON.parse(init.body)).toEqual({ date: '2026-11-29' });
      return new Response(JSON.stringify({ workoutScheduleId: 112233 }), { status: 200 });
    }
    if (String(url).includes('/activitylist-service/activities/search/activities')) {
      return new Response(JSON.stringify([{
        activityId: 555001,
        activityName: 'Upper A — Push-Fokus',
        activityType: { typeKey: 'strength_training' },
        startTimeLocal: '2026-11-29 18:10:00',
        startTimeGMT: '2026-11-29 17:10:00',
        duration: 2700,
        calories: 315,
        averageHR: 136,
        maxHR: 168
      }]), { status: 200 });
    }
    if (String(url).includes('/activity-service/activity/555001/exerciseSets')) {
      return new Response(JSON.stringify({
        exerciseSets: [
          { setType: 'ACTIVE', repetitionCount: 8, weight: 82500, duration: 32, wktStepIndex: 0, exercises: [{ category: 'BENCH_PRESS', name: 'BARBELL_BENCH_PRESS' }] },
          { setType: 'REST', duration: 180 },
          { setType: 'ACTIVE', repetitionCount: 7, weight: 85000, duration: 30, wktStepIndex: 0, exercises: [{ category: 'BENCH_PRESS', name: 'BARBELL_BENCH_PRESS' }] }
        ]
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const pushResp = await handleRequest(new Request('https://worker.example/api/workouts/push', {
    method: 'POST',
    headers: { Authorization: 'Bearer super-secret-token-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workout: { workoutName: 'Upper A', workoutSegments: [{ segmentOrder: 1, workoutSteps: [{ type: 'RepeatGroupDTO', skipLastRestStep: true, workoutSteps: [] }] }] },
      scheduleDate: '2026-11-29'
    })
  }), env, null, mockFetch);
  expect(pushResp.status).toBe(200);
  expect(await pushResp.json()).toMatchObject({ ok: true, workoutId: 987654, scheduled: true, scheduleDate: '2026-11-29' });

  // 5. Fetch recent strength activities (grams converted to kg, REST sets filtered)
  const actResp = await handleRequest(new Request('https://worker.example/api/activities?limit=5', {
    headers: { Authorization: 'Bearer super-secret-token-123' }
  }), env, null, mockFetch);
  expect(actResp.status).toBe(200);
  const actData = await actResp.json();
  expect(actData.activities).toHaveLength(1);
  expect(actData.activities[0].exerciseSets).toHaveLength(2);
  expect(actData.activities[0].exerciseSets[0]).toMatchObject({ reps: 8, weightKg: 82.5, category: 'BENCH_PRESS', exerciseName: 'BARBELL_BENCH_PRESS' });
});

test('App E2E: configures Cloudflare Worker, pushes swapped live workout, syncs back & shows telemetry', async ({page}) => {
  await page.addInitScript(() => localStorage.clear());

  const pushedBodies = [];
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type'
  };
  await page.route('https://sync.example.workers.dev/**', async (route) => {
    const req = route.request();
    const url = req.url();
    if (req.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: cors });
    }
    expect(req.headers()['authorization']).toBe('Bearer my-sync-token');

    if (url.endsWith('/api/health')) {
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true, garminConfigured: true, domain: 'garmin.com' })
      });
    }
    if (url.endsWith('/api/workouts/push')) {
      pushedBodies.push(JSON.parse(req.postData()));
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true, workoutId: 4242, workoutName: 'Upper A — Push-Fokus', scheduled: true, scheduleDate: '2026-11-29' })
      });
    }
    if (url.includes('/api/activities')) {
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ok: true,
          activities: [{
            activityId: 99001,
            activityName: 'Upper A — Push-Fokus',
            startTimeLocal: '2026-11-29 18:00:00',
            startTimeGMT: '2026-11-29 17:00:00',
            durationSec: 2700,
            calories: 320,
            avgHR: 141,
            maxHR: 171,
            exerciseSets: [
              { category: 'BENCH_PRESS', exerciseName: 'INCLINE_BARBELL_BENCH_PRESS', reps: 8, weightKg: 70, durationSec: 30, wktStepIndex: 0 },
              { category: 'BENCH_PRESS', exerciseName: 'INCLINE_BARBELL_BENCH_PRESS', reps: 8, weightKg: 72.5, durationSec: 32, wktStepIndex: 0 },
              { category: 'TRICEPS_EXTENSION', exerciseName: 'BODY_WEIGHT_DIP', reps: 12, weightKg: null, durationSec: 25, wktStepIndex: 1 }
            ]
          }]
        })
      });
    }
    return route.fulfill({ status: 404, headers: cors, body: '{}' });
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();

  // Configure Cloudflare Worker in Settings
  await page.locator('button[onclick="openSettings()"]').first().click();
  await expect(page.locator('#settingsModal.active')).toBeVisible();
  await page.locator('#setGarminWorkerUrl').fill('https://sync.example.workers.dev');
  await page.locator('#setGarminWorkerToken').fill('my-sync-token');
  await page.getByRole('button', { name: 'Verbindung testen' }).click();
  await expect(page.locator('#garminSettingsStatus')).toContainText('Verbunden');
  await page.locator('#settingsModal').getByRole('button', { name: 'Fertig' }).click();

  // Start workout, swap exercise 1 -> Schrägbankdrücken LH, and push to Garmin
  await page.getByRole('button', { name: /Training starten/ }).click();
  const firstCard = page.locator('#exerciseList .exercise').first();
  await firstCard.locator('.exercise-header').click();
  await firstCard.locator('.alt-chip').click();
  await page.locator('#exEditConfirmBtn').click();

  await page.locator('#trainingGarminPushBtn').click();
  await expect(page.locator('#toast')).toContainText('an Garmin Connect gesendet');
  expect(pushedBodies).toHaveLength(1);
  // First pushed exercise must be the swapped incline bench press, not flat bench!
  const firstStep = pushedBodies[0].workout.workoutSegments[0].workoutSteps[0].workoutSteps[0];
  expect(firstStep.exerciseName).toBe('INCLINE_BARBELL_BENCH_PRESS');
  expect(pushedBodies[0].scheduleDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  // Sync completed activity back from Garmin Connect
  await page.getByRole('button', { name: 'Heute' }).click();
  await page.locator('#todayGarminSyncBtn').click();
  await expect(page.locator('#toast')).toContainText('1 Garmin-Training(s) synchronisiert (3 Sätze)');

  // Second sync deduplicates
  await page.locator('#todayGarminSyncBtn').click();
  await expect(page.locator('#toast')).toContainText('Alles aktuell');

  const history = await readHistory(page);
  expect(history).toHaveLength(1);
  expect(history[0].garmin).toMatchObject({ activityId: '99001', avgHR: 141, maxHR: 171, calories: 320, totalSets: 3 });

  // Open Stats -> Calendar day detail and verify Garmin telemetry pill is displayed
  await page.getByRole('button', { name: 'Stats' }).click();
  await page.evaluate(() => openDayDetail('2026-11-29'));
  await expect(page.locator('#dayDetailModal.active')).toBeVisible();
  await expect(page.locator('#dayDetailBody .garmin-pill')).toContainText('Ø 141 bpm (Max 171)');
  await expect(page.locator('#dayDetailBody .garmin-pill')).toContainText('320 kcal');
});

test('Worker refreshes stale KV OAuth2 token on 401, blocks disallowed CORS origins, validates inputs, and preserves null metrics', async () => {
  const { handleRequest } = await loadWorkerModule();

  // In-memory mock KV namespace
  const kvStore = new Map([
    ['garmin_oauth2_token_v1', JSON.stringify({ access_token: 'stale-token', expires_at: Date.now() + 300_000 })]
  ]);
  const kv = {
    async get(key, opts) {
      const val = kvStore.get(key);
      if (val === undefined) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) { kvStore.set(key, val); },
    async delete(key) { kvStore.delete(key); }
  };

  const env = {
    IRONLOG_SYNC_TOKEN: 'sync-secret',
    GARMIN_OAUTH1_TOKEN: 'o1-tok',
    GARMIN_OAUTH1_SECRET: 'o1-sec',
    GARMIN_CONSUMER_KEY: 'ck',
    GARMIN_CONSUMER_SECRET: 'cs',
    GARMIN_DOMAIN: 'https://garmin.com/',
    ALLOWED_ORIGINS: 'https://jo3rg.github.io',
    TOKEN_CACHE: kv
  };

  // Disallowed origin gets no Access-Control-Allow-Origin
  const badCors = await handleRequest(new Request('https://worker.example/api/health', {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example' }
  }), env);
  expect(badCors.status).toBe(204);
  expect(badCors.headers.get('Access-Control-Allow-Origin')).toBeNull();

  // Invalid scheduleDate returns 400
  const badSched = await handleRequest(new Request('https://worker.example/api/workouts/push', {
    method: 'POST',
    headers: { Authorization: 'Bearer sync-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workout: { workoutName: 'UA', workoutSegments: [{ segmentOrder: 1, workoutSteps: [] }] },
      scheduleDate: '29.11.2026'
    })
  }), env);
  expect(badSched.status).toBe(400);

  // Missing Garmin secrets returns 503
  const noGarmin = await handleRequest(new Request('https://worker.example/api/activities', {
    headers: { Authorization: 'Bearer sync-secret' }
  }), { IRONLOG_SYNC_TOKEN: 'sync-secret' });
  expect(noGarmin.status).toBe(503);

  // Stale KV token -> 401 -> KV invalidated -> OAuth1 exchange -> retry succeeds + null metrics stay null
  let exchangeCount = 0;
  let listAttempts = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/oauth-service/oauth/exchange/user/2.0')) {
      exchangeCount++;
      return new Response(JSON.stringify({ access_token: 'fresh-token', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('/activitylist-service/activities/search/activities')) {
      listAttempts++;
      if (init.headers.Authorization === 'Bearer stale-token') {
        return new Response('Unauthorized', { status: 401 });
      }
      expect(init.headers.Authorization).toBe('Bearer fresh-token');
      return new Response(JSON.stringify([{
        activityId: 777001,
        activityName: 'Plank Session',
        activityType: { typeKey: 'strength_training' },
        startTimeLocal: '2026-11-29 19:00:00',
        startTimeGMT: '2026-11-29 18:00:00',
        duration: 600,
        calories: null,
        averageHR: null,
        maxHR: null
      }]), { status: 200 });
    }
    if (u.includes('/activity-service/activity/777001/exerciseSets')) {
      return new Response(JSON.stringify({
        exerciseSets: [
          { setType: 'ACTIVE', repetitionCount: null, weight: -1, duration: 60, wktStepIndex: 0, exercises: [{ category: 'PLANK', name: 'PLANK' }] }
        ]
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const resp = await handleRequest(new Request('https://worker.example/api/activities', {
    headers: { Authorization: 'Bearer sync-secret' }
  }), env, null, mockFetch);
  expect(resp.status).toBe(200);
  expect(exchangeCount).toBe(1);
  expect(listAttempts).toBe(2);
  const data = await resp.json();
  expect(data.activities).toHaveLength(1);
  expect(data.activities[0]).toMatchObject({
    calories: null,
    avgHR: null,
    maxHR: null
  });
  expect(data.activities[0].exerciseSets[0]).toMatchObject({
    reps: null,
    weightKg: null,
    durationSec: 60
  });
});

test('GarminSync merges interleaved superset sets, sorts history chronologically, parses UTC timestamps, pushes live weights, and redacts token on backup export', async ({page}) => {
  await page.addInitScript(() => localStorage.clear());

  const pushed = [];
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type'
  };
  await page.route('https://sync2.example.workers.dev/**', async (route) => {
    const req = route.request();
    const url = req.url();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.endsWith('/api/workouts/push')) {
      pushed.push(JSON.parse(req.postData()));
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ok: true,
          workoutId: 888,
          workoutName: 'Upper A — Push-Fokus',
          scheduled: false,
          scheduleDate: null,
          scheduleError: 'HTTP 500'
        })
      });
    }
    if (url.includes('/api/activities')) {
      // Garmin returns newest-first; also include interleaved superset sets!
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ok: true,
          activities: [
            {
              activityId: 2002,
              activityName: 'Upper A — Push-Fokus',
              startTimeLocal: '2026-11-29 18:00:00',
              startTimeGMT: '2026-11-29 17:00:00',
              durationSec: 2400,
              calories: 300,
              avgHR: 135,
              maxHR: 165,
              exerciseSets: [
                { category: 'CURL', exerciseName: 'BARBELL_BICEPS_CURL', reps: 10, weightKg: 35, durationSec: 25, wktStepIndex: 10 },
                { category: 'TRICEPS_EXTENSION', exerciseName: 'TRICEPS_PRESSDOWN', reps: 12, weightKg: 25, durationSec: 25, wktStepIndex: 11 },
                { category: 'CURL', exerciseName: 'BARBELL_BICEPS_CURL', reps: 10, weightKg: 35, durationSec: 26, wktStepIndex: 10 },
                { category: 'TRICEPS_EXTENSION', exerciseName: 'TRICEPS_PRESSDOWN', reps: 12, weightKg: 25, durationSec: 24, wktStepIndex: 11 }
              ]
            },
            {
              activityId: 2001,
              activityName: 'Upper A — Push-Fokus',
              startTimeLocal: '2026-11-26 18:00:00',
              startTimeGMT: '2026-11-26 17:00:00',
              durationSec: 2200,
              calories: 280,
              avgHR: 130,
              maxHR: 160,
              exerciseSets: [
                { category: 'BENCH_PRESS', exerciseName: 'BARBELL_BENCH_PRESS', reps: 8, weightKg: 80, durationSec: 30, wktStepIndex: 0 }
              ]
            }
          ]
        })
      });
    }
    return route.fulfill({ status: 404, headers: cors, body: '{}' });
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();

  await page.evaluate(() => {
    state.settings.garminSync = { workerUrl: 'https://sync2.example.workers.dev', token: 'secret-tok', autoScheduleToday: true, lastSync: null };
    saveState();
  });

  // Start workout, enter a live weight (92.5 kg) into set 1 of exercise 1, and push
  await page.getByRole('button', { name: /Training starten/ }).click();
  const firstCard = page.locator('#exerciseList .exercise').first();
  await firstCard.locator('.exercise-header').click();
  await firstCard.locator('.set-row').first().locator('input').nth(0).fill('92.5');
  await page.locator('#trainingGarminPushBtn').click();

  await expect(page.locator('#toast')).toContainText('Kalender-Planung fehlgeschlagen');
  expect(pushed).toHaveLength(1);
  expect(pushed[0].workout.workoutSegments[0].workoutSteps[0].workoutSteps[0].weightValue).toBe(92.5);

  // Sync multiple activities and verify chronological order, UTC timestamp, and superset merge
  await page.getByRole('button', { name: 'Heute' }).click();
  await page.locator('#todayGarminSyncBtn').click();
  await expect(page.locator('#toast')).toContainText('2 Garmin-Training(s) synchronisiert');

  const history = await readHistory(page);
  expect(history.map(h => h.date)).toEqual(['2026-11-26', '2026-11-29']);
  expect(history[1].timestamp).toBe(Date.parse('2026-11-29T17:00:00Z'));
  expect(history[1].exercises).toHaveLength(2);
  expect(history[1].exercises[0].sets).toHaveLength(2);
  expect(history[1].exercises[1].sets).toHaveLength(2);

  // Verify JSON backup redacts garminSync.token
  const fs = require('node:fs/promises');
  await page.getByRole('button', { name: 'Stats' }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Export \(JSON\)/ }).click()
  ]);
  const backup = JSON.parse(await fs.readFile(await download.path(), 'utf8'));
  expect(backup.settings.garminSync.workerUrl).toBe('https://sync2.example.workers.dev');
  expect(backup.settings.garminSync.token).toBe('');
});

test('Worker normalizes ALLOWED_ORIGINS trailing slash, validates startDate & payload size, supports GARMIN_MFA_TOKEN + isolate memory cache', async () => {
  const { handleRequest } = await loadWorkerModule();
  const env = {
    IRONLOG_SYNC_TOKEN: 'tok-mfa',
    GARMIN_OAUTH1_TOKEN: 'o1-mfa-unique',
    GARMIN_OAUTH1_SECRET: 'o1-mfa-sec',
    GARMIN_MFA_TOKEN: 'mfa-abc-123',
    GARMIN_CONSUMER_KEY: 'ck-mfa',
    GARMIN_CONSUMER_SECRET: 'cs-mfa',
    GARMIN_DOMAIN: 'garmin.com',
    ALLOWED_ORIGINS: 'https://jo3rg.github.io/'
  };

  // Trailing slash in ALLOWED_ORIGINS must still match Origin without slash
  const corsResp = await handleRequest(new Request('https://worker.example/api/health', {
    method: 'OPTIONS',
    headers: { Origin: 'https://jo3rg.github.io' }
  }), env);
  expect(corsResp.status).toBe(204);
  expect(corsResp.headers.get('Access-Control-Allow-Origin')).toBe('https://jo3rg.github.io');

  // Invalid startDate returns 400
  const badStart = await handleRequest(new Request('https://worker.example/api/activities?startDate=29.11.2026', {
    headers: { Authorization: 'Bearer tok-mfa' }
  }), env);
  expect(badStart.status).toBe(400);

  // Oversized body (>256 KB) returns 413
  const hugeBody = JSON.stringify({ workout: { workoutName: 'X', pad: 'A'.repeat(270_000), workoutSegments: [{}] } });
  const tooBig = await handleRequest(new Request('https://worker.example/api/workouts/push', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-mfa', 'Content-Type': 'application/json' },
    body: hugeBody
  }), env);
  expect(tooBig.status).toBe(413);

  // MFA token sent in form body & isolate memory caches OAuth2 token across calls without KV
  let exchangeCalls = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/oauth-service/oauth/exchange/user/2.0')) {
      exchangeCalls++;
      expect(init.body).toBe('mfa_token=mfa-abc-123');
      expect(init.headers.Authorization).toMatch(/^OAuth /);
      return new Response(JSON.stringify({ access_token: 'mfa-bearer-1', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('/activitylist-service/activities/search/activities')) {
      expect(init.headers.Authorization).toBe('Bearer mfa-bearer-1');
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const r1 = await handleRequest(new Request('https://worker.example/api/activities?startDate=2026-11-01', {
    headers: { Authorization: 'Bearer tok-mfa' }
  }), env, null, mockFetch);
  const r2 = await handleRequest(new Request('https://worker.example/api/activities?startDate=2026-11-01', {
    headers: { Authorization: 'Bearer tok-mfa' }
  }), env, null, mockFetch);
  expect(r1.status).toBe(200);
  expect(r2.status).toBe(200);
  expect(exchangeCalls).toBe(1);
});

test('GarminSync prioritizes activePlanId, resolves category-only FR245M sets, and cross-deduplicates FIT import after Cloud Sync', async ({page}) => {
  await page.addInitScript(() => localStorage.clear());
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();

  const res = await page.evaluate(() => {
    const customPlan = {
      id: 'custom-active',
      name: 'Mein Plan',
      days: [{
        code: 'P1',
        name: 'Push Custom',
        exercises: [
          { id: 'c_bench', name: 'Bankdrücken Langhantel', sets: 3, reps: '8', rest: 120 },
          { id: 'c_plank', name: 'Plank', type: 'bodyweight', metrics: ['time_s'], sets: 3, reps: '60s', rest: 60 }
        ]
      }]
    };
    const plans = [DEFAULT_PLAN, customPlan];
    const act = {
      activityId: 444555,
      activityName: 'Krafttraining',
      startTimeLocal: '2026-11-29 18:00:00',
      startTimeGMT: '2026-11-29 17:00:00',
      durationSec: 1800,
      calories: 250,
      avgHR: 130,
      maxHR: 160,
      exerciseSets: [
        // Category-only auto-detection from FR245M (exerciseName: null)
        { category: 'BENCH_PRESS', exerciseName: null, reps: 8, weightKg: 80, durationSec: 30, wktStepIndex: null },
        { category: 'PLANK', exerciseName: 'PLANK', reps: null, weightKg: null, durationSec: 60, wktStepIndex: null }
      ]
    };
    const entry = GarminSync.activityToHistoryEntry(act, plans, { activePlanId: 'custom-active' });
    state.workoutHistory.push(entry);
    saveState();
    return {
      ids: entry.exercises.map(e => e.id),
      names: entry.exercises.map(e => e.name),
      dayCode: entry.dayCode
    };
  });

  expect(res.ids).toEqual(['c_bench', 'c_plank']);
  expect(res.names).toEqual(['Bankdrücken Langhantel', 'Plank']);
  expect(res.dayCode).toBe('P1');

  // Now manually import a real .FIT file for the exact same session -> must be detected as duplicate!
  const dupFitBytes = strengthActivity({
    start: new Date('2026-11-29T17:00:00Z'),
    elapsedMs: 1_800_000,
    exercises: [
      { category: 0, code: 1, name: 'Bankdrücken Langhantel', sets: [{ reps: 8, weightKg: 80, durationMs: 30_000 }] },
      { category: 19, code: 43, name: 'Plank', sets: [{ durationMs: 60_000 }] }
    ]
  });
  await page.getByRole('button', { name: 'Stats' }).click();
  await importFit(page, dupFitBytes);
  await expectToast(page, 'bereits importiert');
  expect(await readHistory(page)).toHaveLength(1);

  // Importing an OLDER .FIT activity must keep workoutHistory sorted chronologically ascending
  const olderFitBytes = strengthActivity({
    start: new Date('2026-11-20T17:00:00Z'),
    elapsedMs: 1_500_000,
    exercises: [
      { category: 0, code: 1, name: 'Bankdrücken Langhantel', sets: [{ reps: 8, weightKg: 77.5, durationMs: 30_000 }] }
    ]
  });
  await importFit(page, olderFitBytes);
  await expectToast(page, 'Garmin-Training importiert: 1 Sätze.');
  const history = await readHistory(page);
  expect(history.map(h => h.date)).toEqual(['2026-11-20', '2026-11-29']);
});

test('Cloudflare Worker supports Garmin 2026 DI OAuth2 tokens and auto-refreshes via diauth on expired JWT / 401', async () => {
  const { handleRequest } = await loadWorkerModule();
  const makeJwt = (expSec, clientId = 'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2') => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const pay = Buffer.from(JSON.stringify({ exp: expSec, client_id: clientId })).toString('base64url');
    return `${hdr}.${pay}.sig`;
  };
  const expiredJwt = makeJwt(Math.floor(Date.now() / 1000) - 60);
  const freshJwt = makeJwt(Math.floor(Date.now() / 1000) + 3600);
  const env = {
    IRONLOG_SYNC_TOKEN: 'di-test-secret',
    GARMIN_DI_TOKEN: expiredJwt,
    GARMIN_DI_REFRESH_TOKEN: 'refresh-tok-1',
    GARMIN_DI_CLIENT_ID: 'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2',
    GARMIN_DOMAIN: 'garmin.com'
  };

  // Health reports configured with DI tokens
  const health = await handleRequest(new Request('https://worker.example/api/health', {
    headers: { Authorization: 'Bearer di-test-secret' }
  }), env);
  expect(health.status).toBe(200);
  expect(await health.json()).toMatchObject({ ok: true, garminConfigured: true });

  // Expired DI JWT triggers Basic-auth refresh to diauth.garmin.com, then calls connectapi with fresh token
  let refreshCalls = 0;
  let apiAuthSeen = null;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === 'https://diauth.garmin.com/di-oauth2-service/oauth/token') {
      refreshCalls++;
      expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2:').toString('base64')}`);
      expect(init.body).toContain('grant_type=refresh_token');
      expect(init.body).toContain('refresh_token=refresh-tok-1');
      return new Response(JSON.stringify({ access_token: freshJwt, refresh_token: 'refresh-tok-2', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('/activitylist-service/activities/search/activities')) {
      apiAuthSeen = init.headers.Authorization;
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const resp = await handleRequest(new Request('https://worker.example/api/activities?limit=3', {
    headers: { Authorization: 'Bearer di-test-secret' }
  }), env, null, mockFetch);
  expect(resp.status).toBe(200);
  expect(refreshCalls).toBe(1);
  expect(apiAuthSeen).toBe(`Bearer ${freshJwt}`);
});

test('App E2E: lets user fill missing weights on synced Garmin training (with "↓ alle") and feeds next workout export', async ({page}) => {
  await page.addInitScript(() => localStorage.clear());
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();

  // Seed a Garmin-synced strength training without weights (typical when FR245M Edit Weight was off)
  await page.evaluate(() => {
    state.workoutHistory.push({
      date: '2026-11-29',
      timestamp: Date.now(),
      dayCode: 'UA',
      dayName: 'Upper A — Push-Fokus',
      format: 'standard',
      exercises: [
        { id: 'ua1', name: 'Bankdrücken Langhantel', sets: [{ r: 8 }, { r: 8 }, { r: 7 }] }
      ],
      garmin: { source: 'Garmin Connect Sync', activityId: '777123', durationSec: 2400, calories: 260, avgHR: 132, maxHR: 161, totalSets: 3 }
    });
    saveState();
    navigateTo('progress');
    openDayDetail('2026-11-29');
  });

  await expect(page.locator('#dayDetailModal.active')).toBeVisible();
  await page.getByRole('button', { name: /Gewichte nachtragen/ }).click();
  await expect(page.locator('#editHistoryModal.active')).toBeVisible();

  // Enter 80 kg in set 1 and copy down to all sets with "↓ alle"
  const set1Weight = page.locator('#editHistBody .hist-edit-row[data-ei="0"][data-si="0"] input[data-hfield="w"]');
  await set1Weight.fill('80');
  await page.locator('#editHistBody').getByRole('button', { name: '↓ alle' }).click();

  // Verify set 2 and set 3 received 80
  await expect(page.locator('#editHistBody .hist-edit-row[data-ei="0"][data-si="1"] input[data-hfield="w"]')).toHaveValue('80');
  await expect(page.locator('#editHistBody .hist-edit-row[data-ei="0"][data-si="2"] input[data-hfield="w"]')).toHaveValue('80');

  await page.locator('#saveHistEditBtn').click();
  await expect(page.locator('#editHistoryModal')).not.toHaveClass(/active/);

  // History updated + Day Detail now shows total volume (80 * (8+8+7) = 1840 kg)
  const history = await readHistory(page);
  expect(history[0].exercises[0].sets).toEqual([{ w: 80, r: 8 }, { w: 80, r: 8 }, { w: 80, r: 7 }]);
  await expect(page.locator('#dayDetailBody')).toContainText('Volumen: 1840 kg');

  // Next Garmin Connect workout export now automatically includes weightValue: 80 kg!
  const nextWeight = await page.evaluate(() => {
    const payload = GarminConnectAdapter.buildWorkout(getDay(0), state.workoutHistory);
    return payload.workoutSegments[0].workoutSteps[0].workoutSteps[0].weightValue;
  });
  expect(nextWeight).toBe(80);

  // Deleting the session works cleanly
  page.once('dialog', d => d.accept());
  await page.locator('#dayDetailBody').getByRole('button', { name: 'Löschen' }).click();
  expect(await readHistory(page)).toHaveLength(0);
});

test('Worker updates existing Garmin workout in place (PUT with fallback to name lookup/POST) and supports includeCardio=1', async () => {
  const { handleRequest } = await loadWorkerModule();
  const env = {
    IRONLOG_SYNC_TOKEN: 'upd-secret',
    GARMIN_DI_TOKEN: `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`,
    GARMIN_DOMAIN: 'garmin.com'
  };

  const calls = [];
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    calls.push({ method, url: u });
    if (method === 'PUT' && u.endsWith('/workout-service/workout/11111')) {
      return new Response('', { status: 404 }); // stale stored ID -> should fall back to name lookup
    }
    if (method === 'GET' && u.includes('/workout-service/workouts?start=0&limit=50')) {
      return new Response(JSON.stringify([{ workoutId: 22222, workoutName: 'Upper A' }]), { status: 200 });
    }
    if (method === 'PUT' && u.endsWith('/workout-service/workout/22222')) {
      const sent = JSON.parse(init.body);
      expect(sent.workoutId).toBe(22222);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET' && u.includes('/activitylist-service/activities/search/activities')) {
      expect(u).not.toContain('activityType=fitness_equipment');
      return new Response(JSON.stringify([{
        activityId: 88001,
        activityName: 'Zone 2 Lauf',
        activityType: { typeKey: 'running' },
        startTimeLocal: '2026-11-29 08:00:00',
        startTimeGMT: '2026-11-29 07:00:00',
        duration: 2400,
        distance: 7500,
        calories: 480,
        averageHR: 138,
        maxHR: 152
      }]), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const pushResp = await handleRequest(new Request('https://worker.example/api/workouts/push', {
    method: 'POST',
    headers: { Authorization: 'Bearer upd-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workout: { workoutName: 'Upper A', workoutSegments: [{ segmentOrder: 1, workoutSteps: [] }] },
      updateExisting: true,
      existingWorkoutId: '11111'
    })
  }), env, null, mockFetch);
  expect(pushResp.status).toBe(200);
  expect(await pushResp.json()).toMatchObject({ ok: true, workoutId: 22222, updated: true });

  const cardioResp = await handleRequest(new Request('https://worker.example/api/activities?includeCardio=1&limit=5', {
    headers: { Authorization: 'Bearer upd-secret' }
  }), env, null, mockFetch);
  expect(cardioResp.status).toBe(200);
  const cardioData = await cardioResp.json();
  expect(cardioData.activities).toHaveLength(1);
  expect(cardioData.activities[0]).toMatchObject({
    activityId: 88001,
    isCardio: true,
    durationSec: 2400,
    distanceMeters: 7500
  });
});

test('App E2E: displays APP_VERSION, supports live reorder + superset grouping, and reconciles active session on Garmin Sync', async ({page}) => {
  await page.addInitScript(() => localStorage.clear());

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type'
  };
  const nowLocal = new Date();
  const pad = n => String(n).padStart(2, '0');
  const todayLocalStr = `${nowLocal.getFullYear()}-${pad(nowLocal.getMonth() + 1)}-${pad(nowLocal.getDate())}`;

  await page.route('https://rec.example.workers.dev/**', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (req.url().includes('/api/activities')) {
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ok: true,
          activities: [{
            activityId: 333001,
            activityName: 'Upper A — Push-Fokus',
            startTimeLocal: `${todayLocalStr} 12:00:00`,
            startTimeGMT: new Date().toISOString(),
            durationSec: 2500,
            calories: 310,
            avgHR: 138,
            maxHR: 166,
            exerciseSets: [
              // Unmapped generic set from watch -> should reconcile with active custom exercise name!
              { category: null, exerciseName: null, reps: 10, weightKg: null, durationSec: 30, wktStepIndex: 0 }
            ]
          }]
        })
      });
    }
    return route.fulfill({ status: 404, headers: cors, body: '{}' });
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();

  // 1. Visible version badge in Header, Today footer, and Settings modal + cleaned upstream defaults
  const appVer = await page.evaluate(() => window.APP_VERSION);
  expect(appVer).toMatch(/^v\d+$/);
  await expect(page.locator('#appVersionTag')).toHaveText(appVer);
  await expect(page.locator('#ownerLine')).toContainText(appVer);
  await page.locator('button[onclick="openSettings()"]').first().click();
  await expect(page.locator('#settingsVersion')).toHaveText(appVer);
  const cleanupCheck = await page.evaluate(() => ({
    accessKey: FEEDBACK_CONFIG.accessKey,
    profileName: state.profile.name
  }));
  expect(cleanupCheck.accessKey).toBe('');
  expect(cleanupCheck.profileName).toBe('');
  await page.locator('#settingsModal').getByRole('button', { name: 'Fertig' }).click();

  // 2. Start workout, reorder exercise 2 up to position 1, and group exercise 1 & 2 into Superset B
  await page.getByRole('button', { name: /Training starten/ }).click();
  const secondCard = page.locator('#exerciseList .exercise').nth(1);
  const secondName = await secondCard.locator('.exercise-name').textContent();
  await secondCard.locator('.exercise-header').click();
  await secondCard.locator('button[aria-label="Übung nach oben"]').click();
  await expect(page.locator('#exerciseList .exercise').first().locator('.exercise-name')).toContainText(secondName.trim());

  // Swap exercise 1 to custom name + set Superset B, and check off set 1 with 75 kg
  const firstCard = page.locator('#exerciseList .exercise').first();
  await firstCard.locator('button', { hasText: 'Tauschen' }).click();
  await page.locator('#exEditName').fill('Brustpresse Spezial');
  await page.locator('#exEditGroup').selectOption('B');
  await page.locator('#exEditConfirmBtn').click();

  await page.locator('#exerciseList .exercise').nth(1).locator('.exercise-header').click();
  await page.locator('#exerciseList .exercise').nth(1).locator('button', { hasText: 'Tauschen' }).click();
  await page.locator('#exEditGroup').selectOption('B');
  await page.locator('#exEditConfirmBtn').click();
  await expect(page.locator('#exerciseList .exercise.superset').first().locator('.exercise-name').first()).toContainText('Supersatz B');

  // Check off set 1 with 75 kg on the custom exercise so reconciliation backfills it
  const firstMove = page.locator('#exerciseList .exercise.superset').first().locator('.ss-move').first();
  await firstMove.locator('.set-row').first().locator('input').nth(0).fill('75');
  await firstMove.locator('.set-row').first().locator('.set-check').click();

  // 3. Configure worker & trigger Garmin Sync -> reconciles custom exercise name, backfills 75 kg, closes activeWorkout
  await page.evaluate(() => {
    state.settings.garminSync = { workerUrl: 'https://rec.example.workers.dev', token: 'rec-tok', scheduleMode: 'tomorrow', updateExisting: true, includeCardio: false, lastPushedWorkouts: {}, lastSync: null };
    saveState();
  });
  await page.getByRole('button', { name: 'Heute' }).click();
  await page.locator('#todayGarminSyncBtn').click();
  await expect(page.locator('#toast')).toContainText('Offene Session abgeschlossen');

  const afterSync = await page.evaluate(() => ({
    activeWorkout: state.activeWorkout,
    history: state.workoutHistory
  }));
  expect(afterSync.activeWorkout).toBeNull();
  expect(afterSync.history).toHaveLength(1);
  expect(afterSync.history[0].exercises[0].name).toBe('Brustpresse Spezial');
  expect(afterSync.history[0].exercises[0].sets[0]).toMatchObject({ w: 75, r: 10 });
  expect(afterSync.history[0].garmin.reconciledWithActive).toBe(true);
});

test('Worker Path 1 pure-JS Garmin SSO probe, 3-step login + cookie jar, MFA, and DI ticket exchange', async () => {
  const { handleRequest } = await loadWorkerModule();
  const env = {
    IRONLOG_SYNC_TOKEN: 'sso-probe-secret',
    GARMIN_DOMAIN: 'garmin.com'
  };

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://sso.garmin.com/mobile/sso/en_US/sign-in')) {
      const h = new Headers({ 'content-type': 'text/html' });
      h.append('set-cookie', 'SESSION=sess123; Path=/; HttpOnly');
      h.append('set-cookie', '__cf_bm=cf456; Path=/');
      return new Response('<html>sign-in</html>', { status: 200, headers: h });
    }
    if (u.startsWith('https://sso.garmin.com/mobile/api/login')) {
      expect(init.headers.Cookie).toContain('SESSION=sess123');
      expect(init.headers.Cookie).toContain('__cf_bm=cf456');
      expect(init.headers.Referer).toContain('/mobile/sso/en_US/sign-in');
      const body = JSON.parse(init.body);
      if (body.username === 'mfa@example.com') {
        return new Response(JSON.stringify({
          responseStatus: { type: 'MFA_REQUIRED' },
          customerMfaInfo: { mfaLastMethodUsed: 'email' }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        responseStatus: { type: 'SUCCESSFUL' },
        serviceTicketId: 'ST-999-test'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://sso.garmin.com/mobile/api/mfa/verifyCode')) {
      expect(init.headers.Cookie).toContain('SESSION=sess123');
      return new Response(JSON.stringify({
        responseStatus: { type: 'SUCCESSFUL' },
        serviceTicketId: 'ST-mfa-777'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://diauth.garmin.com/di-oauth2-service/oauth/token') {
      expect(init.body).toContain('grant_type=https%3A%2F%2Fconnectapi.garmin.com%2Fdi-oauth2-service%2Foauth%2Fgrant%2Fservice_ticket');
      return new Response(JSON.stringify({
        access_token: 'di-jwt-live',
        refresh_token: 'di-refresh-live',
        expires_in: 3600
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  };

  // 1. Probe (no credentials)
  const probeResp = await handleRequest(new Request('https://worker.example/api/auth/probe', {
    headers: { Authorization: 'Bearer sso-probe-secret' }
  }), env, null, mockFetch);
  expect(probeResp.status).toBe(200);
  expect(await probeResp.json()).toMatchObject({ ok: true, status: 200, blocked: false, hasSessionCookie: true, hasCfBm: true });

  // 2. Direct login (3 steps)
  const loginResp = await handleRequest(new Request('https://worker.example/api/auth/test-login', {
    method: 'POST',
    headers: { Authorization: 'Bearer sso-probe-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'user@example.com', password: 'pw', delayMs: 0 })
  }), env, null, mockFetch);
  expect(loginResp.status).toBe(200);
  const loginJson = await loginResp.json();
  expect(loginJson).toMatchObject({ ok: true, status: 'authenticated', hasDiToken: true, hasRefreshToken: true });
  expect(loginJson.diToken).toBeUndefined(); // raw tokens never leaked in test response

  // 3. MFA flow
  const mfaStep1 = await handleRequest(new Request('https://worker.example/api/auth/test-login', {
    method: 'POST',
    headers: { Authorization: 'Bearer sso-probe-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'mfa@example.com', password: 'pw', delayMs: 0 })
  }), env, null, mockFetch);
  expect(mfaStep1.status).toBe(200);
  const mfa1 = await mfaStep1.json();
  expect(mfa1).toMatchObject({ ok: true, status: 'mfa_required', mfaMethod: 'email' });

  const mfaStep2 = await handleRequest(new Request('https://worker.example/api/auth/test-login', {
    method: 'POST',
    headers: { Authorization: 'Bearer sso-probe-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ mfaCode: '123456', mfaMethod: mfa1.mfaMethod, cookies: mfa1.cookies })
  }), env, null, mockFetch);
  expect(mfaStep2.status).toBe(200);
  expect(await mfaStep2.json()).toMatchObject({ ok: true, status: 'authenticated', hasDiToken: true, hasRefreshToken: true });
});

test('Worker in-app Garmin login stores DI tokens in KV (with 2FA session), uses & refreshes them for push, and logs out', async () => {
  const { handleRequest } = await loadWorkerModule();
  const kvStore = new Map();
  const kv = {
    async get(key, opts) {
      const val = kvStore.get(key);
      if (val === undefined) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) { kvStore.set(key, val); },
    async delete(key) { kvStore.delete(key); }
  };
  const env = { IRONLOG_SYNC_TOKEN: 'app-login-secret', GARMIN_DOMAIN: 'garmin.com', TOKEN_CACHE: kv };
  const auth = { Authorization: 'Bearer app-login-secret', 'Content-Type': 'application/json' };

  let workoutPosts = 0;
  let refreshCalls = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://sso.garmin.com/mobile/sso/en_US/sign-in')) {
      const h = new Headers({ 'content-type': 'text/html' });
      h.append('set-cookie', 'SESSION=sess-app; Path=/');
      return new Response('<html></html>', { status: 200, headers: h });
    }
    if (u.startsWith('https://sso.garmin.com/mobile/api/login')) {
      return new Response(JSON.stringify({ responseStatus: { type: 'MFA_REQUIRED' }, customerMfaInfo: { mfaLastMethodUsed: 'email' } }), { status: 200 });
    }
    if (u.startsWith('https://sso.garmin.com/mobile/api/mfa/verifyCode')) {
      expect(init.headers.Cookie).toContain('SESSION=sess-app'); // cookies came from KV, not the client
      expect(JSON.parse(init.body).mfaVerificationCode).toBe('654321');
      return new Response(JSON.stringify({ responseStatus: { type: 'SUCCESSFUL' }, serviceTicketId: 'ST-app-1' }), { status: 200 });
    }
    if (u === 'https://diauth.garmin.com/di-oauth2-service/oauth/token') {
      if (String(init.body).includes('grant_type=refresh_token')) {
        refreshCalls++;
        expect(init.body).toContain('refresh_token=di-refresh-app');
        return new Response(JSON.stringify({ access_token: 'di-access-fresh', refresh_token: 'di-refresh-rotated', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ access_token: 'di-access-app', refresh_token: 'di-refresh-app', expires_in: 3600 }), { status: 200 });
    }
    if (u.endsWith('/workout-service/workout')) {
      workoutPosts++;
      if (init.headers.Authorization === 'Bearer di-access-app') {
        return new Response('expired', { status: 401 });
      }
      expect(init.headers.Authorization).toBe('Bearer di-access-fresh');
      return new Response(JSON.stringify({ workoutId: 4242, workoutName: 'A' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  // Not connected yet
  let health = await (await handleRequest(new Request('https://w.example/api/health', { headers: auth }), env, null, mockFetch)).json();
  expect(health).toMatchObject({ garminConfigured: false, authSource: null, kvBound: true });

  // Login -> 2FA required: only an opaque session id goes back to the client
  const step1 = await (await handleRequest(new Request('https://w.example/api/auth/login', {
    method: 'POST', headers: auth, body: JSON.stringify({ email: 'u@example.com', password: 'pw', delayMs: 0 })
  }), env, null, mockFetch)).json();
  expect(step1).toMatchObject({ ok: true, status: 'mfa_required', mfaMethod: 'email' });
  expect(step1.cookies).toBeUndefined();
  expect(step1.mfaSession).toMatch(/^[0-9a-f]{36}$/);

  const step2Resp = await handleRequest(new Request('https://w.example/api/auth/login', {
    method: 'POST', headers: auth, body: JSON.stringify({ mfaSession: step1.mfaSession, mfaCode: '654321' })
  }), env, null, mockFetch);
  expect(step2Resp.status).toBe(200);
  const step2 = await step2Resp.json();
  expect(step2).toMatchObject({ ok: true, status: 'connected' });
  expect(JSON.stringify(step2)).not.toContain('di-');
  expect(kvStore.has(`garmin_mfa_pending_v1:${step1.mfaSession}`)).toBe(false);

  // Reusing the consumed 2FA session fails cleanly
  const reuse = await handleRequest(new Request('https://w.example/api/auth/login', {
    method: 'POST', headers: auth, body: JSON.stringify({ mfaSession: step1.mfaSession, mfaCode: '654321' })
  }), env, null, mockFetch);
  expect(reuse.status).toBe(410);

  health = await (await handleRequest(new Request('https://w.example/api/health', { headers: auth }), env, null, mockFetch)).json();
  expect(health).toMatchObject({ garminConfigured: true, authSource: 'app-login' });

  // Push uses KV token, gets 401, refreshes via stored refresh token, retries
  const push = await handleRequest(new Request('https://w.example/api/workouts/push', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ workout: { workoutName: 'A', workoutSegments: [{ segmentOrder: 1, workoutSteps: [] }] } })
  }), env, null, mockFetch);
  expect(push.status).toBe(200);
  expect(refreshCalls).toBe(1);
  expect(workoutPosts).toBe(2);
  expect(JSON.parse(kvStore.get('garmin_di_token_v1')).refresh_token).toBe('di-refresh-rotated');

  // Logout clears tokens
  const out = await (await handleRequest(new Request('https://w.example/api/auth/logout', {
    method: 'POST', headers: auth, body: '{}'
  }), env, null, mockFetch)).json();
  expect(out).toMatchObject({ ok: true, status: 'disconnected', garminConfigured: false });
  expect(kvStore.has('garmin_di_token_v1')).toBe(false);
});

test('App E2E: connects Garmin account from settings (login + 2FA) without storing credentials, then disconnects', async ({page}) => {
  await page.addInitScript(() => localStorage.clear());
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type'
  };
  const loginBodies = [];
  await page.route('https://sync.example.workers.dev/**', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const json = (body) => route.fulfill({ status: 200, headers: { ...cors, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (req.url().endsWith('/api/auth/login')) {
      const body = JSON.parse(req.postData());
      loginBodies.push(body);
      if (body.email) return json({ ok: true, status: 'mfa_required', mfaMethod: 'email', mfaSession: 'a'.repeat(36) });
      return json({ ok: true, status: 'connected', connectedAt: Date.now() });
    }
    if (req.url().endsWith('/api/auth/logout')) return json({ ok: true, status: 'disconnected', garminConfigured: false });
    return route.fulfill({ status: 404, headers: cors, body: '{}' });
  });
  page.on('dialog', d => d.accept());

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();
  await page.locator('button[onclick="openSettings()"]').first().click();
  await page.fill('#setGarminWorkerUrl', 'https://sync.example.workers.dev');
  await page.fill('#setGarminWorkerToken', 'my-sync-token');
  await page.fill('#garminLoginEmail', 'me@example.com');
  await page.fill('#garminLoginPassword', 'hunter2');
  await page.click('#garminLoginBtn');

  await expect(page.locator('#garminMfaGroup')).toBeVisible();
  await expect(page.locator('#garminLoginPassword')).toHaveValue('');
  await page.fill('#garminMfaCode', '123456');
  await page.click('#garminLoginBtn');
  await expect(page.locator('#garminLoginState')).toContainText('Garmin-Konto verbunden');
  await expect(page.locator('#garminMfaGroup')).toBeHidden();

  expect(loginBodies[0]).toEqual({ email: 'me@example.com', password: 'hunter2' });
  expect(loginBodies[1]).toEqual({ mfaSession: 'a'.repeat(36), mfaCode: '123456' });
  const stored = await page.evaluate(() => Object.values(localStorage).join('\n'));
  expect(stored).not.toContain('hunter2');
  expect(stored).not.toContain('me@example.com');

  await page.getByRole('button', { name: 'Abmelden' }).click();
  await expect(page.locator('#garminLoginState')).toContainText('Nicht verbunden');
});
