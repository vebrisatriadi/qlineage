import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSql, validateSql } from '../app/lib/sql-parser.ts';
import { traceColumn, traceColumnImpact } from '../app/lib/column-lineage.ts';
import { applyRelationSchema } from '../app/lib/relation-schema.ts';
import { compareSqlVersions } from '../app/lib/lineage-comparison.ts';

const output = 'FINAL OUTPUT';
function inspect(sql, dialect = 'generic', schema = {}, index = 0) {
  assert.deepEqual(validateSql(sql), []);
  const result = applyRelationSchema(parseSql(sql, dialect), schema);
  const trace = traceColumn(result, output, index, true);
  assert.ok(trace, sql);
  const direct = trace.sources.map(({ relation, column }) => relation + '.' + column);
  const controls = trace.controls.map(({ role, relation, column }) => [role, relation + '.' + column]);
  return { result, trace, direct, controls };
}

for (const dialect of ['generic', 'snowflake', 'bigquery', 'postgresql', 'clickhouse', 'redshift', 'databricks']) {
  for (const op of ['UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT']) {
    test(dialect + ' · ' + op + ' preserves output position and membership', () => {
      const { direct, controls, result, trace } = inspect(
        'SELECT id, amount AS net FROM orders ' + op + ' SELECT code, fee FROM refunds', dialect, {}, 1);
      assert.equal(trace.name, 'net');
      assert.deepEqual(trace.unresolved, []);
      const union = op.startsWith('UNION');
      assert.deepEqual(direct, union ? ['orders.amount','refunds.fee'] : ['orders.amount']);
      assert.deepEqual(controls, union ? [] : [['Set membership','refunds.fee']]);
      assert.ok(traceColumnImpact(result, 'refunds', 'fee').affected.some(item => item.isOutput && item.column === 'net'));
    });
  }
  for (const fn of ['SUM(amount)', 'AVG(amount)', 'ROW_NUMBER()', 'RANK()', 'DENSE_RANK()', 'LAG(amount)', 'LEAD(amount)', 'FIRST_VALUE(amount)', 'LAST_VALUE(amount)']) {
    test(dialect + ' · ' + fn + ' traces window keys independently', () => {
      const { direct, controls, trace } = inspect('SELECT ' + fn + ' OVER (PARTITION BY region ORDER BY ts DESC ROWS BETWEEN 5 PRECEDING AND CURRENT ROW) AS calc FROM sales', dialect);
      assert.deepEqual(direct, fn.includes('amount') ? ['sales.amount'] : []);
      assert.deepEqual(controls, [['Window partition', 'sales.region'], ['Window order', 'sales.ts']]);
      assert.deepEqual(trace.controlIssues, []);
    });
  }
  test(dialect + ' · filter and join reach a downstream aggregate', () => {
    const { result, direct, controls } = inspect(`WITH active AS (
      SELECT o.amount FROM orders o JOIN customers c ON o.cid = c.id WHERE c.country = 'ID'
    ) SELECT SUM(amount) AS revenue FROM active`, dialect);
    assert.deepEqual(direct, ['orders.amount']);
    assert.deepEqual(controls, [['WHERE','customers.country'], ['JOIN','orders.cid'], ['JOIN','customers.id']]);
    assert.ok(traceColumnImpact(result, 'customers', 'country').affected.some(item => item.isOutput && item.role === 'WHERE'));
  });
}

test('matches set outputs by name with independent aliases', () => {
  const query = 'SELECT x AS id, y AS value FROM a UNION ALL BY NAME SELECT p AS value, q AS id FROM b';
  assert.deepEqual(inspect(query, 'bigquery').direct, ['a.x','b.q']);
  assert.deepEqual(inspect(query, 'bigquery', {}, 1).direct, ['a.y','b.p']);
  assert.ok(inspect('SELECT id FROM a UNION SELECT x,y FROM b').trace.unresolved.length);
  assert.ok(inspect('SELECT id FROM a UNION ALL BY NAME SELECT x FROM b').trace.unresolved.length);
});

test('traces nested sets and expands schema before aligning wildcard positions', () => {
  assert.deepEqual(inspect('SELECT a FROM t UNION ALL (SELECT b FROM u EXCEPT SELECT c FROM v)').direct,['t.a','u.b']);
  assert.deepEqual(inspect('SELECT * FROM t UNION ALL SELECT * FROM u','generic',{t:['a','b'],u:['x','y']},1).direct,['t.b','u.y']);
});

test('applies wildcard edits with source bindings and schema order', () => {
  const schema = { orders: ['id','amount','email'], refunds: ['id','fee'] };
  for (const [modifier, dialect, names] of [
    ['EXCEPT (email)','bigquery',['id','amount']],
    ['EXCLUDE email','snowflake',['id','amount']],
    ['RENAME (amount AS paid)','snowflake',['id','paid','email']],
    ['REPLACE (amount + id AS amount)','bigquery',['id','amount','email']],
  ]) {
    const { result, direct } = inspect('SELECT * ' + modifier + ' FROM orders', dialect, schema, 1);
    assert.deepEqual(result.nodes.find(n => n.kind === 'output').fields.map(f => f.name),names);
    assert.deepEqual(direct,modifier.startsWith('REPLACE') ? ['orders.amount','orders.id'] : ['orders.amount']);
  }
  const merged = inspect('SELECT * FROM orders JOIN refunds USING (id)','generic',schema);
  assert.deepEqual(merged.direct,['orders.id','refunds.id']);
  assert.deepEqual(merged.result.nodes.at(-1).fields.map(f => f.name),['id','amount','email','fee']);
});

test('separates grouping and predicates from aggregated values', () => {
  const { controls } = inspect('SELECT SUM(price) AS total FROM sales WHERE paid GROUP BY market HAVING SUM(price)>1 ORDER BY total');
  assert.deepEqual(controls, [['WHERE','sales.paid'],['GROUP BY','sales.market'],['HAVING','sales.price'],['ORDER BY','sales.price']]);
});

test('traces named windows and filters on rank', () => {
  const query = 'SELECT ROW_NUMBER() OVER w AS rn FROM orders WINDOW w AS (PARTITION BY region ORDER BY ts)';
  assert.deepEqual(inspect(query).controls,[['Window partition','orders.region'],['Window order','orders.ts']]);
  assert.ok(inspect('SELECT amount FROM sales QUALIFY rn=1').controls.some(([role])=>role==='QUALIFY'));
});

for (const [dialect, sql, field] of [
  ['bigquery','SELECT item.sku FROM orders o CROSS JOIN UNNEST(o.items) AS item','items'],
  ['snowflake','SELECT f.value FROM orders o, LATERAL FLATTEN(input => o.data) f','data'],
  ['databricks','SELECT i.price FROM orders o LATERAL VIEW EXPLODE(o.items) e AS i','items'],
  ['clickhouse','SELECT item FROM orders o ARRAY JOIN o.items AS item','items'],
  ['postgresql','SELECT x.value FROM orders o CROSS JOIN LATERAL jsonb_array_elements(o.payload) AS x','payload'],
  ['bigquery','SELECT o.payload.user.id FROM orders o','payload'],
  ['snowflake','SELECT o.data:customer.id::string AS id FROM orders o','data'],
  ['bigquery','SELECT o.items[OFFSET(0)].price AS price FROM orders o','items'],
  ['clickhouse','SELECT arrayJoin(items) AS item FROM orders','items'],
]) test(dialect + ' · ' + sql, () => {
  const { direct, result } = inspect(sql,dialect);
  assert.deepEqual(result.relationIssues,[]);
  assert.deepEqual(direct,['orders.'+field]);
});

for (const prefix of ['CREATE OR REPLACE TABLE mart.daily AS', 'CREATE VIEW mart.daily AS', 'INSERT INTO mart.daily', 'INSERT OVERWRITE TABLE mart.daily']) {
  test(prefix + ' maps the destination', () => {
    const { result, direct } = inspect(prefix + ' SELECT SUM(amount) AS revenue FROM raw.sales');
    assert.match(result.nodes.find(n=>n.kind==='output').label,/mart.daily/);
    assert.deepEqual(direct,['raw.sales.amount']);
  });
}

test('tracks script order and reports the failing statement', () => {
  const sql = "CREATE TEMP TABLE tmp AS SELECT amount FROM raw.orders WHERE memo='a;b'; CREATE VIEW sales AS SELECT amount AS net FROM tmp; INSERT INTO mart (total) SELECT SUM(net) FROM sales;";
  const { direct, result, trace } = inspect(sql);
  assert.equal(trace.name,'total');
  assert.deepEqual(direct,['raw.orders.amount']);
  assert.equal(result.edges.length,3);
  assert.match(validateSql('SELECT 1; SELECT FROM x')[0],/Statement 2/);
});

test('tracks updates, deletes and merges with partial diagnostics', () => {
  for (const sql of [
    'UPDATE t SET price=s.amount FROM sales s WHERE t.id=s.id',
    'MERGE INTO t USING sales s ON t.id=s.id WHEN MATCHED THEN UPDATE SET price=s.amount',
    'MERGE INTO t USING sales s ON t.id=s.id WHEN NOT MATCHED THEN INSERT (price) VALUES (s.amount)',
  ]) {
    const { result,direct } = inspect(sql);
    assert.deepEqual(direct,['sales.amount']);
    assert.ok(result.relationIssues.length);
  }
  const result = parseSql('DELETE FROM orders USING refunds WHERE orders.id=refunds.id');
  assert.deepEqual(result.edges.map(e=>e.from), ['orders','refunds']);
});

test('handles nested scopes, correlated expressions, filters and recursive anchors', () => {
  assert.deepEqual(inspect('WITH x AS (SELECT a FROM t) SELECT a FROM (WITH x AS (SELECT a FROM u) SELECT a FROM x) z').direct,['u.a']);
  const scalar = inspect('SELECT (SELECT MAX(p.price) FROM payments p WHERE p.id = o.id) AS paid FROM orders o');
  assert.deepEqual(scalar.direct,['payments.price']);
  assert.deepEqual(scalar.controls,[['WHERE','payments.id'],['WHERE','orders.id']]);
  for (const operator of ['EXISTS','NOT EXISTS','id IN','id NOT IN']) {
    const { controls } = inspect('SELECT id FROM orders WHERE ' + operator + ' (SELECT customer_id FROM payments WHERE paid)');
    assert.ok(controls.some(([,name])=>name==='payments.paid'));
  }
  const recursive = inspect('WITH RECURSIVE tree(id) AS (SELECT id FROM roots UNION ALL SELECT id FROM tree) SELECT id FROM tree');
  assert.deepEqual(recursive.direct,['roots.id']);
  assert.ok(recursive.trace.unresolved.length);
});

test('compares upstream expressions across set branches', () => {
  const sql = 'SELECT amount AS total FROM a UNION ALL SELECT fee FROM b';
  assert.deepEqual(compareSqlVersions(sql,sql.replace('fee','cost')).comparison.affectedOutputs.map(item=>item.label),['total']);
});

test('preserves statement locations and aliases across script writes', () => {
  const sql = 'CREATE TEMP VIEW v AS SELECT id FROM users;\nINSERT INTO daily (user_id) SELECT id FROM v;';
  const { result, direct } = inspect(sql);
  assert.deepEqual(direct,['users.id']);
  const ranges = result.nodes.filter(n => n.statementRange).map(({ statementRange }) => sql.slice(statementRange.start, statementRange.end));
  assert.deepEqual(ranges,['CREATE TEMP VIEW v AS SELECT id FROM users','INSERT INTO daily (user_id) SELECT id FROM v']);
});

test('maps merged keys and filters on both sides of a semi or anti join', () => {
  const merged = inspect('SELECT id FROM orders JOIN refunds USING (id)');
  assert.deepEqual(merged.direct,['orders.id','refunds.id']);
  for (const operation of ['LEFT SEMI', 'LEFT ANTI']) {
    const { direct, controls, result } = inspect('SELECT amount FROM orders o ' + operation + ' JOIN refunds r ON o.id=r.order_id');
    assert.deepEqual(direct,['orders.amount']);
    assert.deepEqual(controls,[['JOIN','orders.id'],['JOIN','refunds.order_id']]);
    assert.equal(result.edges.at(-1).kind,'filter');
  }
});

test('combines an outer expression with a scalar subquery without losing either input', () => {
  const { direct } = inspect('SELECT o.amount + (SELECT MAX(f.cost) FROM fees f) AS gross FROM orders o');
  assert.deepEqual(direct,['orders.amount','fees.cost']);
});

test('preserves matching and filtering inputs to simple writes', () => {
  const { direct, controls } = inspect('UPDATE orders o SET price=COALESCE(s.amount, 0) FROM sales s WHERE o.id=s.id');
  assert.deepEqual(direct,['sales.amount']);
  assert.deepEqual(controls,[['WHERE','orders.id'],['WHERE','sales.id']]);
});

test('reports the failing statement without treating quoted separators as boundaries', () => {
  assert.deepEqual(validateSql("SELECT ';' AS note; SELECT 2; SELECT 3;"),[]);
  assert.match(validateSql("SELECT 'a;' AS note; SELECT 2; SELECT FROM q;")[0], /Statement 3/);
});
