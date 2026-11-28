import assert from 'node:assert/strict';
import { test } from 'node:test';
import { traceColumn } from '../app/lib/column-lineage.ts';
import { parseSql } from '../app/lib/sql-parser.ts';

const outputId = 'FINAL OUTPUT';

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

test('reports wildcard projections and paths that depend on an upstream wildcard', () => {
  const result = parseSql('WITH raw AS (SELECT o.* EXCEPT (email) FROM orders o) SELECT r.id FROM raw r');
  for (const nodeId of ['raw', outputId]) {
    const trace = traceColumn(result, nodeId, 0);
    assert.deepEqual(trace.sources, []);
    assert.match(trace.unresolved[0].reason, /schema information/);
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

test('distinguishes a dbt model from a CTE with the same name', () => {
  const result = parseSql(`WITH orders AS (SELECT amount FROM {{ ref('orders') }}) SELECT amount FROM orders`);
  const trace = traceColumn(result, outputId, 0);
  assert.equal(result.recursiveCount, 0);
  assert.deepEqual(trace.sources, [{ relation: 'orders', column: 'amount' }]);
  assert.deepEqual(trace.unresolved, []);
  assert.equal(trace.columnsByNode.size, 3);
});

test('does not guess when FROM omits a recognized relation or the query uses set operations', () => {
  const commaJoin = traceColumn(parseSql('SELECT id FROM orders, refunds'), outputId, 0);
  assert.deepEqual(commaJoin.sources, []);
  assert.match(commaJoin.unresolved[0].reason, /relation.*could not identify/);

  const union = traceColumn(parseSql('SELECT id FROM orders UNION ALL SELECT id FROM refunds'), outputId, 0);
  assert.deepEqual(union.sources, []);
  assert.match(union.unresolved[0].reason, /set operations/i);
});
