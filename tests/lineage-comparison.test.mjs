import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareSqlVersions } from '../app/lib/lineage-comparison.ts';

test('uses the selected dialect when tracing both sides of a comparison', () => {
  const baseline = 'WITH c AS (SELECT grain, date_a AS month FROM orders) SELECT DATE_TRUNC(grain, month) AS bucket FROM c';
  const revised = baseline.replace('date_a', 'date_b');
  const postgres = compareSqlVersions(baseline, revised, {}, 'postgresql');
  const bigquery = compareSqlVersions(baseline, revised, {}, 'bigquery');
  assert.deepEqual(postgres.comparison.affectedOutputs.map(({ label }) => label), ['bucket']);
  assert.deepEqual(bigquery.comparison.affectedOutputs, []);
});

function compare(baselineSql, nextSql) {
  const result = compareSqlVersions(baselineSql, nextSql);
  assert.deepEqual(result.baselineErrors, []);
  assert.deepEqual(result.nextErrors, []);
  return result.comparison;
}

test('ignores comments, unquoted casing, and whitespace around SQL tokens', () => {
  const result = compare(
    "SELECT a.id FROM orders a LEFT JOIN refunds b ON a.id=b.id WHERE a.status='OPEN'",
    "select A.ID from ORDERS A /* join note */ left join REFUNDS B on A.ID = B.ID where A.STATUS = 'OPEN';",
  );
  assert.deepEqual(result, { nodes: [], relationships: [], filters: [], outputColumns: [], affectedOutputs: [] });
});

test('preserves case, repeated spaces, and escaped quotes inside filter literals', () => {
  const before = "WHERE status = 'OPEN' AND note = 'It''s  paid'";
  const after = "WHERE status = 'open' AND note = 'It''s paid'";
  const result = compare('SELECT id FROM orders ' + before, 'SELECT id FROM orders ' + after);
  assert.equal(result.nodes[0].type, 'modified');
  assert.deepEqual(result.filters.map(({ label, type, before, after }) => ({ label, type, before, after })), [
    { label: 'FINAL OUTPUT · WHERE', type: 'modified', before, after },
  ]);
});

test('preserves dollar-quoted filter values and keeps nested filters in their scopes', () => {
  const before = 'WITH paid AS (SELECT id FROM orders WHERE status = $state$OPEN -- note$state$) SELECT id FROM paid';
  const result = compare(before, before.replace('OPEN', 'open'));
  assert.equal(result.filters.length, 1);
  assert.equal(result.filters[0].label, 'paid · WHERE');
  assert.equal(result.filters[0].after, 'WHERE status = $state$open -- note$state$');
});

test('shows full join predicates and join type, including SQL keywords inside strings', () => {
  const before = "SELECT o.id FROM orders o LEFT OUTER JOIN refunds r ON COALESCE(r.memo, 'where') = 'JOIN' AND o.id = r.id WHERE o.active = true";
  const after = before.replace('LEFT OUTER JOIN', 'JOIN').replace("'JOIN'", "'join'");
  const { filters, relationships } = compare(before, after);
  assert.deepEqual(filters, []);
  assert.equal(relationships.length, 1);
  assert.equal(relationships[0].before, "LEFT JOIN\nON COALESCE(r.memo, 'where') = 'JOIN' AND o.id = r.id");
  assert.equal(relationships[0].after, "INNER JOIN\nON COALESCE(r.memo, 'where') = 'join' AND o.id = r.id");
});

test('keeps predicates for repeated joins and accepts an unaliased dbt join', () => {
  const before = `SELECT o.id FROM orders o JOIN {{ ref('refunds') }} USING (id)
                 LEFT JOIN {{ ref('refunds') }} r ON o.id = r.order_id`;
  const after = before.replace('LEFT JOIN', 'RIGHT JOIN');
  const { relationships } = compare(before, after);
  assert.equal(relationships.length, 1);
  assert.equal(relationships[0].before, 'INNER JOIN\nUSING (id)\n\nLEFT JOIN\nON o.id = r.order_id');
  assert.equal(relationships[0].after, 'INNER JOIN\nUSING (id)\n\nRIGHT JOIN\nON o.id = r.order_id');
});

test('shows changed output expressions and casts without adding data type labels', () => {
  const result = compare(
    "SELECT amount - discount AS net, CAST(id AS INT) AS order_id, 'OPEN' AS state FROM orders",
    "SELECT amount - tax as NET, CAST(id AS BIGINT) AS order_id, 'open' AS state FROM orders",
  );
  assert.deepEqual(result.outputColumns.map(({ type, before, after, detail }) => ({ type, before, after, detail })), [
    { type: 'modified', before: 'amount - discount', after: 'amount - tax', detail: undefined },
    { type: 'modified', before: 'CAST(id AS INT)', after: 'CAST(id AS BIGINT)', detail: undefined },
    { type: 'modified', before: "'OPEN'", after: "'open'", detail: undefined },
  ]);
});

test('compares duplicate output aliases independently', () => {
  const { outputColumns } = compare('SELECT 1 AS total, 2 AS total', 'SELECT 3 AS total, 4 AS total');
  assert.deepEqual(outputColumns.map(({ before, after }) => [before, after]), [['1', '3'], ['2', '4']]);
  assert.notEqual(outputColumns[0].id, outputColumns[1].id);
});

test('shows an added HAVING filter and a removed WHERE filter', () => {
  const { filters } = compare(
    'SELECT id, COUNT(*) AS total FROM orders WHERE active GROUP BY id',
    'SELECT id, COUNT(*) AS total FROM orders GROUP BY id HAVING COUNT(*) > 1 ORDER BY id',
  );
  assert.deepEqual(filters.map(({ type, before, after }) => [type, before, after]), [
    ['added', undefined, 'HAVING COUNT(*) > 1'],
    ['removed', 'WHERE active', undefined],
  ]);
});

test('validates both sides independently and withholds the comparison until both pass', () => {
  const result = compareSqlVersions('SELECT FROM orders', 'SELECT a.id FROM a JOIN b');
  assert.match(result.baselineErrors[0], /SELECT requires an output expression/);
  assert.match(result.nextErrors[0], /JOIN requires an ON or USING clause/);
  assert.equal(result.comparison, null);

  const withEmpty = compareSqlVersions('', 'SELECT id FROM orders');
  assert.match(withEmpty.baselineErrors[0], /cannot be empty/);
  assert.deepEqual(withEmpty.nextErrors, []);
  assert.equal(withEmpty.comparison, null);
});

test('reports the upstream expression and path for only the output column it feeds', () => {
  const baseline = `WITH metric AS (SELECT id, amount * 2 AS revenue FROM orders),
    rollup AS (SELECT id, revenue FROM metric) SELECT id, revenue FROM rollup`;
  const result = compare(baseline, baseline.replace('* 2', '* 3'));
  assert.deepEqual(result.outputColumns, []);
  assert.deepEqual(result.affectedOutputs.map(({ label }) => label), ['revenue']);
  assert.deepEqual(result.affectedOutputs[0].changes.map(({ path, before, after }) => ({ path, before, after })), [{
    path: ['metric.revenue', 'rollup.revenue', 'FINAL OUTPUT.revenue'], before: 'amount * 2', after: 'amount * 3',
  }]);
});

test('reports changes in resolved source bindings even if the projection stays the same', () => {
  const baseline = 'WITH metrics AS (SELECT id FROM "Orders") SELECT id FROM metrics';
  const { affectedOutputs } = compare(baseline, baseline.replace('"Orders"', '"orders"'));
  const [{ path, before, after }] = affectedOutputs[0].changes;
  assert.deepEqual(path, ['metrics.id', 'FINAL OUTPUT.id']);
  assert.equal(before, 'Orders.id');
  assert.equal(after, 'orders.id');
});

test('reports a changed projected input when the final expression stays the same', () => {
  const baseline = 'WITH old_orders AS (SELECT id FROM archive) SELECT id FROM old_orders';
  const revision = 'WITH active_orders AS (SELECT id FROM orders) SELECT id FROM active_orders';
  const { affectedOutputs } = compare(baseline, revision);
  const [{ path, before, after }] = affectedOutputs[0].changes;
  assert.deepEqual(path, ['FINAL OUTPUT.id']);
  assert.equal(before, 'old_orders.id');
  assert.equal(after, 'active_orders.id');
});
