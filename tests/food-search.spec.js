const { test, expect } = require('@playwright/test');

test('Food online search uses OpenFoodFacts SAL + v2 product hydration and handles array brands', async ({ page }) => {
  await page.addInitScript(() => localStorage.clear());

  let legacyCalls = 0;
  let salCalls = 0;
  const hydratedCodes = [];

  await page.route('https://world.openfoodfacts.org/cgi/search.pl**', async (route) => {
    legacyCalls++;
    await route.fulfill({ status: 503, contentType: 'text/html', body: 'Page temporarily unavailable' });
  });

  await page.route('https://search.openfoodfacts.org/search**', async (route) => {
    salCalls++;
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
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 1, code, product: { code, product_name: 'Unvollständiges Produkt', nutriments: {} } })
    });
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Beispielplan ausprobieren/ }).click();

  // Open Nutrition view -> Food modal -> search for a non-local grocery
  await page.getByRole('button', { name: /Mahlzeit loggen/ }).click();
  await page.locator('button[onclick="openFoodModal()"]').first().click();
  await expect(page.locator('#foodModal.active')).toBeVisible();

  await page.locator('#foodSearch').fill('Spielberger');
  await expect(page.locator('#foodList')).toContainText('Kleinblatt Haferflocken Vollkorn (Spielberger Mühle)');
  await expect(page.locator('#foodList')).toContainText('372 kcal');
  await expect(page.locator('#foodList')).not.toContainText('Unvollständiges Produkt');

  expect(salCalls).toBe(1);
  expect(legacyCalls).toBe(0); // SAL succeeded, so broken legacy cgi/search.pl was not needed
  expect(hydratedCodes).toContain('4022381304184');

  // Verify offProductToFood handles array brands with language prefix cleanly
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
