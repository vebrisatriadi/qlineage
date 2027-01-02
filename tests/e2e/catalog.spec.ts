import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const original = '{"orders":["id","amount"]}';
const changed = '{"orders":["id","net_amount"]}';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const editor = (page: Page) => page.getByRole('textbox', { name: 'SQL editor' });
const dialog = (page: Page) => page.getByRole('dialog');

async function openCatalog(page: Page) {
  await button(page, 'Schema').click();
  await button(page, 'Schema Catalog').click();
  await expect(dialog(page).getByRole('heading', { name: 'Schema Catalog' })).toBeVisible();
}

async function createCatalog(page: Page) {
  await page.goto('/app');
  await expect(button(page, 'History')).toBeEnabled();
  await editor(page).fill('SELECT amount AS revenue FROM orders');
  await openCatalog(page);
  await page.getByLabel('Catalog name').fill('Finance');
  await page.getByLabel('Catalog JSON').fill(original);
  await button(page, 'Create and link').click();
  await expect(dialog(page)).toHaveCount(0);
  await button(page, 'Visualize').click();
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();
}

test('reviews two saved drafts, confirms a rename, navigates to SQL and protects historical schemas', async ({ page }) => {
  await createCatalog(page);
  await page.getByRole('button', { name: /Saved queries,/ }).click();
  await button(page, 'New query').click();
  await page.getByLabel('Query name').fill('Order feed');
  await button(page, 'Create query').click();
  await expect(dialog(page)).toHaveCount(0);
  await editor(page).click();
  await page.keyboard.insertText('SELECT * FROM orders');
  await expect(editor(page)).toHaveText('SELECT * FROM orders');
  await openCatalog(page);
  await page.getByLabel(/Catalog for/).selectOption({ index: 1 });
  await button(page, 'Use catalog').click();
  await openCatalog(page);
  await page.getByRole('searchbox').fill('amount');
  await expect(dialog(page)).toContainText('Shared catalog');
  await button(page, 'amount').click();
  await page.getByLabel('New name for orders.amount').fill('net_amount');
  await button(page, 'Stage rename').click();
  await page.getByLabel('Confirm rename of orders.amount').selectOption('net_amount');
  await button(page, 'Preview changes').click();
  await expect(dialog(page)).toContainText('2 linked queries');
  await expect(dialog(page)).toContainText('Outputs · revenue');
  await expect(dialog(page)).toContainText('wildcard output');
  await dialog(page).getByRole('button', { name: /rename amount.*revenue/i }).first().click();
  await expect(editor(page)).toHaveText('SELECT amount AS revenue FROM orders');
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('amount');
  await openCatalog(page);
  await page.getByLabel('Catalog JSON').fill(changed);
  await button(page, 'Preview changes').click();
  await button(page, 'Apply changes').click();
  await expect(dialog(page)).toHaveCount(0);
  await page.reload();
  await button(page, 'History').click();
  await expect(dialog(page)).toContainText('Schema differences from Finance');
  await expect(dialog(page)).toContainText('net_amount');
  page.once('dialog', prompt => prompt.accept());
  await button(page, 'Restore v1').click();
  await expect(dialog(page)).toHaveCount(0);
  await openCatalog(page);
  await expect(dialog(page)).toContainText('Query override');
  await page.getByLabel(/Load revision/).selectOption('1');
  await button(page, 'Preview changes').click();
  await expect(dialog(page)).toContainText('Local override');
  await button(page, 'Apply changes').click();
  await openCatalog(page);
  await expect(page.getByLabel(/Catalog for/).locator('option:checked')).toContainText('r3');
});

test('exports catalog revisions, local overrides, query links and history into an isolated import', async ({ page }) => {
  await createCatalog(page);
  await openCatalog(page);
  const pending = page.waitForEvent('download');
  await button(page, 'Backup catalog').click();
  const file = await pending;
  await page.keyboard.press('Escape');
  const buffer = await readFile(await file.path());
  await page.locator('input[accept*=".sql"]').setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/json', buffer });
  await expect(page.getByRole('button', { name: /current query .*imported/i })).toBeVisible();
  await button(page, 'History').click();
  await expect(dialog(page)).toContainText('v1');
  await page.keyboard.press('Escape');
  await openCatalog(page);
  await expect(page.getByLabel(/Catalog for/).locator('option:checked')).toContainText('Finance (imported)');
  await expect(page.getByLabel('Catalog JSON')).toHaveValue(JSON.stringify(JSON.parse(original), null, 2));
});

test('blocks applying an obsolete catalog preview across tabs', async ({ page, context }) => {
  await createCatalog(page);
  await openCatalog(page);
  await page.getByLabel('Catalog JSON').fill(changed);
  await button(page, 'Preview changes').click();
  await expect(button(page, 'Apply changes')).toBeEnabled();
  const other = await context.newPage();
  await other.goto('/app');
  await openCatalog(other);
  await other.getByLabel('Catalog JSON').fill('{"orders":["id","amount","status"]}');
  await button(other, 'Preview changes').click();
  await button(other, 'Apply changes').click();
  await expect(dialog(other)).toHaveCount(0);
  await button(page, 'Apply changes').click();
  await expect(dialog(page).getByRole('alert')).toContainText(/another tab/i);
  await page.reload();
  await openCatalog(page);
  await expect(page.getByLabel('Catalog JSON')).toHaveValue(/status/);
});

test('keeps local table definitions through linking, unlinks safely and reviews the latest invalid draft', async ({ page }) => {
  await createCatalog(page);
  await button(page, 'Schema').click();
  await page.getByLabel('Schema JSON').fill('{"orders":["amount"]}');
  await button(page, 'Apply schema').click();
  await openCatalog(page);
  await expect(dialog(page)).toContainText('Query override');
  await page.getByLabel('Catalog JSON').fill(changed);
  await button(page, 'Preview changes').click();
  await expect(dialog(page)).toContainText('Local override');
  await page.getByLabel(/Catalog for/).selectOption('');
  await button(page, 'Unlink catalog').click();
  await button(page, 'Schema').click();
  await expect(page.getByLabel('Schema JSON')).toHaveValue(/amount/);
  await button(page, 'Clear').click();
  await button(page, 'Apply schema').click();
  await openCatalog(page);
  await page.getByLabel(/Catalog for/).selectOption({ index: 1 });
  await button(page, 'Use catalog').click();
  await expect(dialog(page)).toHaveCount(0);
  await editor(page).click();
  await editor(page).press('ControlOrMeta+a');
  await page.keyboard.insertText('SELECT FROM orders');
  await expect(editor(page)).toHaveText('SELECT FROM orders');
  await openCatalog(page);
  await page.getByLabel('Catalog JSON').fill('{"orders":["id","id"]}');
  await expect(dialog(page).getByRole('alert')).toBeVisible();
  await expect(button(page, 'Preview changes')).toBeDisabled();
  await page.getByLabel('Catalog JSON').fill(changed);
  await button(page, 'Preview changes').click();
  await expect(dialog(page)).toContainText('Review required');
  await page.keyboard.press('Escape');
  await page.reload();
  await openCatalog(page);
  await expect(page.getByLabel(/Catalog for/).locator('option:checked')).toContainText('r1');
});
