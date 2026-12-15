import { expect, type Locator } from '@playwright/test';

// Scope to location surfaces. Company retirement remains available.
export async function checkLocationCopy(surface: Locator) {
  await expect(surface).toBeVisible();
  const old = /retir|deactivat|disabl|inactivat|inactive|pasif|devre dışı|kullanımdan|etkisizleştir/i;
  expect(await surface.innerText()).not.toMatch(old);
  // Playwright annotates controls with [disabled] outside their accessible name.
  const accessible = (await surface.ariaSnapshot()).replace(/ \[disabled\](?=[:\n]|$)/g, '');
  expect(accessible).not.toMatch(old);
}

export async function checkDeletionOnly(menu: Locator) {
  await expect(menu.getByRole('menuitem')).toHaveCount(1);
  await expect(menu.getByRole('menuitem')).toHaveText(/^(Delete|Sil)$/);
  await checkLocationCopy(menu);
}
