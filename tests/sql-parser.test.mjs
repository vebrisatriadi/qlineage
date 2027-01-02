import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findSqlRelationRange, parseSql, validateSql } from '../app/lib/sql-parser.ts';

function parseValidSql(sql) {
  assert.deepEqual(validateSql(sql), []);
  const result = parseSql(sql);
  const nodeIds = new Set(result.nodes.map(({ id }) => id));
  for (const { from, to } of result.edges) {
    assert.ok(nodeIds.has(from), 'Missing edge source: ' + from);
    assert.ok(nodeIds.has(to), 'Missing edge target: ' + to);
  }
  return result;
}

function edgeList({ edges }) {
  return edges.map(({ from, to, kind }) => [from, to, kind]);
}

test('ignores relation keywords and subquery syntax in string literals', () => {
  const result = parseValidSql(`
    SELECT 'from ghost_table' AS note,
           'it''s a JOIN ghost_join' AS description,
           'WITH fake AS (SELECT id FROM ghost_cte)' AS example,
           'EXISTS (SELECT id FROM ghost_subquery)' AS predicate
    FROM actual_table
  `);

  assert.deepEqual(result.nodes.map(({ id }) => id), ['actual_table', 'FINAL OUTPUT']);
  assert.deepEqual(edgeList(result), [['actual_table', 'FINAL OUTPUT', 'from']]);
});

test('splits multiple SQL statements without counting semicolons in literals, comments or dbt templates', () => {
  assert.deepEqual(validateSql('SELECT id FROM orders; SELECT price FROM payments;'), []);
  assert.match(validateSql("SELECT id FROM orders; 'extra statement'")[0], /one SQL statement/);
  const single = parseValidSql(`
    {{ config(pre_hook='SELECT 1; SELECT 2;') }}
    SELECT 'a;b' AS label, $$c;d$$ AS other FROM orders; -- comment ;
  `);
  assert.deepEqual(edgeList(single), [['orders', 'FINAL OUTPUT', 'from']]);
  const legacy = parseSql('SELECT id FROM orders; SELECT price FROM payments;');
  assert.deepEqual(edgeList(legacy), [['orders', '__statement_1', 'from'], ['payments', 'FINAL OUTPUT', 'from']]);
  const trailing = parseValidSql('SELECT 1 AS amount;;');
  assert.deepEqual(trailing.projections.get('FINAL OUTPUT').columns.map(({ name }) => name), ['amount']);
});

test('resolves unquoted CTE references to their declared names', () => {
  const result = parseValidSql(`
    WITH orders AS (SELECT id FROM raw_orders),
         Report AS (SELECT id FROM ORDERS)
    SELECT id FROM report
  `);

  assert.deepEqual(edgeList(result), [
    ['raw_orders', 'orders', 'from'],
    ['orders', 'Report', 'from'],
    ['Report', 'FINAL OUTPUT', 'from'],
  ]);
});

test('connects a mixed-case recursive reference back to its own CTE', () => {
  const result = parseValidSql(`
    WITH RECURSIVE counter AS (
      SELECT 1 AS n
      UNION ALL
      SELECT n + 1 FROM COUNTER WHERE n < 3
    )
    SELECT n FROM COUNTER
  `);

  assert.equal(result.recursiveCount, 1);
  assert.ok(result.nodes.find(({ id }) => id === 'counter').isRecursive);
  assert.deepEqual(edgeList(result), [
    ['__branch_0', 'counter', 'from'],
    ['counter', '__branch_1', 'recursive'],
    ['__branch_1', 'counter', 'from'],
    ['counter', 'FINAL OUTPUT', 'from'],
  ]);
});

test('still rejects duplicate unquoted CTE names with different casing', () => {
  assert.match(validateSql('WITH x AS (SELECT 1), X AS (SELECT 2) SELECT * FROM x').join('\n'), /duplicate CTE name/i);
});

test('keeps quoted CTEs that differ in case distinct', () => {
  const result = parseValidSql(`
    WITH "Orders" AS (SELECT id FROM archived_orders),
         "orders" AS (SELECT id FROM "Orders")
    SELECT id FROM "orders"
  `);

  assert.equal(result.recursiveCount, 0);
  assert.deepEqual(edgeList(result), [
    ['archived_orders', 'Orders', 'from'],
    ['Orders', 'orders', 'from'],
    ['orders', 'FINAL OUTPUT', 'from'],
  ]);
});

test('parses quoted source names containing spaces and SQL keywords', () => {
  const result = parseValidSql(
    'SELECT "from ignored" FROM "sales"."orders from archive" JOIN `join` USING (id)',
  );

  assert.deepEqual(edgeList(result), [
    ['sales.orders from archive', 'FINAL OUTPUT', 'from'],
    ['join', 'FINAL OUTPUT', 'inner'],
  ]);
  assert.deepEqual(result.edges[1].joinColumns, ['id']);
});

test('locates CTE definitions and quoted relation references in the original editor SQL', () => {
  const cte = `"Customer Monthly" (customer_id, revenue) AS NOT MATERIALIZED (
    SELECT customer_id, revenue FROM "sales"."orders"
  )`;
  const sql = `{{ config(materialized='view') }}
    -- ignore FROM "sales"."orders" here
    WITH ${cte}
    SELECT customer_id, revenue FROM "Customer Monthly"
  `;
  const result = parseValidSql(sql);
  for (const [kind, expected] of [['cte', cte], ['source', '"sales"."orders"']]) {
    const node = result.nodes.find((node) => node.kind === kind);
    const range = findSqlRelationRange(sql, kind, node.sqlIdentifier);
    assert.ok(range);
    assert.equal(sql.slice(range.from, range.to), expected);
    assert.equal(range.from, kind === 'cte' ? sql.indexOf(cte) : sql.indexOf(expected, sql.indexOf(cte)));
  }
});

test('traces real relation and filter subqueries', () => {
  const result = parseValidSql(`
    SELECT q.id
    FROM (SELECT id FROM raw_orders WHERE note = 'close ) here') AS q
    WHERE EXISTS (SELECT 1 FROM payments p WHERE p.order_id = q.id)
  `);

  assert.deepEqual(edgeList(result), [
    ['raw_orders', '__subquery_0', 'from'],
    ['__subquery_1', 'FINAL OUTPUT', 'filter'],
    ['payments', '__subquery_1', 'from'],
    ['__subquery_0', 'FINAL OUTPUT', 'from'],
    ['__subquery_0', '__subquery_1', 'filter'],
  ]);
});

test('recognizes dbt ref and source with their original node types', () => {
  const result = parseValidSql(`
    {{ config(materialized='view') }}
    SELECT o.id
    FROM {{ ref('analytics', 'orders') }} AS o
    LEFT JOIN {{ source('billing', 'payments') }} AS p ON o.id = p.order_id
  `);

  assert.deepEqual(edgeList(result), [
    ['orders', 'FINAL OUTPUT', 'from'],
    ['billing.payments', 'FINAL OUTPUT', 'left'],
  ]);
  assert.deepEqual(result.nodes.map(({ id, kind }) => [id, kind]), [
    ['orders', 'model'],
    ['billing.payments', 'source'],
    ['FINAL OUTPUT', 'output'],
  ]);
  assert.equal(result.edges[1].condition, 'o.id = p.order_id');
});

test('distinguishes FROM inside expressions from each comma-separated relation', () => {
  const result = parseValidSql(`
    SELECT EXTRACT(YEAR FROM o.ordered_at), trim('a' FROM o.note), c.email, p.id
    FROM orders o,customers c,(SELECT id FROM payments) p
    WHERE o.id IS DISTINCT FROM c.id
    ORDER BY o.id, c.id
  `);
  assert.deepEqual(edgeList(result), [
    ['payments', '__subquery_0', 'from'],
    ['orders', 'FINAL OUTPUT', 'from'],
    ['customers', 'FINAL OUTPUT', 'from'],
    ['__subquery_0', 'FINAL OUTPUT', 'from'],
  ]);
  assert.deepEqual(result.relationIssues, []);
});

test('preserves real dependencies and reports unmapped FROM and JOIN relations', () => {
  const result = parseValidSql(`
    WITH expanded AS (SELECT a.id FROM orders a, custom_expansion(a.items) item)
    SELECT id FROM expanded CROSS JOIN TABLE (GENERATOR(ROWCOUNT => 5))
  `);
  assert.deepEqual(edgeList(result), [['orders', 'expanded', 'from'], ['expanded', 'FINAL OUTPUT', 'from']]);
  assert.deepEqual(result.relationIssues.map(({ nodeId }) => nodeId), ['expanded', 'FINAL OUTPUT']);
  assert.match(result.relationIssues[0].reason, /custom_expansion/i);
  assert.match(result.relationIssues[1].reason, /TABLE/);
});

test('ends a JOIN predicate at a FROM-list comma and keeps scalar subquery dependencies', () => {
  const result = parseValidSql(`
    SELECT (SELECT max(id) FROM archive) AS last_id
    FROM orders o JOIN payments p ON coalesce(o.id, 0) = p.order_id, customers c
  `);
  assert.deepEqual(edgeList(result), [
    ['archive', '__subquery_0', 'from'], ['orders', 'FINAL OUTPUT', 'from'],
    ['payments', 'FINAL OUTPUT', 'inner'], ['customers', 'FINAL OUTPUT', 'from'],
    ['__subquery_0', 'FINAL OUTPUT', 'from'],
  ]);
  assert.equal(result.edges[2].condition, 'coalesce(o.id, 0) = p.order_id');
});
