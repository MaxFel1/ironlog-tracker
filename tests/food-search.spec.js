const { test, expect } = require('@playwright/test');

test('Food search combines offline BLS 4.0 ingredients with Germany-first OpenFoodFacts SAL + v2 hydration', async ({ page }) => {
  await page.addInitScript(() => localStorage.clear());

  let legacyCalls = 0;
  const salQueries = [];
  const hydratedCodes = [];

  await page.route('https://world.openfoodfacts.org/cgi/search.pl**', async (route) => {
    legacyCalls++;
    await route.fulfill({ status: 503, contentType: 'text/html', body: 'Page temporarily unavailable' });
  });

  await page.route('https://search.openfoodfacts.org/search**', async (route) => {
    const u = new URL(route.request().url());
    expect(u.searchParams.get('langs')).toBe('de');
    expect(u.searchParams.get('sort_by')).toBe('-unique_scans_n');
    const qParam = u.searchParams.get('q') || '';
    salQueries.push(qParam);
    // Return 3 hits for the Germany-filtered query so global fallback is not needed
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        hits: [
          {
            code: '4022381304184',
            product_name: 'Kleinblatt Haferflocken',
            product_name_de: 'Kleinblatt Haferflocken Vollkorn',
            brands: ['xx:Spielberger Mühle'],
            states: ['en:nutrition-facts-completed']
          },
          {
            code: '4015637883120',
            product_name: 'Hafer Flocken Kleinblatt',
            product_name_de: 'Hafer Flocken Kleinblatt',
            brands: ['xx:Bauck Hof'],
            states: ['en:nutrition-facts-completed']
          },
          {
            code: '9999999999999',
            product_name: 'Unvollständiges Produkt',
            brands: ['xx:Testmarke'],
            states: ['en:nutrition-facts-to-be-completed']
          }
        ]
      })
    });
  });

  await page.route('https://world.openfoodfacts.org/api/v2/product/**', async (route) => {
    const m = /\/product\/(\d+)\.json/.exec(route.request().url());
    const code = m ? m[1] : '';
    hydratedCodes.push(code);
    if (code === '4022381304184') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 1,
          code,
          product: {
            code,
            product_name_de: 'Kleinblatt Haferflocken Vollkorn',
            brands: 'Spielberger Mühle',
            serving_quantity: 50,
            nutriments: {
              'energy-kcal_100g': 372,
              proteins_100g: 13.5,
              fat_100g: 7.0,
              carbohydrates_100g: 58.7
            }
          }
        })
      });
    }
    if (code === '4015637883120') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 1,
          code,
          product: {
            code,
            product_name_de: 'Hafer Flocken Kleinblatt',
            brands: 'Bauck Hof',
            nutriments: {
              'energy-kcal_100g': 370,
              proteins_100g: 13.0,
              fat_100g: 6.7,
              carbohydrates_100g: 60.0
            }
          }
        })
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 1, code, product: { code, product_name: 'Unvollständiges Produkt', nutriments: {} } })
    });
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();

  // Open Nutrition view -> Food modal
  await page.getByRole('button', { name: /Mahlzeit loggen/ }).click();
  await page.locator('button[onclick="openFoodModal()"]').first().click();
  await expect(page.locator('#foodModal.active')).toBeVisible();

  // 1. Offline BLS 4.0 search (spelling variant "Brokkoli" -> "Broccoli roh", "Spaghetti" -> "Teigwaren eifrei, roh")
  await page.locator('#foodSearch').fill('Brokkoli');
  await expect(page.locator('#foodList')).toContainText('Grundzutaten (BLS 4.0 · offline)');
  await expect(page.locator('#foodList')).toContainText('Broccoli roh');
  await expect(page.locator('#foodList')).toContainText('35 kcal');

  await page.locator('#foodSearch').fill('Spaghetti');
  await expect(page.locator('#foodList')).toContainText('Teigwaren eifrei, roh');
  await expect(page.locator('#foodList')).toContainText('346 kcal');

  // 2. Online Germany-first OpenFoodFacts search + hydration
  await page.locator('#foodSearch').fill('Spielberger');
  await expect(page.locator('#foodList')).toContainText('Kleinblatt Haferflocken Vollkorn (Spielberger Mühle)');
  await expect(page.locator('#foodList')).toContainText('372 kcal');
  await expect(page.locator('#foodList')).not.toContainText('Unvollständiges Produkt');

  expect(salQueries.some(q => q.includes('countries:"en:germany"'))).toBe(true);
  expect(legacyCalls).toBe(0);
  expect(hydratedCodes).toContain('4022381304184');

  // 3. Verify offProductToFood handles array brands with language prefix cleanly
  const normalized = await page.evaluate(() => offProductToFood({
    product_name_de: 'Bio Hafer',
    brands: ['xx:Bauck Hof'],
    nutriments: { 'energy-kcal_100g': 370, proteins_100g: 13, fat_100g: 6.7, carbohydrates_100g: 60 }
  }, '4015637883120'));
  expect(normalized).toMatchObject({
    name: 'Bio Hafer (Bauck Hof)',
    kcal: 370,
    p: 13,
    f: 6.7,
    c: 60
  });
});
