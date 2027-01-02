import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSql, validateSql } from '../app/lib/sql-parser.ts';
import { applyRelationSchema } from '../app/lib/relation-schema.ts';
import { traceColumn, traceColumnImpact } from '../app/lib/column-lineage.ts';

function analyze(sql, dialect = 'postgresql', schema = {}) {
  assert.deepEqual(validateSql(sql), []);
  const graph = applyRelationSchema(parseSql(sql, dialect), schema);
  const output = graph.nodes.find(node => node.kind === 'output');
  function column(index) {
    const trace = traceColumn(graph, output.id, index, true);
    assert.deepEqual(trace.unresolved, [], sql);
    assert.deepEqual(trace.controlIssues, [], sql);
    return {
      direct: trace.sources.map(s => s.relation + '.' + s.column),
      controls: trace.controls.map(c => c.role + ' · ' + c.relation + '.' + c.column),
    };
  }
  return { graph, output, column };
}

test('keeps aggregate FILTER dependencies local through windows, CTEs and nested expressions', () => {
  const { column, graph } = analyze(`WITH daily AS (
    SELECT COALESCE(SUM(s.amount) FILTER (WHERE s.paid AND s.fee > 0), 0) AS revenue,
           SUM(s.tax) FILTER (WHERE s.region = 'east') OVER (PARTITION BY s.day) AS taxes,
           s.id
    FROM sales s
  ) SELECT revenue, taxes, id FROM daily`);
  assert.deepEqual(column(0), { direct: ['sales.amount'], controls: ['FILTER · sales.paid', 'FILTER · sales.fee'] });
  assert.deepEqual(column(1), { direct: ['sales.tax'], controls: ['FILTER · sales.region', 'Window partition · sales.day'] });
  assert.deepEqual(column(2), { direct: ['sales.id'], controls: [] });
  assert.ok(traceColumnImpact(graph, 'sales', 'paid').affected.some(c => c.isOutput && c.column === 'revenue' && c.role === 'FILTER'));
});

test('separates aggregate sorting from values and keeps ordered-set percentile inputs', () => {
  const { column } = analyze(`SELECT ARRAY_AGG(DISTINCT user_id ORDER BY created_at DESC NULLS LAST) AS ids,
    STRING_AGG(email, ',' ORDER BY lower(name), id) FILTER (WHERE active) AS emails,
    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY latency) AS p50,
    LISTAGG(sku, ',') WITHIN GROUP (ORDER BY ordinal) AS items FROM purchases`);
  assert.deepEqual(column(0), { direct: ['purchases.user_id'], controls: ['Aggregate order · purchases.created_at'] });
  assert.deepEqual(column(1).direct, ['purchases.email']);
  assert.deepEqual(new Set(column(1).controls), new Set(['Aggregate order · purchases.name', 'Aggregate order · purchases.id', 'FILTER · purchases.active']));
  assert.deepEqual(column(2).direct, ['purchases.latency']);
  assert.deepEqual(column(3), { direct: ['purchases.sku'], controls: ['Aggregate order · purchases.ordinal'] });
});

test('traces field and function arguments without inventing syntax columns', () => {
  const { column } = analyze(`SELECT EXTRACT(YEAR FROM created_at) AS yr,
    TRIM(BOTH prefix FROM title) AS stripped, POSITION('a' IN email) AS pos,
    (created_at AT TIME ZONE 'UTC') + INTERVAL '2 hours' AS local_time,
    EXTRACT(EPOCH FROM (ended_at - started_at)) AS seconds, year, "from" FROM events`);
  for (const [i, names] of [['created_at'],['prefix','title'],['email'],['created_at'],['ended_at','started_at'],['year'],['from']].entries()) {
    assert.deepEqual(column(i).direct, names.map(name => 'events.' + name));
  }
  const big = analyze('SELECT EXTRACT(WEEK(MONDAY) FROM event_ts) AS wk, DATE_ADD(event_date, INTERVAL 1 DAY) AS next_day FROM visits','bigquery');
  assert.deepEqual(big.column(0).direct, ['visits.event_ts']);
  assert.deepEqual(big.column(1).direct, ['visits.event_date']);
});

test('propagates date predicates through every output and keeps time units out of dependencies', () => {
  const { column } = analyze("SELECT id, net FROM sales WHERE EXTRACT(YEAR FROM created_at)=2026 AND region = 'US'");
  for (const index of [0,1]) assert.deepEqual(column(index).controls, ['WHERE · sales.created_at','WHERE · sales.region']);
});

test('maps DISTINCT ON to row selection while preserving the first output and its name', () => {
  const result = analyze('SELECT DISTINCT ON (customer_id, lower(region)) order_id, amount FROM orders ORDER BY customer_id, updated_at DESC');
  assert.deepEqual(result.output.fields.map(f => f.name), ['order_id','amount']);
  assert.deepEqual(result.column(0).direct, ['orders.order_id']);
  assert.deepEqual(result.column(1).controls, ['DISTINCT ON · orders.customer_id','DISTINCT ON · orders.region','ORDER BY · orders.customer_id','ORDER BY · orders.updated_at']);
});

test('resolves GROUP BY and ORDER BY positions to the expressions, including expanded wildcards', () => {
  const { column } = analyze('SELECT country, price * quantity AS net, tax FROM sales GROUP BY 1, 3 ORDER BY 2 DESC NULLS LAST');
  assert.deepEqual(column(2).controls, ['GROUP BY · sales.country','GROUP BY · sales.tax','ORDER BY · sales.price','ORDER BY · sales.quantity']);
  const star = analyze('SELECT * FROM sales ORDER BY 2', 'postgresql', { sales: ['id','amount'] });
  assert.deepEqual(star.column(0).controls, ['ORDER BY · sales.amount']);
  assert.deepEqual(analyze('SELECT amount FROM orders WHERE 1 = 1 ORDER BY 1 + 2').column(0).controls, []);
});

test('merges a USING chain once and limits join inputs to the participants at each step', () => {
  const sql = 'SELECT * FROM sales s JOIN refunds r USING (id) JOIN fees f USING (id)';
  const schema = { sales: ['id','amount'], refunds: ['id','reason'], fees: ['id','tax'] };
  const { output, column } = analyze(sql, 'postgresql', schema);
  assert.deepEqual(output.fields.map(f => f.name), ['id','amount','reason','tax']);
  assert.deepEqual(column(0).direct, ['sales.id','refunds.id','fees.id']);
  assert.deepEqual(analyze(sql.replace('*','id')).column(0).direct, column(0).direct);
  const mixed = analyze('SELECT s.amount FROM sales s JOIN refunds r USING (id) JOIN fees f ON f.sale_id = s.id',
    'postgresql', { ...schema, fees:['sale_id','tax'] });
  assert.deepEqual(mixed.column(0).controls, ['JOIN · sales.id', 'JOIN · refunds.id','JOIN · fees.sale_id']);
});

test('leaves ambiguous USING keys unresolved when an unrelated join introduces a duplicate', () => {
  const graph = applyRelationSchema(parseSql('SELECT id FROM sales s JOIN refunds r USING (id) JOIN fees f ON f.id=s.id'),
    { sales:['id'], refunds:['id'], fees:['id'] });
  assert.match(traceColumn(graph, graph.nodes.find(n => n.kind === 'output').id, 0).unresolved[0].reason,/more than one|ambiguous/i);
});

test('source fields match parsed inputs and exclude syntax, literals and implicit aliases', () => {
  const { graph } = analyze(`SELECT s.amount AS amt, SUM(tax) FILTER (WHERE paid) net,
    EXTRACT(YEAR FROM happened_at) yr, 's.fake' AS label FROM sales s WHERE s.active`);
  const source = graph.nodes.find(node => node.id === 'sales');
  assert.deepEqual(source.fields.map(field => field.name), ['amount', 'active', 'tax', 'paid', 'happened_at']);
});

test('requires a schema when an unexpanded star could duplicate an explicit output', () => {
  const sql = 'WITH a AS (SELECT *, price AS id FROM orders) SELECT id FROM a';
  for (const schema of [{}, { orders: ['id', 'price'] }]) {
    const graph = applyRelationSchema(parseSql(sql), schema);
    const output = graph.nodes.find(node => node.kind === 'output');
    const trace = traceColumn(graph, output.id, 0);
    assert.deepEqual(trace.sources, []);
    assert.match(trace.unresolved[0].reason, /schema|more than once/i);
  }
  assert.deepEqual(analyze(sql, 'postgresql', { orders: ['price'] }).column(0).direct, ['orders.price']);
});

test('resolves nested correlation to the nearest visible alias, including a grandparent', () => {
  const sql = 'SELECT (SELECT (SELECT o.id FROM items i) FROM payments p) AS x FROM orders o';
  assert.deepEqual(analyze(sql).column(0).direct, ['orders.id']);
  assert.deepEqual(analyze(sql.replace('payments p', 'payments o')).column(0).direct, ['payments.id']);
  assert.deepEqual(analyze(sql.replace('items i', 'items o')).column(0).direct, ['items.id']);
});

test('keeps reused aliases local to sibling CTEs across SQL dialects', () => {
  const sql = `WITH billed AS (SELECT x.id, SUM(x.price) AS total FROM sales x GROUP BY x.id),
    paid AS (SELECT x.id, SUM(x.cash) AS total FROM payments x GROUP BY x.id)
    SELECT b.total - p.total AS balance FROM billed b JOIN paid p ON b.id = p.id`;
  for (const dialect of ['postgresql', 'bigquery', 'snowflake', 'redshift', 'databricks', 'clickhouse', 'generic']) {
    const { column, output } = analyze(sql, dialect);
    assert.equal(output.fields[0].name, 'balance', dialect);
    assert.deepEqual(column(0).direct, ['sales.price', 'payments.cash'], dialect);
    assert.deepEqual(column(0).controls.map(value => value.split(' · ')[1]).sort(),
      ['payments.id', 'payments.id', 'sales.id', 'sales.id'], dialect);
  }
});

test('retains quoted case and duplicate output positions in indexed CTE lookups', () => {
  const prefix = 'WITH q AS (SELECT price AS Total, qty AS "total", tax AS "TOTAL" FROM sales) ';
  const { column } = analyze(prefix + 'SELECT "Total", "total", "TOTAL" FROM q');
  assert.deepEqual(column(0).direct, ['sales.price']);
  assert.deepEqual(column(1).direct, ['sales.qty']);
  assert.deepEqual(column(2).direct, ['sales.tax']);
  const graph = parseSql(prefix + 'SELECT total FROM q');
  const output = graph.nodes.find(node => node.kind === 'output');
  const trace = traceColumn(graph, output.id, 0);
  assert.deepEqual(trace.sources, []);
  assert.match(trace.unresolved[0].reason, /more than once/i);
});

test('preserves the role of a filter that references a grandparent', () => {
  const sql = `SELECT (SELECT (SELECT i.price FROM items i WHERE i.order_id = o.id)
    FROM payments p) AS cost FROM orders o`;
  const { direct, controls } = analyze(sql).column(0);
  assert.deepEqual(direct, ['items.price']);
  assert.deepEqual(controls, ['WHERE · items.order_id', 'WHERE · orders.id']);
});

test('orders combined wildcard outputs by position across both branches', () => {
  const schema = { sales: ['id', 'cost'], credits: ['fee', 'order_id'] };
  const sql = 'SELECT * FROM sales UNION ALL SELECT * FROM credits ORDER BY ';
  for (const key of ['2 DESC NULLS LAST', 'cost']) {
    const { column } = analyze(sql + key, 'postgresql', schema);
    assert.deepEqual(column(0).direct, ['sales.id', 'credits.fee']);
    assert.deepEqual(column(1).direct, ['sales.cost', 'credits.order_id']);
    assert.deepEqual(column(0).controls, ['ORDER BY · sales.cost', 'ORDER BY · credits.order_id']);
  }
  const local = analyze('SELECT * FROM sales UNION ALL (SELECT * FROM credits ORDER BY 2 LIMIT 1)', 'postgresql', schema);
  assert.deepEqual(local.column(0).controls, ['ORDER BY · credits.order_id']);
});

test('uses schema order for duplicate JOIN outputs and merged USING positions', () => {
  const schema = { sales: ['cost', 'id'], credits: ['fee', 'id'] };
  const joined = analyze('SELECT * FROM sales s JOIN credits c ON s.id=c.id', 'postgresql', schema);
  assert.deepEqual(joined.column(1).direct, ['sales.id']);
  assert.deepEqual(joined.column(3).direct, ['credits.id']);
  const merged = analyze('SELECT * FROM sales JOIN credits USING(id) ORDER BY 3', 'postgresql', schema);
  assert.deepEqual(merged.column(0).direct, ['sales.id', 'credits.id']);
  assert.ok(merged.column(0).controls.includes('ORDER BY · credits.fee'));
});
