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
  assert.deepEqual(result, { nodes: [], relationships: [], filters: [], rowChanges: [], potentialOutputs: [], outputColumns: [], affectedOutputs: [] });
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

test('separates potential aggregate impact from direct expression changes', () => {
  const baseline = "SELECT SUM(amount) AS revenue, COUNT(*) AS n FROM orders WHERE status = 'paid'";
  const result = compare(baseline, baseline.replace('paid', 'shipped'));
  assert.deepEqual(result.potentialOutputs, [
    { label: 'revenue', expression: 'SUM(amount)' },
    { label: 'n', expression: 'COUNT(*)' },
  ]);
  assert.deepEqual(result.outputColumns, []);
  assert.deepEqual(result.affectedOutputs, []);
  assert.equal(result.filters[0].impact.kind, 'rows');
  assert.deepEqual(result.filters[0].impact.path, ['FINAL OUTPUT']);
  assert.deepEqual(compare(baseline, baseline.replace('SUM', 'AVG')).potentialOutputs, []);
});

test('traces row changes through subqueries and CTEs, ignoring unused branches', () => {
  const baseline = `WITH unused AS (SELECT id FROM users WHERE active),
    recent AS (SELECT amount FROM (SELECT amount FROM orders WHERE amount > 5) AS o),
    metrics AS (SELECT SUM(amount) AS total FROM recent)
    SELECT total FROM metrics`;
  const unused = compare(baseline, baseline.replace('active', 'enabled'));
  assert.equal(unused.filters.length, 1);
  assert.equal(unused.filters[0].impact, undefined);
  assert.deepEqual(unused.potentialOutputs, []);
  const result = compare(baseline, baseline.replace(' > 5', ' > 9'));
  assert.deepEqual(result.filters[0].impact.path, ['o (subquery)', 'recent', 'metrics', 'FINAL OUTPUT']);
  assert.deepEqual(result.potentialOutputs.map(({ label }) => label), ['total']);
});

test('reports join type, predicate, addition and removal as potential changes to rows', () => {
  const base = 'SELECT SUM(o.amount) AS revenue FROM orders o';
  const joined = base + ' LEFT JOIN customers c ON o.user_id = c.id';
  for (const revised of [joined.replace('LEFT', 'INNER'), joined.replace('c.id', 'c.parent_id'), base]) {
    const result = compare(joined, revised);
    assert.equal(result.relationships[0].impact.kind, 'rows');
    assert.deepEqual(result.potentialOutputs.map(({ label }) => label), ['revenue']);
  }
  assert.equal(compare(base, joined).potentialOutputs.length, 1);
});

test('shows grouping, deduplication, filters and limits without repeating outputs', () => {
  const baseline = 'SELECT id, SUM(amount) AS total FROM sales GROUP BY id HAVING SUM(amount) > 0 ORDER BY total LIMIT 5 OFFSET 2';
  const revised = 'SELECT DISTINCT id, SUM(amount) AS total FROM sales GROUP BY id, region HAVING SUM(amount) > 10 ORDER BY id LIMIT 10 OFFSET 4';
  const result = compare(baseline, revised);
  assert.equal(result.filters[0].after, 'HAVING SUM(amount) > 10');
  assert.deepEqual(result.rowChanges.map(({ after }) => after), ['DISTINCT', 'GROUP BY id, region', 'LIMIT 10', 'OFFSET 4', 'ORDER BY id']);
  assert.ok(result.rowChanges.every(({ impact }) => impact.kind === 'rows'));
  assert.deepEqual(result.potentialOutputs.map(({ label }) => label), ['id', 'total']);
  assert.deepEqual(result.outputColumns, []);
});

test('distinguishes sorting from selecting a different subset', () => {
  const baseline = 'SELECT id FROM orders ORDER BY created_at';
  const revised = baseline + ' DESC';
  const sorted = compare(baseline, revised);
  assert.equal(sorted.rowChanges[0].impact.kind, 'order');
  assert.deepEqual(sorted.potentialOutputs, []);
  for (const suffix of [' LIMIT 5', ' OFFSET 5', ' FETCH FIRST 5 ROWS ONLY']) {
    assert.equal(compare(baseline + suffix, revised + suffix).rowChanges[0].impact.kind, 'rows');
  }
  const nested = 'SELECT id FROM (' + baseline + ') o LIMIT 5';
  assert.deepEqual(compare(nested, nested.replace(baseline, revised)).potentialOutputs, []);
});

test('tracks set operators and branch filters separately without confusing modifiers or quoted text', () => {
  const base = "SELECT id FROM a WHERE note = 'UNION ALL' UNION ALL SELECT id FROM b WHERE active";
  const result = compare(base, base.replace('ALL SELECT', 'SELECT').replace('active', 'enabled'));
  assert.equal(result.rowChanges.length, 1);
  assert.equal(result.rowChanges[0].before, 'UNION ALL');
  assert.equal(result.rowChanges[0].after, 'UNION');
  assert.equal(result.filters[0].detail, 'Branch 2');
  assert.equal(result.potentialOutputs[0].label, 'id');
  const wildcard = 'SELECT * EXCEPT (secret) FROM orders';
  assert.deepEqual(compare(wildcard, wildcard.replace('secret', 'id')).rowChanges, []);
  const formatted = "SELECT DISTINCT id FROM orders GROUP BY id ORDER BY id LIMIT 5";
  const same = "select /* LIMIT 2 */ distinct ID from ORDERS group /* JOIN */ by ID order by id limit 5;";
  assert.deepEqual(compare(formatted, same).potentialOutputs, []);
});

test('isolates inline window changes from final ordering and row selection', () => {
  const sql = 'SELECT id, ROW_NUMBER() OVER (PARTITION BY region ORDER BY created_at) AS rn FROM orders ORDER BY id';
  const result = compare(sql, sql.replace('region', 'country'));
  assert.deepEqual(result.outputColumns.map(({ label, detail }) => [label, detail]), [['rn', 'Window definition changed']]);
  assert.deepEqual(result.rowChanges, []);
  assert.deepEqual(result.potentialOutputs, []);
  const qualified = sql.replace('FROM orders', 'FROM orders QUALIFY rn = 1');
  const filtered = compare(qualified, qualified.replace('rn = 1', 'rn <= 2'));
  assert.equal(filtered.filters[0].after, 'QUALIFY rn <= 2');
  assert.equal(filtered.potentialOutputs.length, 2);
});

test('resolves referenced named windows through intermediate projections', () => {
  const sql = `WITH ranked AS (
    SELECT id, ROW_NUMBER() OVER w AS rn, RANK() OVER v AS r FROM orders
    WINDOW w AS (PARTITION BY region ORDER BY created_at), v AS (ORDER BY amount)
  ) SELECT id, rn, r FROM ranked`;
  const result = compare(sql, sql.replace('region', 'country'));
  assert.deepEqual(result.affectedOutputs.map(({ label }) => label), ['rn']);
  const change = result.affectedOutputs[0].changes[0];
  assert.equal(change.windowChanged, true);
  assert.match(change.after, /PARTITION BY country/);
  assert.deepEqual(change.path, ['ranked.rn', 'FINAL OUTPUT.rn']);
  assert.deepEqual(result.potentialOutputs, []);
});

test('uses the revised schema-expanded output list and keeps duplicate aliases', () => {
  const sql = 'SELECT * FROM orders';
  const { comparison } = compareSqlVersions(sql, sql + ' WHERE active', {orders: ['id', 'amount']});
  assert.deepEqual(comparison.potentialOutputs.map(({ label }) => label), ['id', 'amount']);
  const duplicate = 'SELECT a AS x, b AS x FROM t WHERE a > 0';
  assert.deepEqual(compare(duplicate, duplicate.replace('> 0', '> 1')).potentialOutputs.map(({ label }) => label), ['x', 'x']);
});

test('recognizes changed window inputs to unchanged QUALIFY and limited ORDER BY clauses', () => {
  const base = 'SELECT id, ROW_NUMBER() OVER (PARTITION BY region ORDER BY t) AS rn FROM orders';
  const qualified = base + ' QUALIFY rn = 1';
  const result = compare(qualified, qualified.replace('region', 'country'));
  assert.deepEqual(result.potentialOutputs.map(({ label }) => label), ['id', 'rn']);
  assert.match(result.filters[0].before, /PARTITION BY region/);
  assert.match(result.filters[0].after, /PARTITION BY country/);
  const limited = base + ' ORDER BY rn LIMIT 3';
  assert.equal(compare(limited, limited.replace('region', 'country')).potentialOutputs.length, 2);
  const unrelated = base + " QUALIFY RANK() OVER (ORDER BY t) = 1 AND note = 'rn'";
  assert.deepEqual(compare(unrelated, unrelated.replace('region', 'country')).potentialOutputs, []);
});

test('moving a right-side LEFT JOIN predicate into WHERE can remove unmatched rows', () => {
  const sql = 'SELECT o.id, c.name FROM orders o LEFT JOIN customers c ON c.id=o.customer_id AND c.active';
  const result = compare(sql, sql.replace('AND c.active', 'WHERE c.active'));
  assert.equal(result.relationships[0].after, 'LEFT JOIN\nON c.id=o.customer_id');
  assert.match(result.relationships[0].impact.reason, /unmatched left/i);
  assert.equal(result.filters[0].after, 'WHERE c.active');
  assert.deepEqual(result.potentialOutputs.map(c => c.label), ['id', 'name']);
  assert.deepEqual(result.affectedOutputs, []);
});

test('compares branch values separately from set membership and duplicate elimination', () => {
  const sql = 'SELECT id, cost FROM sales UNION ALL SELECT id, price FROM refunds';
  const union = compare(sql, sql.replace('price', 'amount'));
  assert.deepEqual(union.affectedOutputs.map(c => c.label), ['cost']);
  assert.deepEqual(union.potentialOutputs, []);
  for (const op of ['EXCEPT', 'EXCEPT ALL', 'INTERSECT', 'INTERSECT ALL', 'UNION', 'UNION DISTINCT']) {
    const before = sql.replace('UNION ALL', op);
    const result = compare(before, before.replace('price', 'amount'));
    assert.deepEqual(result.potentialOutputs.map(c => c.label), ['id', 'cost'], op);
    assert.match(result.rowChanges[0].before, /price/);
    assert.match(result.rowChanges[0].after, /amount/);
    assert.deepEqual(result.affectedOutputs.map(c => c.label), op.startsWith('UNION') ? ['cost'] : []);
    assert.deepEqual(compare(before, before.replace('price', 'PRICE /* unchanged */')).rowChanges, []);
  }
});

test('tracks unchanged filters through renamed ranking columns without including unrelated expressions', () => {
  const sql = `WITH ranked AS (SELECT id, amount, ROW_NUMBER() OVER w AS rn FROM orders
    WINDOW w AS (PARTITION BY region ORDER BY placed_at)),
    chosen AS (SELECT id, amount, rn AS pos FROM ranked)
    SELECT id, amount FROM chosen WHERE pos = 1`;
  const change = compare(sql, sql.replace('placed_at', 'shipped_at'));
  assert.deepEqual(change.potentialOutputs.map(c => c.label), ['id', 'amount']);
  assert.match(change.filters[0].before, /placed_at/);
  assert.match(change.filters[0].after, /shipped_at/);
  assert.deepEqual(change.affectedOutputs, []);
  assert.deepEqual(compare(sql, sql.replace('id, amount', 'id, fee AS amount')).potentialOutputs, []);
  const unfiltered = sql.replace(' WHERE pos = 1', '');
  assert.deepEqual(compare(unfiltered, unfiltered.replace('placed_at', 'shipped_at')).potentialOutputs, []);
});

test('tracks changes to upstream sort inputs only when ranking selects rows', () => {
  const sql = `WITH src AS (SELECT id, created_at AS ts, amount FROM orders),
    ranked AS (SELECT id, amount, ROW_NUMBER() OVER (ORDER BY ts) AS rn FROM src)
    SELECT id FROM ranked WHERE rn = 1`;
  const result = compare(sql, sql.replace('created_at', 'paid_at'));
  assert.deepEqual(result.potentialOutputs.map(c => c.label), ['id']);
  assert.match(result.filters[0].after, /paid_at/);
  assert.deepEqual(compare(sql, sql.replace('amount FROM orders', 'tax AS amount FROM orders')).filters, []);
});

test('ignores positional branch alias changes and unused membership tests', () => {
  const sql = 'SELECT id FROM sales EXCEPT SELECT customer_id AS k FROM banned';
  assert.deepEqual(compare(sql, sql.replace('AS k', 'AS tmp')).rowChanges, []);
  const unused = 'WITH unused AS (' + sql + ') SELECT id FROM orders';
  assert.deepEqual(compare(unused, unused.replace('customer_id', 'account_id')).potentialOutputs, []);
});

test('detects shifted wildcard grouping and limited ordering with unchanged SQL', () => {
  const sql = 'SELECT * FROM sales GROUP BY 1, 2, 3 ORDER BY 3 LIMIT 1';
  const { comparison } = compareSqlVersions(sql, sql, {sales: ['id','region','cost','tax']},
    'postgresql', {sales: ['id','cost','tax']});
  assert.deepEqual(comparison.rowChanges.map(c => c.label.split(' · ').at(-1)), ['GROUP BY','ORDER BY']);
  const order = comparison.rowChanges[1];
  assert.match(order.before, /sales.tax/);
  assert.match(order.after, /sales.cost/);
  assert.equal(order.impact.kind, 'rows');
});

test('tracks positional UNION ALL changes and reports missing wildcard schemas on either side', () => {
  const sql = 'SELECT * FROM sales UNION ALL SELECT * FROM credits';
  const before = { sales: ['id','cost'], credits: ['id','fee'] };
  const after = { ...before, credits: ['fee','id'] };
  const full = compareSqlVersions(sql, sql, after, 'postgresql', before);
  assert.deepEqual(full.comparison.affectedOutputs.map(c => c.label), ['id','cost']);
  assert.deepEqual(full.comparison.potentialOutputs, []);
  for (const schemas of [[before, {sales: ['id','cost']}], [{sales: ['id','cost']}, after]]) {
    const result = compareSqlVersions(sql, sql, schemas[1], 'postgresql', schemas[0]);
    assert.deepEqual(result.missingSchemas, ['credits']);
    assert.deepEqual(result.comparison.affectedOutputs, []);
  }
  const qualified = 'SELECT s.* FROM sales s JOIN credits c ON s.id=c.id';
  assert.deepEqual(compareSqlVersions(qualified, qualified, { sales: ['id'] }).missingSchemas, []);
});

test('explains join repetition for SUM and separates row impact from changed formulas', () => {
  const sql = 'SELECT SUM(o.amount) AS revenue, COUNT(*) AS n, COUNT(p.id) AS matched FROM orders o LEFT JOIN payments p ON o.id=p.order_id';
  const result = compare(sql, sql + ' AND p.settled');
  assert.match(result.relationships[0].impact.reason, /repeat.*SUM/);
  assert.deepEqual(result.potentialOutputs.map(c => c.label), ['revenue', 'n', 'matched']);
  assert.deepEqual(result.affectedOutputs, []);
  assert.deepEqual(result.outputColumns, []);
  assert.doesNotMatch(compare(sql.replace('SUM(o.amount)', 'SUM(DISTINCT o.amount)'),
    sql.replace('SUM(o.amount)', 'SUM(DISTINCT o.amount)') + ' AND p.settled').relationships[0].impact.reason, /repeat.*SUM/);
});

test('changing a distinct key in a CTE affects the unique count independently of COUNT(*)', () => {
  const sql = 'WITH base AS (SELECT customer_id AS k FROM orders) SELECT COUNT(DISTINCT k) AS customers, COUNT(*) AS n FROM base';
  const result = compare(sql, sql.replace('customer_id', 'billing_id'));
  assert.deepEqual(result.affectedOutputs.map(c => c.label), ['customers']);
  assert.deepEqual(result.potentialOutputs, []);
});
