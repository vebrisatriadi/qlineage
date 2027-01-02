import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('keeps the last graph visible while editing and restores a pending draft after reload', async ({ page }) => {
  await page.goto('/app');
  const editor = page.getByRole('textbox', { name: 'SQL editor' });
  const visualize = page.getByRole('button', { name: 'Visualize', exact: true });
  const graph = page.getByRole('region', { name: 'SQL lineage graph' });
  const stale = graph.getByText('Graph out of date.', { exact: true });
  const orders = graph.getByRole('button', { name: /orders/ });
  const refunds = graph.getByRole('button', { name: /refunds/ });
  const saved = page.getByText('Saved locally', { exact: true });
  const initial = 'SELECT amount FROM orders';
  const revised = 'SELECT amount FROM refunds';

  await expect(visualize).toBeEnabled();
  await editor.fill(initial);
  await expect(stale).toHaveCount(0);
  await visualize.click();
  await expect(orders).toBeVisible();

  await editor.fill(revised);
  await expect(stale).toBeVisible();
  await expect(orders).toBeVisible();
  await expect(refunds).toHaveCount(0);
  await editor.fill(initial);
  await expect(stale).toHaveCount(0);

  await editor.fill(initial + '; SELECT FROM refunds');
  await visualize.click();
  await expect(page.getByRole('alert')).toContainText('Statement 2');
  await expect(stale).toBeVisible();
  await expect(orders).toBeVisible();

  await editor.fill(revised);
  await expect(saved).toBeVisible();
  await page.reload();
  await expect(editor).toHaveText(revised);
  await expect(stale).toBeVisible();
  await expect(orders).toBeVisible();
  await visualize.click();
  await expect(refunds).toBeVisible();
  await expect(orders).toHaveCount(0);
  await expect(stale).toHaveCount(0);
});

test('shows sources for a date-truncated output in the column inspector', async ({ page }) => {
  await page.goto('/app');
  const visualize = page.getByRole('button', { name: 'Visualize', exact: true });
  await expect(visualize).toBeEnabled();
  await page.getByRole('textbox', { name: 'SQL editor' }).fill(
    'SELECT DATE_TRUNC(order_date, MONTH) AS month_start FROM orders',
  );
  await visualize.click();
  const inspector = page.getByRole('complementary', { name: 'Node inspector' });
  await expect(inspector).toHaveCount(0);
  await page.getByRole('region', { name: 'SQL lineage graph' }).getByRole('button', { name: /FINAL OUTPUT/ }).click();
  await inspector.getByRole('button', { name: 'month_start', exact: true }).click();
  await expect(inspector.getByText('orders.order_date', { exact: true })).toBeVisible();
  await expect(inspector.getByText('orders.MONTH', { exact: true })).toHaveCount(0);
});

test('changes column lineage with the dialect and saves the mode for Compare and reload', async ({ page }) => {
  await page.goto('/app');
  const dialect = page.getByRole('combobox', { name: 'SQL dialect' });
  const visualize = page.getByRole('button', { name: 'Visualize', exact: true });
  const graph = page.getByRole('region', { name: 'SQL lineage graph' });
  const inspector = page.getByRole('complementary', { name: 'Node inspector' });
  const outputColumn = inspector.getByRole('button', { name: 'month_start', exact: true });

  await expect(dialect).toBeEnabled();
  await expect(dialect).toHaveValue('generic');
  await dialect.selectOption('bigquery');
  await page.getByRole('textbox', { name: 'SQL editor' }).fill('SELECT DATE_TRUNC(grain, month) AS month_start FROM orders');
  await visualize.click();
  await graph.getByRole('button', { name: /FINAL OUTPUT/ }).click();
  await outputColumn.click();
  await expect(inspector.getByText('orders.grain', { exact: true })).toBeVisible();
  await expect(inspector.getByText('orders.month', { exact: true })).toHaveCount(0);

  await dialect.selectOption('postgresql');
  await outputColumn.click();
  await expect(inspector.getByText('orders.month', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Compare', exact: true }).click();
  const compare = page.getByRole('dialog', { name: 'Compare SQL versions' });
  await expect(compare.getByText('Analyzing both versions as PostgreSQL.')).toBeVisible();
  await compare.getByRole('button', { name: 'Close SQL comparison' }).click();
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();
  await page.reload();
  await expect(dialect).toHaveValue('postgresql');
});

test('offers Redshift, Databricks and ClickHouse and traces a ClickHouse interval', async ({ page }) => {
  await page.goto('/app');
  const dialect = page.getByRole('combobox', { name: 'SQL dialect' });
  await expect(dialect).toBeEnabled();
  for (const label of ['Redshift', 'Databricks', 'ClickHouse']) {
    await expect(dialect.getByRole('option', { name: label, exact: true })).toHaveCount(1);
  }

  await dialect.selectOption('clickhouse');
  await page.getByRole('textbox', { name: 'SQL editor' }).fill(
    'SELECT toStartOfInterval(event_at, INTERVAL 15 MINUTE) AS bucket FROM events',
  );
  await page.getByRole('button', { name: 'Visualize', exact: true }).click();
  await page.getByRole('region', { name: 'SQL lineage graph' }).getByRole('button', { name: /FINAL OUTPUT/ }).click();
  const inspector = page.getByRole('complementary', { name: 'Node inspector' });
  await inspector.getByRole('button', { name: 'bucket', exact: true }).click();
  await expect(inspector.getByText('events.event_at', { exact: true })).toBeVisible();
  await expect(inspector.getByText('events.MINUTE', { exact: true })).toHaveCount(0);
});

test('shows the stale graph warning on a narrow screen with the editor closed', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app');
  const visualize = page.getByRole('button', { name: 'Visualize', exact: true });
  const editor = page.getByRole('textbox', { name: 'SQL editor' });
  const openEditor = page.getByRole('button', { name: 'Show SQL editor' });
  await openEditor.click();
  await expect(visualize).toBeEnabled();
  await editor.fill('SELECT amount FROM orders');
  await visualize.click();
  await page.getByRole('region', { name: 'SQL lineage graph' }).getByRole('button', { name: /FINAL OUTPUT/ }).click();
  await expect(page.getByRole('complementary', { name: 'Node inspector' })).toBeVisible();
  await expect(editor).toBeHidden();
  await openEditor.click();
  await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
  await editor.fill('SELECT amount FROM refunds');
  await page.getByRole('button', { name: 'Hide SQL editor' }).click();
  await expect(page.getByText('Graph out of date.', { exact: true })).toBeVisible();
});

test('compares the editor SQL with a baseline and reports a changed filter', async ({ page }) => {
  await page.goto('/app');
  const compare = page.getByRole('button', { name: 'Compare', exact: true });
  await expect(compare).toBeEnabled();
  const baseline = "SELECT amount FROM orders WHERE status = 'paid'";
  const revised = baseline.replace('paid', 'refunded');
  await page.getByRole('textbox', { name: 'SQL editor' }).fill(revised);
  await compare.click();

  const dialog = page.getByRole('dialog', { name: 'Compare SQL versions' });
  await dialog.getByLabel('Baseline SQL').fill(baseline);
  await expect(dialog.getByLabel('New SQL')).toHaveValue(revised);
  await dialog.getByRole('button', { name: 'Compare versions' }).click();
  await expect(dialog.getByText("WHERE status = 'paid'", { exact: true })).toBeVisible();
  await expect(dialog.getByText("WHERE status = 'refunded'", { exact: true })).toBeVisible();
});

test('shows downstream impact from a source and switches column direction on a CTE', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/app');
  const visualize = page.getByRole('button', { name: 'Visualize', exact: true });
  await expect(visualize).toBeEnabled();
  await page.getByRole('textbox', { name: 'SQL editor' }).fill(`
    WITH net (net_amount) AS (SELECT amount - discount FROM "sales"."orders"),
         fees AS (SELECT fee AS fee_amount FROM "sales"."orders")
    SELECT net_amount AS revenue, fee_amount FROM net CROSS JOIN fees
  `);
  await visualize.click();

  const graph = page.getByRole('region', { name: 'SQL lineage graph' });
  const inspector = page.getByRole('complementary', { name: 'Node inspector' });
  const fees = graph.getByRole('button', { name: /\bfees\b/ });
  await graph.getByRole('button', { name: /sales\.orders/ }).press('Enter');
  await expect(inspector.getByRole('heading', { name: 'sales.orders', exact: true })).toBeFocused();
  await expect(page.getByRole('textbox', { name: 'SQL editor' })).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(page.locator('.cm-line.cm-activeLine').first()).toHaveCSS('background-color', 'rgba(107, 151, 121, 0.14)');
  await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
  await inspector.getByRole('button', { name: 'amount', exact: true }).click();
  await expect(inspector.getByRole('heading', { name: 'Affected final outputs (1)' })).toBeVisible();
  await expect(inspector.getByText('FINAL OUTPUT.revenue', { exact: true })).toBeVisible();
  await expect(inspector.getByText('net.net_amount', { exact: true })).toBeVisible();
  await expect(graph.getByText('Downstream impact of amount', { exact: true })).toBeVisible();
  await expect(fees).toHaveClass(/\btrace-muted\b/);
  await graph.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(fees).not.toHaveClass(/\btrace-muted\b/);

  await graph.getByRole('button', { name: /\bnet\b/ }).click();
  await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'SQL editor' })).not.toBeFocused();
  await inspector.getByRole('button', { name: 'net_amount', exact: true }).click();
  await expect(inspector.getByText('sales.orders.amount', { exact: true })).toBeVisible();
  await inspector.getByRole('button', { name: 'Downstream', exact: true }).click();
  await expect(inspector.getByText('FINAL OUTPUT.revenue', { exact: true })).toBeVisible();
  await expect(graph.getByText('Downstream impact of net_amount', { exact: true })).toBeVisible();
});

test('keeps inspector details and workspace actions available on demand', async ({ page }) => {
  await page.goto('/app');
  const visualize = page.getByRole('button', { name: 'Visualize', exact: true });
  await expect(visualize).toBeEnabled();
  await page.getByRole('textbox', { name: 'SQL editor' }).fill('SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id');
  await visualize.click();

  const graph = page.getByRole('region', { name: 'SQL lineage graph' });
  const inspector = page.getByRole('complementary', { name: 'Node inspector' });
  const more = graph.getByRole('button', { name: 'More workspace actions' });
  await expect(inspector).toHaveCount(0);
  await expect(graph.getByRole('button', { name: 'Export SVG' })).toBeHidden();
  await more.click();
  await expect(graph.getByRole('button', { name: 'Undo node move' })).toHaveCount(0);
  const download = page.waitForEvent('download');
  await graph.getByRole('button', { name: 'Export SVG' }).click();
  expect((await download).suggestedFilename()).toMatch(/\.svg$/);

  await more.click();
  await graph.getByRole('button', { name: 'Graph legend' }).click();
  const close = graph.getByRole('button', { name: 'Close legend' });
  await expect(close).toBeFocused();
  await close.press('Escape');
  await expect(more).toBeFocused();

  await graph.getByRole('button', { name: /FINAL OUTPUT/ }).click();
  await expect(inspector.getByRole('heading', { name: 'Final output columns' })).toBeVisible();
  await expect(inspector.getByText(/overview|sql preview|parsed successfully/i)).toHaveCount(0);
  await expect(inspector.getByRole('heading', { name: 'Join conditions' })).toBeHidden();
  await inspector.getByText('Details', { exact: true }).click();
  await expect(inspector.getByText('o.customer_id = c.id', { exact: true })).toBeVisible();
  await inspector.getByRole('button', { name: 'Trace dependencies' }).click();
  await expect(graph.getByText('Tracing dependencies of FINAL OUTPUT')).toBeVisible();
});

test('explains row impact on metrics and clears it when only sort order changes', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/app');
  await page.getByRole('button', { name: 'Compare', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Compare SQL versions' });
  const run = dialog.getByRole('button', { name: 'Compare versions' });
  const impact = dialog.getByRole('region', { name: 'Potential row impact' });
  const baseline = "WITH sales AS (SELECT amount FROM orders WHERE status = 'paid') SELECT SUM(amount) AS revenue FROM sales";
  await dialog.getByLabel('Baseline SQL').fill(baseline);
  await dialog.getByLabel('New SQL').fill(baseline.replace('paid', 'shipped'));
  await run.click();
  await expect(impact.getByText('revenue', { exact: true })).toBeVisible();
  await expect(impact.getByText('SUM(amount)', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('group', { name: 'Dependency path' })).toHaveText('sales→FINAL OUTPUT');
  await expect(dialog.getByText(/Different rows may pass/)).toBeVisible();
  await expect(dialog.getByRole('heading', { name: /Affected output columns/ })).toHaveCount(0);

  await dialog.getByLabel('New SQL').fill(baseline + ' ORDER BY revenue');
  await expect(impact).toHaveCount(0);
  await run.click();
  await expect(dialog.getByText(/The sort order changed/)).toBeVisible();
  await expect(impact).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await dialog.getByLabel('New SQL').fill(baseline + ' ORDER BY revenue LIMIT 10');
  await run.click();
  await expect(impact).toBeVisible();
  await expect(dialog.getByText('LIMIT 10', { exact: true })).toBeVisible();
  expect(await dialog.locator('.comparison-dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('follows a script through a union and switches to row dependencies', async ({ page }) => {
  await page.goto('/app');
  const run = page.getByRole('button', { name: 'Visualize', exact: true });
  await expect(run).toBeEnabled();
  await page.getByRole('textbox', { name: 'SQL editor' }).fill(`
    CREATE TEMP TABLE paid AS SELECT amount FROM orders WHERE active = true;
    CREATE VIEW revenue AS SELECT amount AS total FROM paid UNION ALL SELECT fee FROM refunds;
  `);
  await run.click();
  const graph = page.getByRole('region', { name: 'SQL lineage graph' });
  await graph.getByRole('button', { name: /TARGET VIEW · revenue/ }).click();
  const inspector = page.getByRole('complementary', { name: 'Node inspector' });
  await inspector.getByRole('button', { name: 'total', exact: true }).click();
  await expect(inspector.getByText('orders.amount', { exact: true })).toBeVisible();
  await expect(inspector.getByText('refunds.fee', { exact: true })).toBeVisible();
  await expect(inspector.getByText('orders.active', { exact: true })).toBeVisible();
  const all = inspector.getByRole('button', { name: 'All dependencies' });
  await all.click();
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await graph.getByText('Lineage analysis', { exact: true }).click();
  await expect(graph.getByText(/projections resolved/)).toBeVisible();
});

test('compares saved versions and preserves the draft across restore and reload', async ({ page }) => {
  await page.goto('/app');
  const editor = page.getByRole('textbox', { name: 'SQL editor' });
  const history = page.getByRole('button', { name: 'History', exact: true });
  const dialog = page.getByRole('dialog');
  const first = 'SELECT amount FROM orders';
  const second = 'SELECT fee FROM refunds';
  await expect(history).toBeEnabled();
  await editor.fill(first);
  await page.getByRole('button', { name: 'Visualize', exact: true }).click();
  await page.getByRole('button', { name: 'Visualize', exact: true }).click();
  await editor.fill(second);
  await editor.press('Control+s');
  await dialog.getByLabel('Version note (optional)').fill('Use refund fees');
  await dialog.getByRole('button', { name: 'Save version', exact: true }).click();
  await history.click();
  await expect(dialog).toContainText('2 versions');
  await dialog.getByRole('button', { name: /^v1\b/ }).click();
  await dialog.getByRole('combobox').selectOption('2');
  await dialog.getByRole('button', { name: 'Compare versions' }).click();
  await dialog.getByRole('button', { name: 'SQL diff' }).click();
  await expect(dialog.getByLabel('SQL diff', { exact: true })).toContainText('1 added');
  await dialog.getByRole('button', { name: 'Graph diff' }).click();
  await expect(dialog.getByRole('button', { name: /Removed.*orders/i }).first()).toBeVisible();
  await dialog.getByRole('button', { name: 'Close SQL comparison' }).click();
  await editor.fill('SELECT id FROM draft');
  await history.click();
  await dialog.getByRole('button', { name: /^v1\b/ }).click();
  page.once('dialog', prompt => prompt.accept());
  await dialog.getByRole('button', { name: 'Restore v1' }).click();
  await expect(editor).toHaveText(first);
  await page.reload();
  await expect(editor).toHaveText(first);
  await history.click();
  await expect(dialog).toContainText('4 versions');
  await expect(dialog).toContainText('Draft before restore');
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Backup with history' }).click();
  const file = await download;
  await page.keyboard.press('Escape');
  await page.locator('input[accept*=".sql"]').setInputFiles({
    name: file.suggestedFilename(), mimeType: 'application/json', buffer: await readFile(await file.path()),
  });
  await expect(page.getByRole('button', { name: /current query Imported query/i })).toBeVisible();
  await history.click();
  await expect(dialog).toContainText('4 versions');
});

test('rejects a stale restore in a second tab and keeps the newer draft', async ({ page, context }) => {
  await page.goto('/app');
  const editor = page.getByRole('textbox', { name: 'SQL editor' });
  await expect(page.getByRole('button', { name: 'History', exact: true })).toBeEnabled();
  await editor.fill('SELECT id FROM orders');
  await page.getByRole('button', { name: 'Visualize', exact: true }).click();
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();
  const stale = await context.newPage();
  await stale.goto('/app');
  await stale.getByRole('button', { name: 'History', exact: true }).click();
  const restore = stale.getByRole('button', { name: 'Restore v1' });
  await expect(restore).toBeVisible();
  await page.bringToFront();
  await editor.fill('SELECT changed FROM orders');
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();
  stale.once('dialog', dialog => dialog.accept());
  await restore.click();
  await expect(stale.getByRole('dialog').getByRole('alert')).toContainText('Another tab');
  await stale.close();
  await page.reload();
  await expect(editor).toHaveText('SELECT changed FROM orders');
});

test('keeps text comparison available for unfinished drafts on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app');
  await page.getByRole('button', { name: 'Show SQL editor' }).click();
  const editor = page.getByRole('textbox', { name: 'SQL editor' });
  await editor.fill('SELECT amount FROM invoices');
  await page.getByRole('button', { name: 'Save version', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Save version', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await editor.click();
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText('SELECT FROM invoices');
  await expect(editor).toHaveText('SELECT FROM invoices');
  await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await dialog.getByRole('button', { name: 'Compare versions' }).click();
  await expect(dialog.getByRole('region', { name: 'SQL diff' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Graph diff' })).toBeDisabled();
});
