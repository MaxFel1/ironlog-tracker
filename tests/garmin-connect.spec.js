const { test, expect } = require('@playwright/test');
const { openApp } = require('./helpers/app');

test('builds a Garmin Connect strength workout with sets, rest, reps, supersets, and saved weight', async ({page}) => {
  await openApp(page);
  const payload = await page.evaluate(() => GarminConnectAdapter.buildWorkout(getDay(0), [{ exercises: [{ id: 'ua1', sets: [{ w: 82.5 }] }] }]));

  expect(payload.sportType).toMatchObject({ sportTypeId: 5, sportTypeKey: 'strength_training' });
  expect(payload.workoutSegments).toHaveLength(1);
  const groups = payload.workoutSegments[0].workoutSteps;
  // 5 single exercises + 1 grouped superset (ua6a + ua6b) = 6 repeat groups
  expect(groups).toHaveLength(6);
  expect(groups[0]).toMatchObject({ type: 'RepeatGroupDTO', numberOfIterations: 4 });
  expect(groups[0].skipLastRestStep).toBeUndefined();
  expect(groups[0].workoutSteps[0]).toMatchObject({
    type: 'ExecutableStepDTO', category: 'BENCH_PRESS', exerciseName: 'BARBELL_BENCH_PRESS',
    endCondition: { conditionTypeId: 10, conditionTypeKey: 'reps' }, endConditionValue: 6,
    weightValue: 82.5, weightUnit: { unitKey: 'kilogram' }
  });
  expect(groups[0].workoutSteps[1]).toMatchObject({ stepType: { stepTypeKey: 'rest' }, endConditionValue: 180 });
  // Superset group contains both exercises + rest in a single repeat block
  const superset = groups[5];
  expect(superset.numberOfIterations).toBe(3);
  expect(superset.workoutSteps.map(s => s.exerciseName || s.stepType.stepTypeKey)).toEqual([
    'BARBELL_BICEPS_CURL', 'TRICEPS_PRESSDOWN', 'rest'
  ]);
});

test('builds Connect JSON for every day of the default plan (UA, LA, UB, LB)', async ({page}) => {
  await openApp(page);
  const results = await page.evaluate(() => getPlanDays().map(day => {
    const payload = GarminConnectAdapter.buildWorkout(day, []);
    return { code: day.code, groups: payload.workoutSegments[0].workoutSteps.length };
  }));
  expect(results).toEqual([
    { code: 'UA', groups: 6 },
    { code: 'LA', groups: 6 },
    { code: 'UB', groups: 6 },
    { code: 'LB', groups: 6 }
  ]);
});

test('refuses to export an exercise without an explicit Garmin catalog mapping', async ({page}) => {
  await openApp(page);
  const result = await page.evaluate(() => {
    try {
      GarminConnectAdapter.buildWorkout({ name: 'Test', exercises: [{ name: 'Unbekannte Übung', sets: 3, reps: '8' }] }, []);
      return null;
    } catch (error) {
      return error.message;
    }
  });
  expect(result).toContain('Keine Garmin-Connect-Übung');
  expect(result).toContain('Unbekannte Übung');
});

test('builds Garmin Connect workouts for Cardio and WOD formats (ENG, EMOM, AMRAP, For Time, Rounds) without skipLastRestStep', async ({page}) => {
  await openApp(page);
  const res = await page.evaluate(() => {
    const days = HYROX_DEMO_PLAN.days.filter(d => d.code !== 'KR');
    return days.map(day => {
      const payload = GarminConnectAdapter.buildWorkout(day, [], { allowFallback: true });
      const rawJson = JSON.stringify(payload);
      return {
        code: day.code,
        sport: payload.sportType.sportTypeKey,
        steps: payload.workoutSegments[0].workoutSteps,
        hasSkipLastRest: rawJson.includes('skipLastRestStep')
      };
    });
  });

  const byCode = Object.fromEntries(res.map(r => [r.code, r]));
  for (const r of res) {
    expect(r.hasSkipLastRest).toBe(false);
    expect(r.steps.length).toBeGreaterThan(0);
  }
  // EMOM 12 with 3 exercises -> 4 rounds x 3 x 60s
  expect(byCode.EMOM.sport).toBe('cardio_training');
  expect(byCode.EMOM.steps[0]).toMatchObject({ type: 'RepeatGroupDTO', numberOfIterations: 4 });
  expect(byCode.EMOM.steps[0].workoutSteps[0]).toMatchObject({ endCondition: { conditionTypeKey: 'time' }, endConditionValue: 60 });
  // ENG (pure cardio): 40 min -> 2400s time, 2000 m -> 2000m distance
  expect(byCode.ENG.sport).toBe('cardio_training');
  expect(byCode.ENG.steps[0]).toMatchObject({ endCondition: { conditionTypeKey: 'time' }, endConditionValue: 2400 });
  expect(byCode.ENG.steps[1]).toMatchObject({ endCondition: { conditionTypeKey: 'distance' }, endConditionValue: 2000 });
  // AMRAP 16 -> single 960s step summarizing movements
  expect(byCode.AMRAP.steps[0]).toMatchObject({ endCondition: { conditionTypeKey: 'time' }, endConditionValue: 960 });
  expect(byCode.AMRAP.steps[0].description).toContain('AMRAP 16');
  // For Time -> 1000m distance + lap.button stations
  expect(byCode.FT.steps[0]).toMatchObject({ endCondition: { conditionTypeKey: 'distance' }, endConditionValue: 1000 });
  expect(byCode.FT.steps[1]).toMatchObject({ endCondition: { conditionTypeKey: 'lap.button' } });
  // Rounds -> 5 iterations
  expect(byCode.RND.steps[0]).toMatchObject({ type: 'RepeatGroupDTO', numberOfIterations: 5 });
});

test('maps gym machine names (Lat Machine, Total Abdominal Machine, fuzzy variants) to valid Garmin categories & names', async ({page}) => {
  await openApp(page);
  const mapped = await page.evaluate(() => {
    const day = {
      code: 'GYM',
      name: 'Gym Machines',
      exercises: [
        { name: 'Lat Machine', sets: 3, reps: '10', rest: 90 },
        { name: 'Latziehen', sets: 3, reps: '10', rest: 90 },
        { name: 'Total Abdominal Machine', sets: 3, reps: '15', rest: 60 },
        { name: 'Technogym Low Row (Sitz 4)', sets: 3, reps: '10', rest: 90 },
        { name: 'Chest Press Maschine', sets: 3, reps: '10', rest: 90 }
      ]
    };
    const payload = GarminConnectAdapter.buildWorkout(day, [], { allowFallback: true });
    return payload.workoutSegments[0].workoutSteps.map(g => ({
      category: g.workoutSteps[0].category,
      exerciseName: g.workoutSteps[0].exerciseName,
      description: g.workoutSteps[0].description
    }));
  });

  expect(mapped).toEqual([
    expect.objectContaining({ category: 'PULL_UP', exerciseName: 'WIDE_GRIP_LAT_PULLDOWN' }),
    expect.objectContaining({ category: 'PULL_UP', exerciseName: 'WIDE_GRIP_LAT_PULLDOWN' }),
    expect.objectContaining({ category: 'CRUNCH', exerciseName: 'CABLE_CRUNCH' }),
    expect.objectContaining({ category: 'ROW', exerciseName: 'SEATED_CABLE_ROW' }),
    expect.objectContaining({ category: 'BENCH_PRESS', exerciseName: 'SMITH_MACHINE_BENCH_PRESS' })
  ]);
});
