import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getImpactSourceColumns, traceColumn, traceColumnImpact } from '../app/lib/column-lineage.ts';
import { applyRelationSchema, parseRelationSchema } from '../app/lib/relation-schema.ts';
import { parseSql } from '../app/lib/sql-parser.ts';

const outputId = 'FINAL OUTPUT';

test('traces downstream across branches without including unrelated columns or edges', () => {
  const result = parseSql(`
    WITH net AS (SELECT amount - discount AS net_amount FROM orders),
         gross AS (SELECT AMOUNT AS gross_amount FROM orders),
         fees AS (SELECT fee AS fee_amount FROM orders)
    SELECT net_amount AS revenue, gross_amount AS revenue, fee_amount
    FROM net CROSS JOIN gross CROSS JOIN fees
  `);
  const source = getImpactSourceColumns(result, 'orders').find(({ name }) => name.toLowerCase() === 'amount');
  const impact = traceColumnImpact(result, 'orders', source.key);
  assert.deepEqual(impact.affected.map(({ nodeId, index, column }) => [nodeId, index, column]), [
    ['net', 0, 'net_amount'],
    ['gross', 0, 'gross_amount'],
    [outputId, 0, 'revenue'],
    [outputId, 1, 'revenue'],
  ]);
  assert.equal(impact.hasUnresolved, false);
  assert.deepEqual(result.edges.filter(({ id }) => impact.edgeIds.has(id)).map(({ from, to }) => [from, to]), [
    ['orders', 'net'], ['orders', 'gross'], ['net', outputId], ['gross', outputId],
  ]);
  assert.deepEqual(traceColumnImpact(result, 'net', 0).affected.map(({ nodeId, index }) => [nodeId, index]), [[outputId, 0]]);
});

test('keeps confirmed source impact and flags ambiguous downstream expressions', () => {
  const parsed = parseSql(`
    WITH intermediate AS (SELECT o.id, amount AS net FROM orders o CROSS JOIN fees f)
    SELECT id, net FROM intermediate
  `);
  const unqualified = applyRelationSchema(parsed, { orders: ['id', 'amount', 'unused'] });
  assert.deepEqual(getImpactSourceColumns(unqualified, 'orders').map(({ name }) => name), ['id', 'amount', 'unused']);
  assert.deepEqual(traceColumnImpact(unqualified, 'orders', 'id').affected.map(({ column }) => column), ['id', 'id']);
  assert.deepEqual(traceColumnImpact(unqualified, 'orders', 'amount').affected, []);
  assert.equal(traceColumnImpact(unqualified, 'orders', 'amount').hasUnresolved, true);

  const resolved = applyRelationSchema(parsed, { orders: ['id', 'amount', 'unused'], fees: ['fee'] });
  assert.deepEqual(traceColumnImpact(resolved, 'orders', 'amount').affected.map(({ column }) => column), ['net', 'net']);
  assert.deepEqual(traceColumnImpact(resolved, 'orders', 'unused').affected, []);
  assert.equal(traceColumnImpact(resolved, 'orders', 'amount').hasUnresolved, false);
});

test('traces schema-expanded dbt source columns and keeps case-sensitive names separate', () => {
  const result = applyRelationSchema(parseSql(`
    WITH expanded AS (SELECT o.* FROM {{ ref('orders') }} o)
    SELECT "Amount" AS gross, "amount" AS net FROM expanded
  `), { orders: ['Amount', 'amount'] });
  const impact = traceColumnImpact(result, 'orders', 'Amount');
  assert.deepEqual(impact.affected.map(({ column }) => column), ['Amount', 'gross']);
  assert.equal(impact.hasUnresolved, false);
});

test('traces aliased expressions through CTEs and highlights only their graph edges', () => {
  const result = parseSql(`
    WITH amounts AS (
      SELECT id, gross_amount, discount FROM orders
    ),
    total AS (
      SELECT id, gross_amount - discount AS net FROM amounts
    )
    SELECT t.net AS net_revenue
    FROM total t JOIN customers c ON t.id = c.order_id
  `);
  const trace = traceColumn(result, outputId, 0);

  assert.equal(trace.name, 'net_revenue');
  assert.deepEqual(trace.sources, [
    { relation: 'orders', column: 'gross_amount' },
    { relation: 'orders', column: 'discount' },
  ]);
  assert.deepEqual([...trace.columnsByNode.get('amounts')], ['gross_amount', 'discount']);
  assert.deepEqual([...trace.columnsByNode.get('total')], ['net']);
  assert.deepEqual(result.edges.filter(({ id }) => trace.edgeIds.has(id)).map(({ from, to }) => [from, to]), [
    ['orders', 'amounts'],
    ['amounts', 'total'],
    ['total', outputId],
  ]);
  assert.deepEqual(trace.unresolved, []);
});

test('resolves projection names through a subquery and a CTE column list', () => {
  const result = parseSql(`
    WITH amounts (net_amount) AS (SELECT q.net FROM(SELECT amount net FROM orders) q)
    SELECT a.net_amount FROM amounts a
  `);
  const trace = traceColumn(result, outputId, 0);
  assert.deepEqual(trace.sources, [{ relation: 'orders', column: 'amount' }]);
  assert.deepEqual([...trace.columnsByNode.get('__subquery_0')], ['net']);
  assert.deepEqual([...trace.columnsByNode.get('amounts')], ['net_amount']);
  assert.deepEqual(trace.unresolved, []);
});

test('keeps confirmed sources and reports ambiguous unqualified inputs', () => {
  const result = parseSql('SELECT o.amount + discount AS net FROM orders o JOIN customers c ON o.id = c.order_id');
  const trace = traceColumn(result, outputId, 0);
  assert.deepEqual(trace.sources, [{ relation: 'orders', column: 'amount' }]);
  assert.match(trace.unresolved[0].reason, /more than one relation/);
  assert.equal(trace.columnsByNode.has('customers'), false);
});

test('reports wildcards and their limitations through upstream projections', () => {
  for (const [wildcard, issue] of [['o.*', /schema information/], ['o.* EXCEPT (email)', /explicit column list/]]) {
    const result = parseSql(`WITH raw AS (SELECT ${wildcard} FROM orders o) SELECT r.id FROM raw r`);
    for (const nodeId of ['raw', outputId]) {
      const trace = traceColumn(result, nodeId, 0);
      assert.deepEqual(trace.sources, []);
      assert.match(trace.unresolved[0].reason, issue);
    }
  }
});

test('reads cast and CASE inputs without treating SQL types, functions or literals as columns', () => {
  const result = parseSql(`
    SELECT CASE WHEN o.status = 'from fake' THEN CAST(o.amount AS DECIMAL(10, 2))
           ELSE COALESCE(o.fallback::double precision, 0) END AS total,
           42 AS constant, o.fallback::numeric converted, DATE '2026-01-01' effective
    FROM orders o
  `);
  assert.deepEqual(traceColumn(result, outputId, 0).sources, [
    { relation: 'orders', column: 'status' },
    { relation: 'orders', column: 'amount' },
    { relation: 'orders', column: 'fallback' },
  ]);
  assert.deepEqual(traceColumn(result, outputId, 0).unresolved, []);
  assert.deepEqual(traceColumn(result, outputId, 1).sources, []);
  assert.deepEqual(traceColumn(result, outputId, 1).unresolved, []);
  assert.equal(traceColumn(result, outputId, 2).name, 'converted');
  assert.deepEqual(traceColumn(result, outputId, 2).sources, [{ relation: 'orders', column: 'fallback' }]);
  assert.equal(traceColumn(result, outputId, 3).name, 'effective');
  assert.deepEqual(traceColumn(result, outputId, 3).sources, []);
});

test('keeps quoted aliases case-sensitive and duplicate output names selectable by position', () => {
  const result = parseSql(`
    WITH amounts AS (SELECT amount AS "Total", discount AS "total" FROM orders)
    SELECT a."Total" AS result, a."total" AS result FROM amounts a
  `);
  assert.deepEqual(traceColumn(result, outputId, 0).sources, [{ relation: 'orders', column: 'amount' }]);
  assert.deepEqual(traceColumn(result, outputId, 1).sources, [{ relation: 'orders', column: 'discount' }]);
});

test('traces date truncation inputs without treating date parts as source columns', () => {
  const result = parseSql(`
    SELECT DATE_TRUNC(COALESCE(order_date, created_at), MONTH) AS month_start,
           DATE_TRUNC(order_date, WEEK(MONDAY)) AS week_start,
           DATE_TRUNC('month', month) AS existing_month,
           TIMESTAMP_TRUNC(created_at, DAY, timezone) AS local_day
    FROM orders
  `);
  assert.deepEqual(result.nodes.find(({ id }) => id === 'orders').fields.map(({ name }) => name), [
    'order_date', 'created_at', 'month', 'timezone',
  ]);
  for (const [index, columns] of [['order_date', 'created_at'], ['order_date'], ['month'], ['created_at', 'timezone']].entries()) {
    const trace = traceColumn(result, outputId, index);
    assert.deepEqual(trace.sources, columns.map((column) => ({ relation: 'orders', column })));
    assert.deepEqual(trace.unresolved, []);
  }
});

test('interprets date parts and quoted values using the selected SQL dialect', () => {
  const sql = 'SELECT DATE_TRUNC(grain, month) AS bucket, "orders.literal" AS label FROM orders';
  const bigquery = parseSql(sql, 'bigquery');
  assert.deepEqual(traceColumn(bigquery, outputId, 0).sources, [{ relation: 'orders', column: 'grain' }]);
  assert.deepEqual(traceColumn(bigquery, outputId, 1).sources, []);
  assert.deepEqual(bigquery.nodes.find(({ id }) => id === 'orders').fields, [{ name: 'grain' }]);

  const postgresql = parseSql('SELECT DATE_TRUNC(grain, month) AS bucket, "label" FROM orders', 'postgresql');
  assert.deepEqual(traceColumn(postgresql, outputId, 0).sources.map(({ column }) => column), ['grain', 'month']);
  assert.deepEqual(traceColumn(postgresql, outputId, 1).sources, [{ relation: 'orders', column: 'label' }]);

  const snowflake = parseSql('SELECT DATEADD(month, duration, start_date) AS end_date, DATE_TRUNC(quarter, month) AS bucket FROM orders', 'snowflake');
  assert.deepEqual(traceColumn(snowflake, outputId, 0).sources.map(({ column }) => column), ['duration', 'start_date']);
  assert.deepEqual(traceColumn(snowflake, outputId, 1).sources.map(({ column }) => column), ['month']);
});

test('traces date arithmetic and interval functions in Redshift, Databricks and ClickHouse', () => {
  const examples = [
    ['redshift', 'SELECT DATEADD(m, billing_periods, created_at) AS result FROM orders', 'orders', ['billing_periods', 'created_at']],
    ['databricks', 'SELECT TIMESTAMPDIFF(MINUTE, `created at`, `closed at`) AS result FROM `service`.`tickets`',
      'service.tickets', ['created at', 'closed at']],
    ['clickhouse', 'SELECT toStartOfInterval(event_at, INTERVAL 15 MINUTE) AS result FROM events', 'events', ['event_at']],
  ];
  for (const [dialect, sql, relation, columns] of examples) {
    const result = parseSql(sql, dialect);
    const trace = traceColumn(result, outputId, 0);
    assert.deepEqual(trace.sources, columns.map((column) => ({ relation, column })), dialect);
    assert.deepEqual(trace.unresolved, [], dialect);
    assert.deepEqual(result.nodes.find(({ id }) => id === relation).fields.map(({ name }) => name), columns, dialect);
  }

  const unsupported = traceColumn(parseSql('SELECT event_at + INTERVAL duration MINUTE AS result FROM events', 'clickhouse'), outputId, 0);
  assert.deepEqual(unsupported.sources, []);
  assert.equal(unsupported.unresolved.length, 1);
});

test('distinguishes a dbt model from a CTE with the same name', () => {
  const result = parseSql(`WITH orders AS (SELECT amount FROM {{ ref('orders') }}) SELECT amount FROM orders`);
  const trace = traceColumn(result, outputId, 0);
  assert.equal(result.recursiveCount, 0);
  assert.deepEqual(trace.sources, [{ relation: 'orders', column: 'amount' }]);
  assert.deepEqual(trace.unresolved, []);
  assert.equal(trace.columnsByNode.size, 3);
});

test('keeps comma-join ambiguity and resolves independent union branches', () => {
  const commaJoin = traceColumn(parseSql('SELECT id FROM orders, refunds'), outputId, 0);
  assert.deepEqual(commaJoin.sources, []);
  assert.match(commaJoin.unresolved[0].reason, /more than one relation/);

  const unknownRelation = traceColumn(parseSql('SELECT id FROM orders, unknown_function(orders.tags) tag'), outputId, 0);
  assert.deepEqual(unknownRelation.sources, []);
  assert.match(unknownRelation.unresolved[0].reason, /relation.*could not identify/);

  const union = traceColumn(parseSql('SELECT id FROM orders UNION ALL SELECT id FROM refunds'), outputId, 0);
  assert.deepEqual(union.sources, [{ relation: 'orders', column: 'id' }, { relation: 'refunds', column: 'id' }]);
  assert.deepEqual(union.unresolved, []);
});

test('expands qualified and unqualified wildcards in schema order through CTEs', () => {
  const sql = `WITH recent (order_id, ordered_on, customer_id) AS (SELECT o.* FROM sales.orders o)
    SELECT recent.*, u.email FROM recent JOIN users u ON recent.customer_id = u.id`;
  const schema = { 'sales.orders': ['id', 'ordered_at', 'user_id'], users: ['id', 'email'] };
  const result = applyRelationSchema(parseSql(sql), schema);
  assert.deepEqual(result.nodes.find(({ id }) => id === outputId).fields.map(({ name }) => name), ['order_id', 'ordered_on', 'customer_id', 'email']);
  assert.deepEqual(traceColumn(result, outputId, 1).sources, [{ relation: 'sales.orders', column: 'ordered_at' }]);
  assert.deepEqual(traceColumn(result, outputId, 3).sources, [{ relation: 'users', column: 'email' }]);
  const simple = applyRelationSchema(parseSql('SELECT * FROM users'), schema);
  assert.deepEqual(simple.projections.get(outputId).columns.map(({ name }) => name), ['id', 'email']);
});

test('uses known source schemas to disambiguate unqualified columns conservatively', () => {
  const sql = 'SELECT email, u.missing FROM orders o JOIN users u ON o.user_id = u.id';
  const result = applyRelationSchema(parseSql(sql), { orders: ['user_id'], users: ['id', 'email'] });
  assert.deepEqual(traceColumn(result, outputId, 0).sources, [{ relation: 'users', column: 'email' }]);
  assert.match(traceColumn(result, outputId, 1).unresolved[0].reason, /missing from the provided schema/);
  const partial = applyRelationSchema(parseSql(sql), { users: ['id', 'email'] });
  assert.match(traceColumn(partial, outputId, 0).unresolved[0].reason, /more than one relation/);
});

test('keeps unknown, merged join, and modified wildcards unresolved', () => {
  const schema = { orders: ['id', 'email'], refunds: ['id', 'amount'] };
  for (const query of [
    'SELECT * FROM orders, other', 'SELECT * FROM orders NATURAL JOIN refunds',
    'SELECT * EXCEPT (missing) FROM orders',
  ]) {
    const result = applyRelationSchema(parseSql(query), schema);
    assert.equal(traceColumn(result, outputId, 0).name, '*');
    assert.ok(traceColumn(result, outputId, 0).unresolved.length);
  }
  const qualified = applyRelationSchema(parseSql('SELECT orders.* FROM orders JOIN refunds USING (id)'), schema);
  assert.deepEqual(traceColumn(qualified, outputId, 1).sources, [{ relation: 'orders', column: 'email' }]);
});

test('validates the local schema JSON format', () => {
  assert.deepEqual(parseRelationSchema('{"sales.orders":["id","Amount Paid"]}'), { 'sales.orders': ['id', 'Amount Paid'] });
  for (const invalid of ['broken', '[]', '{"orders":"id"}', '{"orders":["id","id"]}', '{"orders":[123]}']) {
    assert.equal(parseRelationSchema(invalid), null);
  }
});

test('distinguishes row counts from nullable values and distinct keys across a left join', () => {
  const graph = parseSql(`WITH totals AS (
    SELECT COUNT(*) AS n, COUNT(c.id) AS matched, COUNT(DISTINCT c.id) AS unique_ids,
           COUNT(*) FILTER (WHERE c.active) AS active_count
    FROM orders o LEFT JOIN customers c ON o.customer_id = c.id
  ) SELECT n, matched, unique_ids, active_count FROM totals`);
  const output = graph.nodes.find(node => node.kind === 'output');
  const traces = output.fields.map((_, i) => traceColumn(graph, output.id, i, true));
  assert.deepEqual(traces.map(t => t.aggregates), [['rows'], ['nonNull'], ['distinct'], ['rows']]);
  assert.deepEqual(traces.map(t => t.sources.map(s => s.column)), [[], ['id'], ['id'], []]);
  for (const trace of traces) {
    assert.deepEqual(trace.unresolved, []);
    assert.deepEqual(trace.controls.filter(c => c.role === 'JOIN').map(c => c.column), ['customer_id','id']);
  }
  assert.ok(traces[3].controls.some(c => c.role === 'FILTER' && c.column === 'active'));
  const star = parseSql('SELECT * FROM orders');
  assert.ok(traceColumn(star, output.id, 0).unresolved.length);
});
