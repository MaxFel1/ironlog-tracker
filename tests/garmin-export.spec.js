const { test, expect } = require('@playwright/test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Decoder, Stream } = require('@garmin/fitsdk');
const { buildWorkout, openApp, planDays } = require('./helpers/app');

test('exports every plan day as a valid Garmin workout', async ({page}) => {
  await openApp(page);
  const days = await planDays(page);
  expect(days.length).toBeGreaterThan(0);

  for (const day of days) {
    const workout = await buildWorkout(page, day.index);
    const decoder = new Decoder(Stream.fromByteArray(workout.bytes));
    expect(decoder.checkIntegrity(), `CRC von ${day.code}`).toBe(true);

    const {messages, errors} = decoder.read();
    expect(errors, `Decode-Fehler in ${day.code}`).toEqual([]);
    expect(messages.workoutMesgs).toHaveLength(1);
    expect(messages.workoutMesgs[0].wktName).toBe(day.name.slice(0, 32));
    expect(messages.workoutStepMesgs.length).toBeGreaterThan(0);
    expect(messages.exerciseTitleMesgs).toHaveLength(day.exercises.length);
    expect(messages.exerciseTitleMesgs.map(m => m.wktStepName)).toEqual(day.exercises.map(ex => ex.name));
  }
});

test('keeps unmapped exercises as custom titles inside the workout', async ({page}) => {
  await openApp(page);
  const bytes = await page.evaluate(() => {
    const customDay = {
      code: 'CX',
      name: 'Custom Test',
      exercises: [
        { id: 'c1', name: 'Bankdrücken Langhantel', sets: 3, reps: '8', rest: 90, cues: '' },
        { id: 'c2', name: 'Spezialmaschine Unbekannt XYZ', sets: 3, reps: '12', rest: 60, cues: '' }
      ]
    };
    const w = GarminAdapter.planToWorkout(customDay, []);
    return Array.from(GarminAdapter.workoutToFit(w));
  });
  const decoder = new Decoder(Stream.fromByteArray(bytes));
  expect(decoder.checkIntegrity()).toBe(true);
  const {messages, errors} = decoder.read();
  expect(errors).toEqual([]);
  const title = messages.exerciseTitleMesgs.find(m => m.wktStepName === 'Spezialmaschine Unbekannt XYZ');
  expect(title).toBeTruthy();
  expect(title.exerciseCategory).toBe('unknown');
});

test('exports large workouts with >16 FIT definitions without binary corruption', async ({page}) => {
  await openApp(page);
  const bytes = await page.evaluate(() => {
    const bigDay = {
      code: 'BIG',
      name: 'Large Workout',
      exercises: Array.from({length: 12}, (_, i) => ({
        id: 'e' + i,
        name: 'Übung ' + 'X'.repeat(i + 1),
        sets: 3,
        reps: '10',
        rest: 60,
        cues: 'Hinweis ' + 'Y'.repeat(i + 1)
      }))
    };
    return Array.from(GarminAdapter.workoutToFit(GarminAdapter.planToWorkout(bigDay, [])));
  });
  const decoder = new Decoder(Stream.fromByteArray(bytes));
  expect(decoder.checkIntegrity()).toBe(true);
  const {messages, errors} = decoder.read();
  expect(errors).toEqual([]);
  expect(messages.exerciseTitleMesgs).toHaveLength(12);
});

test('exports supersets as alternating repeat blocks', async ({page}) => {
  await openApp(page);
  const workout = await buildWorkout(page, 0); // UA has superset A: ua6a + ua6b
  const {messages, errors} = new Decoder(Stream.fromByteArray(workout.bytes)).read();
  expect(errors).toEqual([]);
  const supersetRepeat = messages.workoutStepMesgs.find(s => s.wktStepName === '3× Supersatz A');
  expect(supersetRepeat).toBeTruthy();
  expect(supersetRepeat.durationType).toBe('repeatUntilStepsCmplt');
});

test('the file for the watch matches the workout the app exports', async ({page}) => {
  await openApp(page);
  const workout = await buildWorkout(page, 0);

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ironlog-fit-'));
  execFileSync('node', ['tools/export-workout.mjs', '--day', 'UA', '--out', outDir], {cwd: path.resolve(__dirname, '..')});
  const cliBytes = fs.readFileSync(path.join(outDir, 'ironlog-ua.fit'));

  const fromApp = new Decoder(Stream.fromByteArray(workout.bytes)).read();
  const fromCli = new Decoder(Stream.fromByteArray(Array.from(cliBytes))).read();
  expect(fromCli.messages.workoutMesgs[0].wktName).toBe(fromApp.messages.workoutMesgs[0].wktName);
  expect(fromCli.messages.workoutStepMesgs).toEqual(fromApp.messages.workoutStepMesgs);
  expect(fromCli.messages.exerciseTitleMesgs).toEqual(fromApp.messages.exerciseTitleMesgs);
});

test('truncates overly long UTF-8 notes and names without corrupting FIT binary', async ({page}) => {
  await openApp(page);
  const bytes = await page.evaluate(() => {
    const longDay = {
      code: 'UTF',
      name: 'Übungstag mit sehr langem Namen — ÄÖÜß',
      exercises: [{
        id: 'u1',
        name: 'Bankdrücken Langhantel mit extra langem Hinweis für ÄÖÜß Testname 1234567890',
        sets: 3,
        reps: '8',
        rest: 90,
        cues: 'Schulterblätter zusammenziehen, Füße fest am Boden, kontrolliert absenken — '.repeat(6)
      }]
    };
    return Array.from(GarminAdapter.workoutToFit(GarminAdapter.planToWorkout(longDay, [])));
  });
  const decoder = new Decoder(Stream.fromByteArray(bytes));
  expect(decoder.checkIntegrity()).toBe(true);
  const {messages, errors} = decoder.read();
  expect(errors).toEqual([]);
  expect(messages.workoutStepMesgs.length).toBeGreaterThan(0);
  expect(Buffer.byteLength(messages.workoutStepMesgs[0].notes, 'utf8')).toBeLessThanOrEqual(200);
});

test('does not misclassify rep strings ending in "s" as timed exercises, clamps extreme weights, and flags >50-step FR245M limit', async ({page}) => {
  await openApp(page);
  const result = await page.evaluate(() => {
    const day = {
      code: 'EDGE',
      name: 'Edge Cases',
      exercises: [
        { id: 'e1', name: 'Bankdrücken Langhantel', sets: 3, reps: '10 reps', rest: 90, plannedWeight: 999 },
        { id: 'e2', name: 'Bulgarian Split Squat', sets: 3, reps: '10 links/rechts', rest: 90 },
        { id: 'e3', name: 'Plank', sets: 2, reps: '45 Sek', rest: 60 }
      ]
    };
    const fitWorkout = GarminAdapter.planToWorkout(day, []);
    const fitBytes = Array.from(GarminAdapter.workoutToFit(fitWorkout));
    const connectPayload = GarminConnectAdapter.buildWorkout(day, [], { allowFallback: true });

    const bigDay = {
      code: 'BIG50',
      name: 'Over 50 Steps',
      exercises: Array.from({ length: 18 }, (_, i) => ({
        id: 'b' + i, name: 'Bankdrücken Langhantel', sets: 3, reps: '8', rest: 60
      }))
    };
    const bigFit = GarminAdapter.planToWorkout(bigDay, []);
    return {
      fitTimed: fitWorkout.exercises.map(e => e.timed),
      fitBytes,
      connectEndConditions: connectPayload.workoutSegments[0].workoutSteps.map(g => g.workoutSteps[0].endCondition.conditionTypeKey),
      bigStepCount: GarminAdapter.countWorkoutSteps(bigFit)
    };
  });

  expect(result.fitTimed).toEqual([false, false, true]);
  expect(result.connectEndConditions).toEqual(['reps', 'reps', 'time']);
  expect(result.bigStepCount).toBeGreaterThan(50);

  const decoder = new Decoder(Stream.fromByteArray(result.fitBytes));
  expect(decoder.checkIntegrity()).toBe(true);
  const { messages, errors } = decoder.read();
  expect(errors).toEqual([]);
  // Weight clamped cleanly to 655.34 kg (uint16 max 65534) without overflow
  expect(messages.workoutStepMesgs[0].exerciseWeight).toBeCloseTo(655.34, 2);
});
