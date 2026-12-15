import { expect, test } from '@playwright/test';
import { CATEGORIES, type Category } from '@tonyai/shared-types';
import en from '../apps/web/messages/en/dataEntry.json';
import tr from '../apps/web/messages/tr/dataEntry.json';
import enNames from '../apps/web/messages/en/categories.json';
import trNames from '../apps/web/messages/tr/categories.json';
import enCommon from '../apps/web/messages/en/common.json';
import trCommon from '../apps/web/messages/tr/common.json';
import enNav from '../apps/web/messages/en/nav.json';
import trNav from '../apps/web/messages/tr/nav.json';
import enEmissions from '../apps/web/messages/en/emissions.json';
import trEmissions from '../apps/web/messages/tr/emissions.json';
import { ADMIN_EMAIL, E2E_YEAR, SUB, login, pickByFieldLabel } from './helpers';

test('all five screens share category order and keep Process outside data and decisions in both languages', async ({page}) => {
  test.setTimeout(120_000);
  await login(page, ADMIN_EMAIL);
  const year = E2E_YEAR;
  for (const locale of ['en', 'tr'] as const) {
    const entry = locale === 'en' ? en : tr;
    const labels = entry.presentation;
    const names = locale === 'en' ? enNames : trNames;
    await page.goto('/?year=' + year);
    if (locale === 'tr') await page.getByRole('button', {name: enNav.languages.tr, exact: true}).click();
    await expect(page.getByRole('columnheader', { name: labels.processEmissions })).toBeVisible();
    await expect(
      page.getByText(locale === 'tr' ? 'Sınır dışı · —' : 'Out of boundary · —', { exact: true }).first(),
    ).toBeVisible();
    await expect(page.getByRole('columnheader', { name: names['Fugitive Gas'] })).toHaveCount(0);
    await expect(page.getByRole('columnheader', { name: names['Natural Gas'] })).toBeVisible();
    const headings = page.getByTestId('annual-table').locator('thead tr:last-child th');
    await expect(headings.first()).toBeVisible();
    expect(await headings.evaluateAll((cells) => cells
      .filter((cell) => cell.scrollWidth > cell.clientWidth || getComputedStyle(cell).textTransform === 'uppercase')
      .map((cell) => cell.textContent))).toEqual([]);
    await page.goto('/inventory-boundary?year=' + year);
    const boundary = page.getByTestId('boundary-table').first();
    await expect(boundary.getByRole('columnheader', {name: labels.processEmissions})).toBeVisible();
    await expect(boundary.getByRole('checkbox', {name:new RegExp(labels.processEmissions)})).toHaveCount(0);
    await page.goto('/emissions?year=' + year);
    await page.getByRole('tab', {name:(locale === 'en' ? enEmissions : trEmissions).tabs.breakdown}).click();
    await expect(page.getByRole('row').filter({has:page.getByText(labels.processEmissions, {exact:true})})).toContainText('—');
    await page.goto('/reports?year=' + year);
    await expect(page.getByRole('row').filter({has:page.getByText(labels.processEmissions, {exact:true})})).toContainText('—');

    let eligible: readonly Category[] = CATEGORIES;
    let allowEligibility!: () => void;
    const ready = new Promise<void>(resolve => { allowEligibility = resolve; });
    const coverageRequests: string[] = [];
    const onRequest = (req: import('@playwright/test').Request) => {
      if (req.url().includes('/completeness')) coverageRequests.push(req.url());
    };
    page.on('request', onRequest);
    await page.route('**/companies/*/entry-categories', async route => {
      await ready;
      await route.fulfill({json:{subsidiaryId:SUB.energy, reportingYear:Number(new URL(route.request().url()).pathname.split('/companies/')[0].split('/').pop()), categories:eligible}});
    });
    const url = '/data-entry?subsidiaryId=' + SUB.energy + '&year=' + year;
    const eligibilityRequest = page.waitForRequest('**/companies/*/entry-categories');
    await page.goto(url);
    await eligibilityRequest;
    const picker = page.getByTestId('entry-category-picker');
    const category = picker.getByRole('combobox', {name:entry.category,exact:true});
    await expect(category).toHaveCount(0);
    await expect(page.getByRole('button', {name:entry.saveDraft,exact:true})).toHaveCount(0);
    const previousPanel = page.getByText(locale === 'en' ? 'Data collection status' : 'Veri toplama durumu', {exact:true});
    await expect(previousPanel).toHaveCount(0);
    allowEligibility();
    await expect(page.getByText(entry.previewPrompt, {exact:true})).toBeVisible();
    const amount = page.getByPlaceholder(entry.activityValuePlaceholder);
    await category.click();
    await page.getByRole('option', {name:names.Water,exact:true}).click();
    await amount.fill('5');
    await expect(page.getByText((locale === 'en' ? enCommon : trCommon).notCalculated, {exact:true}).first()).toBeVisible();
    await category.click();
    await page.getByRole('option', {name:names.Electricity,exact:true}).click();
    await amount.fill('10');
    await expect(page.getByTestId('preview-tco2e')).toBeVisible();
    await expect(previousPanel).toHaveCount(0);
    await category.click();
    const menu = page.getByRole('listbox');
    const firstFour = menu.getByRole('option');
    for (const [i,name] of [labels.stationaryCombustion, names['Mobile Combustion'], labels.processEmissions, labels.fugitiveEmissions].entries()) {
      await expect(firstFour.nth(i)).toHaveText(name);
    }
    const process = menu.getByRole('option',{name:labels.processEmissions});
    await expect(process).toHaveAttribute('aria-disabled','true');
    // The portalled list can reposition while the entry form finishes loading.
    // Assert the delayed hint while the pointer is still on its item.
    await expect(async () => {
      await process.hover();
      await expect(page.getByRole('tooltip')).toHaveText(labels.hint.processEmissions, {timeout: 1500});
    }).toPass({timeout: 8000});
    await menu.getByRole('option',{name:labels.fugitiveEmissions}).click();
    await expect(page.getByRole('button',{name:entry.saveDraft,exact:true})).toHaveCount(0);
    const type = picker.getByRole('combobox',{name:labels.type});
    await type.click();
    await expect(page.getByRole('option')).toHaveText([names.Refrigerants,names['Fire Suppression'],names['Fugitive Gas']]);
    await page.getByRole('option',{name:names.Refrigerants}).click();
    await expect(type).toHaveText(names.Refrigerants);

    eligible = ['Fire Suppression'];
    await pickByFieldLabel(page, entry.reportingYear, String(year - 1));
    await expect(type).not.toHaveText(names.Refrigerants);
    await category.click();
    await expect(page.getByRole('option',{name:labels.stationaryCombustion})).toHaveCount(0);
    const fugitive = page.getByRole('option',{name:labels.fugitiveEmissions});
    await fugitive.hover();
    await expect(page.getByRole('tooltip')).toHaveText(labels.hint.fugitiveEmissions.replace('{types}',names['Fire Suppression']));
    await fugitive.click();
    await type.click();
    await expect(page.getByRole('option')).toHaveText([names['Fire Suppression']]);
    await page.keyboard.press('Escape');
    await expect(page.getByText(locale === 'en' ? 'Data collection status' : 'Veri toplama durumu', {exact:true})).toHaveCount(0);
    expect(coverageRequests).toEqual([]);
    page.off('request', onRequest);
    await page.unroute('**/companies/*/entry-categories');
  }
  await page.getByRole('button', {name:trNav.languages.en,exact:true}).click();
});
