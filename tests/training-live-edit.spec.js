const { test, expect } = require('@playwright/test');
const { readHistory } = require('./helpers/app');

async function openTraining(page) {
  await page.addInitScript(() => localStorage.clear());
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();
  await page.getByRole('button', { name: /Training starten/ }).click();
  await expect(page.locator('#view-training.active')).toBeVisible();
}

test('swaps an exercise during training without altering the saved plan', async ({page}) => {
  await openTraining(page);

  // Open first exercise (Bankdrücken Langhantel)
  const firstCard = page.locator('#exerciseList .exercise').first();
  await firstCard.locator('.exercise-header').click();
  await expect(firstCard).toHaveClass(/open/);

  // Click 1-tap Alt chip ("Alt: Schrägbankdrücken LH")
  await firstCard.locator('.alt-chip').click();
  await expect(page.locator('#exerciseEditModal.active')).toBeVisible();
  await expect(page.locator('#exEditName')).toHaveValue('Schrägbankdrücken LH');
  await page.locator('#exEditConfirmBtn').click();

  await expect(page.locator('#exerciseEditModal')).not.toHaveClass(/active/);
  await expect(page.locator('#exerciseList .exercise').first().locator('.exercise-name')).toContainText('Schrägbankdrücken LH');
  await expect(page.locator('#exerciseList .exercise').first().locator('.ex-badge')).toHaveText('Getauscht');

  // Plan template must stay unchanged (session-only swap)
  const planFirstName = await page.evaluate(() => getDay(0).exercises[0].name);
  expect(planFirstName).toBe('Bankdrücken Langhantel');

  // Garmin export day must reflect the live swapped exercise
  const exportFirstName = await page.evaluate(() => getGarminExportDay().exercises[0].name);
  expect(exportFirstName).toBe('Schrägbankdrücken LH');
});

test('adds a new exercise, adjusts sets, logs and saves to workout history', async ({page}) => {
  await openTraining(page);

  await page.locator('#addExerciseBtn').click();
  await expect(page.locator('#exerciseEditModal.active')).toBeVisible();

  await page.locator('#exEditSearch').fill('Dips');
  await page.locator('#exPickList .ex-pick-item').first().click();
  await expect(page.locator('#exEditName')).toHaveValue('Dips');
  await page.locator('#exEditSets').fill('2');
  await page.locator('#exEditConfirmBtn').click();

  // Newly added exercise is at the bottom and auto-opened
  const addedCard = page.locator('#exerciseList .exercise').last();
  await expect(addedCard.locator('.exercise-name')).toContainText('Dips');
  await expect(addedCard.locator('.ex-badge')).toHaveText('Neu');
  await expect(addedCard.locator('.set-row')).toHaveCount(2);

  // Add a 3rd set dynamically
  await addedCard.getByRole('button', { name: '+ Satz' }).click();
  await expect(addedCard.locator('.set-row')).toHaveCount(3);

  // Fill and check first set
  const firstRow = addedCard.locator('.set-row').first();
  await firstRow.locator('input').nth(0).fill('15');
  await firstRow.locator('input').nth(1).fill('10');
  await firstRow.locator('.set-check').click();

  // Finish workout and verify history contains Dips
  await page.locator('#finishWorkoutBtn').click();
  const history = await readHistory(page);
  expect(history).toHaveLength(1);
  const dips = history[0].exercises.find(e => e.name === 'Dips');
  expect(dips).toBeTruthy();
  expect(dips.sets).toEqual([{ w: 15, r: 10 }]);
});

test('persists a swapped exercise to the plan when checkbox is checked', async ({page}) => {
  await openTraining(page);

  const firstCard = page.locator('#exerciseList .exercise').first();
  await firstCard.locator('.exercise-header').click();
  await firstCard.getByRole('button', { name: /Tauschen/ }).click();

  await page.locator('#exEditSearch').fill('Brust-Maschine');
  await page.locator('#exPickList .ex-pick-item').first().click();
  await page.locator('#exEditPersistPlan').check();
  await page.locator('#exEditConfirmBtn').click();

  const planFirstName = await page.evaluate(() => getDay(0).exercises[0].name);
  expect(planFirstName).toBe('Brust-Maschine');
});

test('removes exercises and sets, persists after double-swap, and prefills plate calc for swapped exercise', async ({page}) => {
  await openTraining(page);

  // Seed history for Brust-Maschine so plate calc can prefill after swap
  await page.evaluate(() => {
    state.workoutHistory.push({
      date: '2026-11-20',
      timestamp: Date.parse('2026-11-20T12:00:00Z'),
      dayCode: 'UA',
      dayName: 'Upper A — Push-Fokus',
      exercises: [{ id: 'hist1', name: 'Brust-Maschine', sets: [{ w: 75, r: 10 }] }]
    });
    saveState();
  });

  // First swap (session-only): Bankdrücken -> Schrägbankdrücken LH
  const firstCard = page.locator('#exerciseList .exercise').first();
  await firstCard.locator('.exercise-header').click();
  await firstCard.locator('.alt-chip').click();
  await page.locator('#exEditConfirmBtn').click();

  // Second swap (persist to plan): Schrägbankdrücken LH -> Brust-Maschine
  const swappedCard = page.locator('#exerciseList .exercise').first();
  await swappedCard.getByRole('button', { name: /Tauschen/ }).click();
  await page.locator('#exEditSearch').fill('Brust-Maschine');
  await page.locator('#exPickList .ex-pick-item').first().click();
  await page.locator('#exEditPersistPlan').check();
  await page.locator('#exEditConfirmBtn').click();

  // Original plan slot must be updated despite double-swap
  expect(await page.evaluate(() => getDay(0).exercises[0].name)).toBe('Brust-Maschine');

  // Plate calculator prefills 75 kg from history for swapped exercise
  const updatedCard = page.locator('#exerciseList .exercise').first();
  await updatedCard.getByRole('button', { name: /Scheiben/ }).click();
  await expect(page.locator('#plateTarget')).toHaveValue('75');
  await page.evaluate(() => closePlateCalc());

  // Remove a set (− Satz)
  const initialSets = await updatedCard.locator('.set-row').count();
  await updatedCard.getByRole('button', { name: '− Satz' }).click();
  await expect(updatedCard.locator('.set-row')).toHaveCount(initialSets - 1);

  // Remove an exercise during training
  const beforeCount = await page.locator('#exerciseList .exercise').count();
  await updatedCard.getByRole('button', { name: /Tauschen/ }).click();
  await page.locator('#exEditRemoveBtn').click();
  await expect(page.locator('#exerciseList .exercise')).toHaveCount(beforeCount - 1);
});

test('switches type/reps when swapping timed Plank to Hanging Leg Raise, searches aliases, preserves sets on in-place edit, and matches canonical history', async ({page}) => {
  await page.addInitScript(() => localStorage.clear());
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();

  // Seed history with canonical Garmin name "Schrägbankdrücken Langhantel"
  await page.evaluate(() => {
    state.workoutHistory.push({
      date: '2026-11-22',
      timestamp: Date.parse('2026-11-22T12:00:00Z'),
      dayCode: 'UB',
      dayName: 'Upper B — Pull-Fokus',
      exercises: [{ id: 'ub1', name: 'Schrägbankdrücken Langhantel', sets: [{ w: 72.5, r: 8 }] }]
    });
    saveState();
  });

  // Start UA, swap ex1 via 1-tap Alt ("Schrägbankdrücken LH") -> canonical history should prefill placeholder 72.5
  await page.getByRole('button', { name: /Training starten/ }).click();
  const uaFirst = page.locator('#exerciseList .exercise').first();
  await uaFirst.locator('.exercise-header').click();
  await uaFirst.locator('.alt-chip').click();
  await page.locator('#exEditConfirmBtn').click();

  const swapped = page.locator('#exerciseList .exercise').first();
  await expect(swapped.locator('.set-row').first().locator('input').nth(0)).toHaveAttribute('placeholder', '72.5');

  // Fill and check set 1, then open "Tauschen" and edit sets 4 -> 5 without retyping name -> checked set must stay preserved!
  await swapped.locator('.set-row').first().locator('input').nth(0).fill('75');
  await swapped.locator('.set-row').first().locator('input').nth(1).fill('8');
  await swapped.locator('.set-row').first().locator('.set-check').click();
  await expect(swapped.locator('.set-row').first().locator('.set-check')).toHaveClass(/checked/);

  await swapped.getByRole('button', { name: /Tauschen/ }).click();
  await expect(page.locator('#exEditName')).toHaveValue('Schrägbankdrücken LH');
  await page.locator('#exEditSets').fill('5');
  await page.locator('#exEditConfirmBtn').click();

  const edited = page.locator('#exerciseList .exercise').first();
  await expect(edited.locator('.set-row')).toHaveCount(5);
  await expect(edited.locator('.set-row').first().locator('.set-check')).toHaveClass(/checked/);
  await expect(edited.locator('.set-row').first().locator('input').nth(0)).toHaveValue('75');

  // Alias search in picker ("RDL" -> Rumänisches Kreuzheben, "Butterfly" -> Fliegende Kabelzug)
  await page.locator('#addExerciseBtn').click();
  await page.locator('#exEditSearch').fill('RDL');
  await expect(page.locator('#exPickList')).toContainText('Rumänisches Kreuzheben');
  await page.locator('#exEditSearch').fill('Butterfly');
  await expect(page.locator('#exPickList')).toContainText('Fliegende Kabelzug');
  await page.locator('#exerciseEditModal').getByRole('button', { name: 'Abbrechen' }).click();

  // Switch to LA (Lower A) which has Plank (timed, 45-60s) with Alt: Hanging Leg Raise
  page.once('dialog', d => d.accept());
  await page.locator('#trainingDayTabs .day-tab').nth(1).click();
  const plankCard = page.locator('#exerciseList .exercise').last();
  await expect(plankCard.locator('.exercise-name')).toContainText('Plank');
  await plankCard.locator('.exercise-header').click();
  await plankCard.locator('.alt-chip').click();

  // Modal must auto-switch away from timed/45-60s to strength/reps!
  await expect(page.locator('#exEditType')).toHaveValue('strength');
  await expect(page.locator('#exEditReps')).not.toHaveValue(/s$/i);
  await page.locator('#exEditConfirmBtn').click();

  // Exported Connect JSON for swapped Hanging Leg Raise must be REPS, not TIME
  const stepInfo = await page.evaluate(() => {
    const day = getGarminExportDay();
    const payload = GarminConnectAdapter.buildWorkout(day, [], { allowFallback: true });
    const lastGroup = payload.workoutSegments[0].workoutSteps.at(-1);
    return {
      endCondition: lastGroup.workoutSteps[0].endCondition.conditionTypeKey,
      exerciseName: lastGroup.workoutSteps[0].exerciseName
    };
  });
  expect(stepInfo).toEqual({ endCondition: 'reps', exerciseName: 'HANGING_LEG_RAISE' });
});

test('commits set inputs on tap without blur (Firefox Android regression) and supports keyboard/touch on .set-check', async ({page}) => {
  await openTraining(page);

  // Add a 2-set exercise so the 2nd set triggers toggleSet() -> renderTraining() collapse
  await page.locator('#addExerciseBtn').click();
  await page.locator('#exEditSearch').fill('Dips');
  await page.locator('#exPickList .ex-pick-item').first().click();
  await page.locator('#exEditSets').fill('2');
  await page.locator('#exEditConfirmBtn').click();

  const card = page.locator('#exerciseList .exercise').last();
  await expect(card).toHaveClass(/open/);
  await expect(card.locator('.set-row')).toHaveCount(2);

  // Set 1: verify semantic button, touch target size (>= 44x44), and keyboard Tab + Space toggle
  const row1 = card.locator('.set-row').nth(0);
  const check1 = row1.locator('.set-check');
  await expect(check1).toHaveJSProperty('tagName', 'BUTTON');
  await expect(check1).toHaveAttribute('type', 'button');
  await expect(check1).toHaveAttribute('aria-pressed', 'false');
  const box = await check1.boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  const touchAction = await check1.evaluate(el => getComputedStyle(el).touchAction);
  expect(touchAction).toBe('manipulation');

  await row1.locator('input').nth(0).click();
  await row1.locator('input').nth(0).pressSequentially('80');
  await row1.locator('input').nth(1).click();
  await row1.locator('input').nth(1).pressSequentially('10');
  await page.keyboard.press('Tab');
  await expect(check1).toBeFocused();
  await page.keyboard.press('Space');
  await expect(check1).toHaveClass(/checked/);
  await expect(check1).toHaveAttribute('aria-pressed', 'true');

  // Set 2 (last set): type without blurring, then tap .set-check while input is still focused
  // (reproduces Firefox Android where tapping .set-check does not fire blur/change first)
  const row2 = card.locator('.set-row').nth(1);
  const w2 = row2.locator('input').nth(0);
  const r2 = row2.locator('input').nth(1);
  await w2.click();
  await w2.pressSequentially('82.5');
  await r2.click();
  await r2.pressSequentially('9');
  await expect(r2).toBeFocused();

  // Synthetic click on .set-check without blurring r2 beforehand
  await row2.locator('.set-check').evaluate(el => el.click());

  // Exercise must collapse via renderTraining() AND keep the typed last-set values
  const collapsedCard = page.locator('#exerciseList .exercise').last();
  await expect(collapsedCard).toHaveClass(/done-collapsed/);
  await expect(collapsedCard.locator('.exercise-target')).toContainText('82.5');
  await expect(collapsedCard.locator('.exercise-target')).toContainText('9');
  const savedAfterTyping = await page.evaluate(() => {
    const ex = state.activeWorkout.exercises.at(-1);
    return ex.sets.map(({ w, r, done }) => ({ w, r, done }));
  });
  expect(savedAfterTyping).toEqual([
    { w: '80', r: '10', done: true },
    { w: '82.5', r: '9', done: true }
  ]);

  // Also verify commitSetInputs() fallback if DOM input values changed without input/change firing
  await collapsedCard.locator('.exercise-header').click();
  await collapsedCard.locator('.set-row').nth(1).locator('.set-check').click();
  await expect(collapsedCard).not.toHaveClass(/done-collapsed/);

  await collapsedCard.locator('.set-row').nth(1).evaluate(row => {
    const inputs = row.querySelectorAll('input');
    inputs[0].focus();
    inputs[0].value = '85';
    inputs[1].focus();
    inputs[1].value = '8';
    // Directly invoke click without firing input/change/blur
    row.querySelector('.set-check').click();
  });

  await expect(page.locator('#exerciseList .exercise').last()).toHaveClass(/done-collapsed/);

  // Finish workout and verify history preserves both sets accurately
  await page.locator('#finishWorkoutBtn').click();
  const history = await readHistory(page);
  expect(history).toHaveLength(1);
  const dips = history[0].exercises.find(e => e.name === 'Dips');
  expect(dips).toBeTruthy();
  expect(dips.sets).toEqual([
    { w: 80, r: 10 },
    { w: 85, r: 8 }
  ]);
});

test('protects set values from badInput wipes, commits uncommitted DOM inputs across edits/notes/export/supersets, and fits 3-metric rows at 320px', async ({page}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await openTraining(page);

  // 1. badInput guard: entering "82.5" then "e" (badInput=true, value="") must NOT wipe "82.5",
  // while explicitly clearing the input (badInput=false, value="") MUST clear it.
  const firstCard = page.locator('#exerciseList .exercise').first();
  await firstCard.locator('.exercise-header').click();
  const w1 = firstCard.locator('.set-row').first().locator('input').nth(0);
  await w1.click();
  await w1.pressSequentially('82.5');
  expect(await page.evaluate(() => state.activeWorkout.exercises[0].sets[0].w)).toBe('82.5');

  await page.keyboard.type('e');
  const afterBadInput = await page.evaluate(() => {
    const inp = document.querySelector('#exerciseList .exercise .set-row input[data-field="w"]');
    return {
      badInput: inp.validity.badInput,
      domVal: inp.value,
      stateW: state.activeWorkout.exercises[0].sets[0].w
    };
  });
  expect(afterBadInput.badInput).toBe(true);
  expect(afterBadInput.domVal).toBe('');
  expect(afterBadInput.stateW).toBe('82.5');

  // Even tapping .set-check during badInput must keep "82.5" instead of wiping to ""
  await firstCard.locator('.set-row').first().locator('.set-check').evaluate(el => el.click());
  expect(await page.evaluate(() => state.activeWorkout.exercises[0].sets[0].w)).toBe('82.5');

  // Explicitly clearing the input (badInput=false) must clear state to ""
  await w1.fill('');
  expect(await page.evaluate(() => state.activeWorkout.exercises[0].sets[0].w)).toBe('');

  // 2. Uncommitted DOM inputs must survive in-place edit, saveNote, and getGarminExportDay
  await page.evaluate(() => {
    const row = document.querySelectorAll('#exerciseList .exercise')[0].querySelectorAll('.set-row')[1];
    row.querySelector('input[data-field="w"]').value = '90';
    row.querySelector('input[data-field="r"]').value = '6';
  });
  await firstCard.getByRole('button', { name: /Tauschen/ }).click();
  await page.locator('#exEditSets').fill('5');
  await page.locator('#exEditConfirmBtn').click();
  expect(await page.evaluate(() => state.activeWorkout.exercises[0].sets[1])).toMatchObject({ w: '90', r: '6' });

  await page.evaluate(() => {
    const row = document.querySelectorAll('#exerciseList .exercise')[0].querySelectorAll('.set-row')[2];
    row.querySelector('input[data-field="w"]').value = '77.5';
  });
  await page.locator('#exerciseList .exercise').first().getByRole('button', { name: /Notiz/ }).click();
  await page.locator('#noteText').fill('Ellenbogen stabil');
  await page.locator('#notesModal').getByRole('button', { name: /Speichern/ }).click();
  expect(await page.evaluate(() => state.activeWorkout.exercises[0].sets[2].w)).toBe('77.5');

  await page.evaluate(() => {
    const row = document.querySelectorAll('#exerciseList .exercise')[0].querySelectorAll('.set-row')[3];
    row.querySelector('input[data-field="w"]').value = '95';
  });
  expect(await page.evaluate(() => getGarminExportDay().exercises[0].plannedWeight)).toBe(95);

  // 3. Superset last-set commit without blur + collapse + uncheck on 2nd member stays open
  const ssCard = page.locator('#exerciseList .exercise.superset').first();
  await ssCard.locator('.exercise-header').click();
  await expect(ssCard).toHaveClass(/open/);
  const ssRows = ssCard.locator('.set-row');
  const ssRowCount = await ssRows.count();
  for (let i = 0; i < ssRowCount - 1; i++) {
    await ssRows.nth(i).locator('.set-check').click();
  }
  const lastSsRow = ssRows.nth(ssRowCount - 1);
  await lastSsRow.locator('input').nth(0).click();
  await lastSsRow.locator('input').nth(0).pressSequentially('32.5');
  await lastSsRow.locator('input').nth(1).click();
  await lastSsRow.locator('input').nth(1).pressSequentially('12');
  await expect(lastSsRow.locator('input').nth(1)).toBeFocused();
  await lastSsRow.locator('.set-check').evaluate(el => el.click());

  const collapsedSs = page.locator('#exerciseList .exercise.superset').first();
  await expect(collapsedSs).toHaveClass(/done-collapsed/);
  const lastSsSaved = await page.evaluate(() => {
    const ssEx = state.activeWorkout.exercises.filter(e => e.group).at(-1);
    const last = ssEx.sets.at(-1);
    return { w: last.w, r: last.r, done: last.done };
  });
  expect(lastSsSaved).toEqual({ w: '32.5', r: '12', done: true });

  // Unchecking the 2nd superset member when openExercises is empty must still keep superset open
  await page.evaluate(() => {
    openExercises.clear();
    const ssEx = state.activeWorkout.exercises.filter(e => e.group).at(-1);
    toggleSet(ssEx.id, ssEx.sets.length - 1, 0);
  });
  await expect(page.locator('#exerciseList .exercise.superset').first()).toHaveClass(/open/);

  // 4. Narrow 320px viewport layout check with 3 metrics: no clipping/overflow and >= 44x44 .set-check
  await page.evaluate(() => {
    state.activeWorkout.exercises.push(snapshotExercise({
      id: 'narrow3m', name: '3-Metric Narrow Test', type: 'cardio',
      metrics: ['time', 'dist_km', 'hr'], sets: 1, rest: 60
    }));
    openExercises.add('narrow3m');
    renderTraining();
  });
  const narrowMetrics = await page.evaluate(() => {
    const card = document.querySelector('.exercise[data-exid="narrow3m"]');
    const cardRect = card.getBoundingClientRect();
    const row = card.querySelector('.set-row');
    const check = row.querySelector('.set-check');
    const checkRect = check.getBoundingClientRect();
    const inputs = [...row.querySelectorAll('input')];
    return {
      overflows: row.scrollWidth > row.clientWidth + 1,
      checkClipped: checkRect.right > cardRect.right + 1,
      checkWidth: Math.round(checkRect.width),
      checkHeight: Math.round(checkRect.height),
      inputMinWidths: inputs.map(i => getComputedStyle(i).minWidth),
      inputContentWidths: inputs.map(i => {
        const cs = getComputedStyle(i);
        return Math.round(i.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 2);
      })
    };
  });
  expect(narrowMetrics.overflows).toBe(false);
  expect(narrowMetrics.checkClipped).toBe(false);
  expect(narrowMetrics.checkWidth).toBeGreaterThanOrEqual(44);
  expect(narrowMetrics.checkHeight).toBeGreaterThanOrEqual(44);
  expect(narrowMetrics.inputMinWidths).toEqual(['0px', '0px', '0px']);
  for (const cw of narrowMetrics.inputContentWidths) {
    expect(cw).toBeGreaterThanOrEqual(36);
  }
});
