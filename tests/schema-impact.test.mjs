import { test } from 'node:test';
import assert from 'node:assert/strict';
import { schemaChanges, effectiveSchema, restoreOverrides, isCatalog } from '../app/lib/schema-catalog.ts';
import { analyzeCatalog } from '../app/lib/schema-impact.ts';
import { parseCatalogBackup, parseWorkspaceSnapshot } from '../app/lib/workspace-storage.ts';
import { initialHistory } from '../app/lib/query-history.ts';

const before = { orders: ['id', 'amount'], customers: ['email'] };
const after = { orders: ['id', 'net_amount'], customers: ['email', 'id'] };
function draft(sql, schema = {}) {
  return { id: 'q1', name: 'Revenue', snapshot: {
    version: 2, schema, sql, parsedSql: 'SELECT 1', savedAt: 100, layout: null, dialect: 'generic', catalogId: 'shared',
  } };
}
function preview(sql, revised = after, schema = {}) {
  return analyzeCatalog([draft(sql, schema)], before, revised)[0];
}

test('diffs source order independently from membership and identifies whole tables', () => {
  const changes = schemaChanges({ a: ['id', 'a', 'b'], b: ['id'] }, { a: ['b', 'a', 'key'], c: ['x'] });
  assert.equal(changes.length, 3);
  assert.equal(changes[0].reordered, true);
  assert.deepEqual(changes[0].removed, ['id']);
  assert.deepEqual(changes[0].added, ['key']);
  assert.ok(changes[1].dropped && changes[2].created);
  assert.deepEqual(schemaChanges(before, { ...before, orders: ['id', 'other', 'amount'] })[0].reordered, false);
});

test('overrides replace the whole table, while unmodified catalog tables stay linked on restore', () => {
  const local = { orders: ['amount'] };
  assert.deepEqual(effectiveSchema(local, after), { orders: ['amount'], customers: ['email', 'id'] });
  assert.deepEqual(restoreOverrides(before, { ...before, orders: ['id'] }, {}), { orders: before.orders });
  assert.equal(preview('SELECT amount FROM orders', after, local).status, 'Local override');
});

test('traces a confirmed rename through a CTE, skipping comments and literals in the editor', () => {
  const sql = "/* amount */ WITH sales AS (SELECT o.amount FROM orders o) SELECT SUM(amount) AS revenue FROM sales";
  const [result] = analyzeCatalog([draft(sql)], before, after, [{ table: 'orders', from: 'amount', to: 'net_amount' }]);
  assert.equal(result.status, 'Detected');
  assert.deepEqual(result.outputs, ['revenue']);
  assert.match(result.findings[0].description, /rename amount → net_amount.*sales.amount.*revenue/);
  assert.equal(result.findings[0].range.from, sql.indexOf('o.amount') + 2);
  assert.doesNotMatch(preview(sql).findings[0].description, /rename/);
  assert.equal(preview("SELECT 'amount' FROM orders -- amount").findings.length, 0);
});

test('reports control dependencies in predicates and joins', () => {
  assert.match(preview('SELECT id FROM orders WHERE amount > 0').findings[0].description, /WHERE/i);
  const join = preview('SELECT o.id FROM orders o JOIN customers c ON o.amount = c.email');
  assert.ok(join.findings.some(f => /JOIN/i.test(f.description)));
});

test('detects ambiguous additions while respecting explicitly qualified columns', () => {
  const from = ' FROM orders o JOIN customers c ON o.id = c.email';
  assert.equal(preview('SELECT id' + from).status, 'Potential');
  assert.ok(preview('SELECT id' + from).warnings.some(w => /more than one|ambiguous/i.test(w)));
  assert.equal(preview('SELECT o.id' + from).findings.length, 0);
});

test('checks wildcard expansion, positional UNION and INSERT targets for order-only changes', () => {
  const reordered = { ...before, orders: ['amount', 'id'] };
  const star = preview('SELECT * FROM orders', reordered);
  assert.ok(star.findings.some(f => /wildcard/.test(f.description)));
  assert.ok(preview('SELECT * FROM orders UNION ALL SELECT id, amount FROM orders', reordered)
    .findings.some(f => /positional/i.test(f.description)));
  assert.ok(preview('INSERT INTO summary SELECT * FROM orders', reordered).findings.some(f => /INSERT/i.test(f.description)));
  assert.equal(preview('SELECT id, amount FROM orders', reordered).findings.length, 0);
});

test('uses the saved draft and flags invalid queries for review', () => {
  assert.equal(preview('SELECT FROM orders').status, 'Review required');
  assert.equal(preview('SELECT amount AS gross FROM orders').outputs[0], 'gross');
  assert.equal(preview('SELECT id FROM orders').status, 'No change detected');
});

test('validates revision snapshots and linkage before import', () => {
  const catalog = { id: 'shared', name: 'Finance', revisions: [{ savedAt: 10, schema: after }, { savedAt: 2, schema: before }] };
  const { name, snapshot } = draft('SELECT id FROM orders');
  const history = initialHistory({ ...snapshot, schema: before });
  const payload = { catalogBackup: 1, catalog, queries: [{ name, snapshot, history }] };
  assert.ok(isCatalog(catalog));
  assert.equal(parseCatalogBackup(JSON.stringify(payload)).queries[0].history.versions[0].schema.orders[1], 'amount');
  assert.deepEqual(parseWorkspaceSnapshot(JSON.stringify({ ...snapshot, catalog })).schema, after);
  assert.equal(parseWorkspaceSnapshot(JSON.stringify(snapshot)), null);
  assert.equal(parseCatalogBackup(JSON.stringify({ ...payload, catalog: { ...catalog, id: 'elsewhere' } })), null);
  assert.equal(parseCatalogBackup(JSON.stringify({ ...payload, catalog: { ...catalog, revisions: [] } })), null);
  assert.equal(parseCatalogBackup(JSON.stringify({ ...payload, queries: [{ name, snapshot, history: {} }] })), null);
});

test('reviews later UNION branches even when the first branch keeps its public names', () => {
  const result = preview('SELECT id, email FROM customers UNION ALL SELECT * FROM orders', {
    ...before, orders: ['amount', 'id'], customers: ['email', 'id'],
  });
  assert.ok(result.findings.some(f => /Positional set operation.*amount, id/.test(f.description)));
  assert.equal(preview('SELECT COUNT(*) FROM orders', { ...before, orders: ['amount', 'id'] }).findings.length, 0);
});

test('rejects invalid rename pairings and avoids accidental matches under qualified aliases', () => {
  const from = 'SELECT c.email FROM orders o JOIN customers c ON c.email = o.id';
  assert.equal(preview(from, { ...before, orders: ['id', 'amount', 'email'] }).findings.length, 0);
  assert.throws(() => analyzeCatalog([draft(from)], before, after, [{ table: 'orders', from: 'amount', to: 'id' }]));
  assert.equal(preview('SELECT * FROM orders', {}).status, 'Detected');
});

test('only attributes wildcard order changes to their own source', () => {
  const sql = 'SELECT c.*, o.* FROM orders o JOIN customers c ON c.email = o.id';
  const result = preview(sql, { orders: ['amount', 'id'], customers: ['email', 'phone'] });
  const change = result.findings.find(f => f.description.startsWith('orders · wildcard'));
  assert.ok(change);
  assert.doesNotMatch(change.description, /phone/);
  assert.equal(change.range.from, sql.indexOf('o.*') + 2);
});
