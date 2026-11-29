/* Garmin Connect's undocumented strength-workout JSON payload.
   Used both for direct Cloudflare Worker sync and optional JSON download. */
(function (root) {
  'use strict';

  const SPORT = { sportTypeId: 5, sportTypeKey: 'strength_training', displayOrder: 5 };
  const FALLBACK_CATALOG = {
    'bankdrücken langhantel': ['BENCH_PRESS', 'BARBELL_BENCH_PRESS'],
    'schrägbankdrücken langhantel': ['BENCH_PRESS', 'INCLINE_BARBELL_BENCH_PRESS'],
    'kurzhantel schrägbank': ['BENCH_PRESS', 'INCLINE_DUMBBELL_BENCH_PRESS'],
    'schulterdrücken kurzhantel': ['SHOULDER_PRESS', 'OVERHEAD_DUMBBELL_PRESS'],
    'bizeps curl lh': ['CURL', 'BARBELL_BICEPS_CURL'],
    'hammer curl': ['CURL', 'DUMBBELL_HAMMER_CURL'],
    'trizeps pushdown': ['TRICEPS_EXTENSION', 'TRICEPS_PRESSDOWN'],
    'french press': ['TRICEPS_EXTENSION', 'EZ_BAR_OVERHEAD_TRICEPS_EXTENSION'],
    'rudern t-bar oder lh': ['ROW', 'T_BAR_ROW'],
    'langhantelrudern (pendlay)': ['ROW', 'BARBELL_ROW'],
    'klimmzüge (oder latzug breit)': ['PULL_UP', 'WIDE_GRIP_PULL_UP'],
    'klimmzüge': ['PULL_UP', 'PULL_UP'],
    'lat-pulldown eng (v-griff)': ['PULL_UP', 'CLOSE_GRIP_LAT_PULLDOWN'],
    'face pulls': ['ROW', 'FACE_PULL'],
    'kniebeugen langhantel': ['SQUAT', 'BARBELL_BACK_SQUAT'],
    'back squat': ['SQUAT', 'BARBELL_BACK_SQUAT'],
    'beinpresse': ['SQUAT', 'LEG_PRESS'],
    'bulgarian split squat': ['LUNGE', 'DUMBBELL_BULGARIAN_SPLIT_SQUAT'],
    'kreuzheben konventionell': ['DEADLIFT', 'BARBELL_DEADLIFT'],
    'rumänisches kreuzheben': ['DEADLIFT', 'ROMANIAN_DEADLIFT'],
    'hip thrust langhantel': ['HIP_RAISE', 'BARBELL_HIP_THRUST_WITH_BENCH'],
    'beinbeuger liegend': ['LEG_CURL', 'LEG_CURL'],
    'beinstrecker': ['CRUNCH', 'LEG_EXTENSIONS'],
    'wadenheben stehend': ['CALF_RAISE', 'STANDING_CALF_RAISE'],
    'wadenheben sitzend': ['CALF_RAISE', 'SEATED_CALF_RAISE'],
    'hängendes beinheben': ['LEG_RAISE', 'HANGING_LEG_RAISE'],
    'plank': ['PLANK', 'PLANK'],
    'liegestütze': ['PUSH_UP', 'PUSH_UP'],
    'seitheben kurzhantel': ['LATERAL_RAISE', 'DUMBBELL_LATERAL_RAISE']
  };
  const STEP = { stepTypeId: 3, stepTypeKey: 'interval', displayOrder: 3 };
  const REST = { stepTypeId: 5, stepTypeKey: 'rest', displayOrder: 5 };
  const REPEAT = { stepTypeId: 6, stepTypeKey: 'repeat', displayOrder: 6 };
  const NO_TARGET = { workoutTargetTypeId: 1, workoutTargetTypeKey: 'no.target', displayOrder: 1 };
  const REPS = { conditionTypeId: 10, conditionTypeKey: 'reps', displayOrder: 10, displayable: true };
  const TIME = { conditionTypeId: 2, conditionTypeKey: 'time', displayOrder: 2, displayable: true };

  function normalizeName(name) {
    return String(name || '').trim().toLocaleLowerCase('de');
  }
  function number(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  function lookupConnectExercise(name) {
    if (root.GarminCatalog) {
      const hit = root.GarminCatalog.findByName(name);
      if (hit && hit.connect) return hit.connect;
    }
    return FALLBACK_CATALOG[normalizeName(name)] || null;
  }
  function groupUnits(exercises) {
    const units = [];
    for (const ex of exercises) {
      const last = units[units.length - 1];
      if (ex.group && last && last.group === ex.group) last.items.push(ex);
      else units.push({ group: ex.group || null, items: [ex] });
    }
    return units;
  }
  function buildWorkout(day, history, options = {}) {
    if (!day) throw new Error('Kein Trainingstag ausgewählt.');
    if (day.format && day.format !== 'standard') throw new Error('Connect-Export unterstützt nur Krafttrainingspläne.');
    if (!Array.isArray(day.exercises) || day.exercises.length === 0) throw new Error('Dieser Trainingstag enthält keine Übungen.');

    const allowFallback = !!options.allowFallback;
    const steps = [];
    let order = 0;
    const units = groupUnits(day.exercises);

    for (const unit of units) {
      const groupOrder = ++order;
      const children = [];
      let maxSets = 1;

      for (const ex of unit.items) {
        const name = String(ex.name || ex.id || '').trim();
        const mapped = lookupConnectExercise(name);
        if (!mapped && !allowFallback) {
          throw new Error(`Keine Garmin-Connect-Übung für „${name}“ hinterlegt. Diesen Tag bitte im Connect-Workout-Builder anlegen.`);
        }
        const rawSets = Array.isArray(ex.sets) ? ex.sets.length : number(ex.sets, 1);
        const sets = Math.max(1, Math.min(99, Math.floor(rawSets || 1)));
        if (sets > maxSets) maxSets = sets;

        const rawReps = String(ex.reps || '8');
        const metrics = Array.isArray(ex.metrics) ? ex.metrics : [];
        const hasTimeMetric = metrics.some(m => /^(?:time_s|time|duration)$/i.test(String(m)));
        const hasRepsMetric = metrics.some(m => /^reps$/i.test(String(m)));
        const timed = hasTimeMetric || (!hasRepsMetric && /\d\s*(?:s|sek\.?|sec\.?)\s*$/i.test(rawReps.trim()));
        const target = Number((rawReps.match(/\d+/) || [])[0]) || (timed ? 45 : 8);
        const exercise = {
          type: 'ExecutableStepDTO', stepOrder: ++order, stepType: STEP,
          endCondition: timed ? TIME : REPS, endConditionValue: target,
          targetType: NO_TARGET
        };
        if (mapped) {
          exercise.category = mapped[0];
          exercise.exerciseName = mapped[1];
        }
        exercise.description = [`IRON.LOG: ${name}`, String(ex.cues || '').trim()].filter(Boolean).join(' · ').slice(0, 200);
        const weight = resolveWeight(history, ex);
        if (weight > 0) {
          exercise.weightValue = Math.round(weight * 100) / 100;
          exercise.weightUnit = { unitId: 8, unitKey: 'kilogram', factor: 1000 };
        }
        children.push(exercise);
        const rest = Math.max(0, Math.floor(number(ex.rest, 0)));
        if (rest > 0) {
          children.push({
            type: 'ExecutableStepDTO', stepOrder: ++order, stepType: REST,
            endCondition: TIME, endConditionValue: rest, targetType: NO_TARGET
          });
        }
      }

      const repeatGroup = {
        type: 'RepeatGroupDTO', stepOrder: groupOrder, stepType: REPEAT,
        numberOfIterations: maxSets,
        endCondition: { conditionTypeId: 7, conditionTypeKey: 'iterations', displayOrder: 7, displayable: false },
        endConditionValue: maxSets, smartRepeat: false, workoutSteps: children
      };
      if (options.skipLastRestStep === true) repeatGroup.skipLastRestStep = true;
      steps.push(repeatGroup);
    }
    return {
      sportType: SPORT,
      workoutName: String(day.name || day.code || 'IRON.LOG').slice(0, 60),
      description: `IRON.LOG · Trainingstag ${day.code || ''}`.trim(),
      workoutSegments: [{ segmentOrder: 1, sportType: SPORT, workoutSteps: steps }]
    };
  }
  function resolveWeight(history, exercise) {
    const planned = Number(exercise && exercise.plannedWeight);
    if (Number.isFinite(planned) && planned > 0) return planned;
    if (Array.isArray(exercise && exercise.sets)) {
      for (let j = exercise.sets.length - 1; j >= 0; j--) {
        const value = Number(exercise.sets[j] && exercise.sets[j].w);
        if (Number.isFinite(value) && value > 0) return value;
      }
    }
    return latestWeight(history, exercise);
  }
  function latestWeight(history, exercise) {
    for (let i = (history || []).length - 1; i >= 0; i--) {
      const found = (history[i].exercises || []).find(item =>
        (exercise.id && item.id === exercise.id) || normalizeName(item.name) === normalizeName(exercise.name));
      if (found) for (let j = (found.sets || []).length - 1; j >= 0; j--) {
        const value = Number(found.sets[j].w);
        if (Number.isFinite(value) && value > 0) return value;
      }
    }
    return 0;
  }
  function countWorkoutSteps(payload) {
    let count = 0;
    const walk = (list) => {
      for (const s of list || []) {
        count++;
        if (Array.isArray(s.workoutSteps)) walk(s.workoutSteps);
      }
    };
    for (const seg of payload?.workoutSegments || []) walk(seg.workoutSteps);
    return count;
  }
  function downloadWorkout(day, history, options) {
    const payload = buildWorkout(day, history, options);
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ironlog-${String(day.code || 'workout').toLowerCase().replace(/[^a-z0-9_-]/g, '-')}-connect.json`;
    link.style.display = 'none';
    if (document.body) document.body.appendChild(link);
    link.click();
    if (link.parentNode) link.parentNode.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return { bytes: blob.size, stepCount: countWorkoutSteps(payload), payload };
  }

  root.GarminConnectAdapter = { buildWorkout, countWorkoutSteps, downloadWorkout, lookupConnectExercise };
})(typeof window !== 'undefined' ? window : globalThis);
