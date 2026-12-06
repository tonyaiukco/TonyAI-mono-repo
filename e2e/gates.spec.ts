import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import dataEntryEn from '../apps/web/messages/en/dataEntry.json';
import {
  login,
  pickByFieldLabel,
  selectSubsidiary,
  ADMIN_EMAIL,
  API_BASE,
  E2E_YEAR,
  E2E_PERIOD,
  EVIDENCE_FIXTURE,
  bearer,
  getAccessToken,
  createCommittedRecord,
  deleteRecordsAsService,
  serviceReadRecords,
  lockPeriod,
  SUB,
} from './helpers';

/**
 * The three submit/write gates surfaced in the UI (each unit-tested at the
 * service layer; here we prove the page enforces + toasts them). Each gate uses
 * its own subsidiary so tuples and anomaly baselines never overlap. One API
 * check sits beside them: the page's own live preview never takes a submit's
 * admission, which once hid the evidence gate behind a 429.
 */

async function selectScope(page: import('@playwright/test').Page, subsidiaryOption: string, periodValue: string) {
  await selectSubsidiary(page, subsidiaryOption);
  await pickByFieldLabel(page, 'Category', 'Electricity');
  if (periodValue !== 'Q1') await pickByFieldLabel(page, 'Value', periodValue);
}

test('gate: evidence-required category blocks submit until a file is attached', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  await page.goto('/data-entry');

  // Gas (UK) · Electricity · Q1 — evidence-required, no baseline.
  await selectScope(page, 'TonyAI Gas (UK)', 'Q1');
  await page.getByPlaceholder('e.g. 45000').fill('8000');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved')).toBeVisible();

  // Submit without uploading evidence: the form mirrors the API's gate (K3),
  // keeps the saved draft open and asks for the file in the vault on screen.
  // The API's own refusal (`evidence_required`) is pinned by
  // bulk-submit-refusals.spec.ts and the integration suite.
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByText(dataEntryEn.evidenceBeforeSubmit)).toBeVisible();
  // The vault is on screen before any save (BUG-R2-05); after it, it is the saved record's.
  await expect(page.getByTestId('evidence-vault')).toHaveAttribute('data-mode', 'record');
});

test("gate: Data Entry's live preview never takes the user's submit admission (API)", async ({ request }) => {
  // The page's debounced POST /calculations/preview can still be running when
  // Submit is pressed. It only reads, so it holds no mutation permit. While it
  // did, one of each pair below was refused 429 every time, and the nightly of
  // 2026-10-22 saw the submit lose: the evidence gate above never showed.
  const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
  // A well-formed id no record has: admission takes the permit before the
  // handler answers 404, so nothing is written and nothing needs cleaning up.
  const submitUrl = `${API_BASE}/activity-records/${randomUUID()}/submit`;
  const outcomes = new Set<string>();
  for (let round = 0; round < 25; round++) {
    const [preview, submit] = await Promise.all([
      request.post(`${API_BASE}/calculations/preview`, {
        headers,
        data: { category: 'Electricity', geographyCode: 'UK', reportingYear: E2E_YEAR, value: 8000, unit: 'kWh' },
      }),
      request.post(submitUrl, { headers }),
    ]);
    outcomes.add(`preview ${preview.status()} · submit ${submit.status()}`);
  }
  expect([...outcomes]).toEqual(['preview 200 · submit 404']);
});

test('gate: anomalous value shows the banner and blocks submit without a variance comment', async ({
  page,
  request,
}) => {
  // Arrange a FULL baseline via the API: three committed quarterly priors at a
  // normal value, so the banner asserted below is the full-history sentence.
  // One or two priors raise a flag too (BUG-R2-07, 2026-11-11), with the
  // limited-history sentence; `anomaly-short-history.spec.ts` covers that.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const lane =
    `select=id&subsidiary_id=eq.${SUB.mfg}&reporting_year=eq.${E2E_YEAR}` +
    `&reporting_period=eq.${E2E_PERIOD}&period_value=in.(Q1,Q2,Q3,Q4)` +
    '&category=eq.Electricity&location_id=is.null';
  expect(await serviceReadRecords(request, lane)).toEqual([]);
  try {
    for (const periodValue of ['Q1', 'Q2', 'Q3']) {
      await createCommittedRecord(request, token, {
        subsidiaryId: SUB.mfg,
        category: 'Electricity',
        periodValue,
        activityValue: 10_000,
      });
    }

    await login(page, ADMIN_EMAIL);
    await page.goto('/data-entry');

    // Mfg (EU) · Electricity · Q4 with a value ~50× the baseline → anomalous.
    // The subject moved from Q3 to Q4 so all three priors fit inside one year;
    // the alternative was seeding Q4 of the previous year through the UI.
    await selectScope(page, 'TonyAI Mfg (EU)', 'Q4');
    await page.getByPlaceholder('e.g. 45000').fill('500000');
    await page.getByRole('button', { name: 'Save draft' }).click();

    // Anomaly banner + mandatory variance field appear.
    await expect(page.getByText(/deviates significantly from the historical average/i)).toBeVisible();
    const variance = page.getByLabel('Reason for variance *');
    await expect(variance).toBeVisible();

    // Attach evidence (Electricity is evidence-required) so only the anomaly gate remains.
    // Scoped to the vault — see the note in data-entry-happy.spec.ts.
    await page
      .locator('[data-testid="evidence-vault-input"]')
      .setInputFiles(EVIDENCE_FIXTURE);
    await expect(page.getByText('Evidence uploaded')).toBeVisible();

    // Submit with an empty variance → blocked by the client anomaly guard.
    await page.getByRole('button', { name: 'Submit for review' }).click();
    await expect(page.getByText(/looks anomalous — add a variance comment/i)).toBeVisible();

    // Provide the variance, resubmit → succeeds.
    await variance.fill('New production line commissioned this quarter.');
    await page.getByRole('button', { name: 'Submit for review' }).click();
    await expect(page.getByText('Submitted for review')).toBeVisible();
  } finally {
    // A failed upload or submit can leave a draft before the caller gets its id.
    const records = await serviceReadRecords(request, lane);
    await deleteRecordsAsService(request, records.map((record) => String(record.id)));
  }
});

test('gate: a locked reporting period rejects new records', async ({ page, request }) => {
  // Lock Trading (UK) · Electricity space by locking the Q1 period (empty → allowed).
  const token = await getAccessToken(request, ADMIN_EMAIL);
  await lockPeriod(request, token, { subsidiaryId: SUB.trading, periodValue: 'Q1' });

  await login(page, ADMIN_EMAIL);
  await page.goto('/data-entry');

  await selectScope(page, 'TonyAI Trading (UK)', 'Q1');
  await page.getByPlaceholder('e.g. 45000').fill('4000');
  // Save draft → create blocked by the period-lock gate (409), surfaced as a toast.
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText(/is locked/i)).toBeVisible();
});
