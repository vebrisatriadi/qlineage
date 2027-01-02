import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialHistory, updateHistory, restoredSnapshot, isHistory } from '../app/lib/query-history.ts';
import { parseHistoryBackup, parseWorkspaceSnapshot } from '../app/lib/workspace-storage.ts';
import { sqlDiff } from '../app/lib/sql-diff.ts';
import { compareSqlVersions } from '../app/lib/lineage-comparison.ts';

const draft = { version: 2, sql: '', parsedSql: '', savedAt: 100, layout: null, schema: {}, dialect: 'generic' };
const empty = initialHistory(draft);
const save = (history, sql, type = 'automatic') => updateHistory(history, { type, body: { ...draft, sql } }, 100);

test('migrates the visualized query and the draft, skipping empty and duplicate versions', () => {
  const old = initialHistory({ ...draft, sql: 'SELECT 2', parsedSql: 'SELECT 1' });
  assert.deepEqual(old.versions.map(v => v.sql), ['SELECT 2', 'SELECT 1']);
  assert.equal(save(old, 'SELECT 2'), old);
  assert.equal(save(empty, ' '), empty);
  const revised = updateHistory(old, { type: 'manual', body: { ...draft, dialect: 'postgresql', sql: 'SELECT 2' } });
  assert.equal(revised.counter, 3);
  assert.equal(old.versions[0].dialect, 'generic');
});

test('keeps manual and pinned versions through rotation, pruning and deletion', () => {
  let history = save(empty, 'SELECT 1', 'manual');
  history = updateHistory(save(history, 'SELECT 2'), { type: 'pin', number: 2 });
  for (let i = 3; i <= 61; i++) history = save(history, 'SELECT ' + i);
  assert.equal(history.versions.length, 52);
  history = updateHistory(history, { type: 'clear' });
  assert.deepEqual(history.versions.map(v => v.number), [2, 1]);
  history = updateHistory(history, { type: 'delete', number: 2 });
  assert.equal(save(history, 'SELECT 3').versions[0].number, 62);
  assert.throws(() => updateHistory(history, { type: 'restore', number: 2 }));
});

test('rebuilds the graph for valid restores and preserves invalid drafts for editing', () => {
  const history = save(save(empty, 'SELECT FROM orders', 'manual'), 'SELECT id FROM orders');
  const restored = updateHistory(history, { type: 'restore', number: 1 });
  assert.equal(restored.versions[0].restoredFrom, 1);
  assert.equal(restoredSnapshot(restored, draft).parsedSql, '');
  assert.equal(restoredSnapshot(history, draft).parsedSql, 'SELECT id FROM orders');
  assert.equal(history.versions.length, 2);
  assert.equal(isHistory(restored), true);
});

test('round-trips history and rejects malformed entries and duplicate version numbers', () => {
  const history = save(save(empty, 'SELECT 1'), 'SELECT 2');
  const json = JSON.stringify({ ...draft, history });
  assert.deepEqual(parseHistoryBackup(json).history, JSON.parse(json).history);
  assert.equal(parseHistoryBackup(JSON.stringify(draft)), null);
  for (const patch of [{ dialect: 'missing' }, { schema: [] }, { number: 1 }, { sql: 2 }, { source: 'restore' }]) {
    const invalid = structuredClone(history);
    Object.assign(invalid.versions[0], patch);
    assert.equal(parseWorkspaceSnapshot(JSON.stringify({ ...draft, history: invalid })), null);
  }
});

test('tracks SQL line numbers and handles unfinished drafts and whitespace changes', () => {
  const diff = sqlDiff('SELECT id\nFROM a\nWHERE paid', 'SELECT id\nFROM b');
  assert.equal(diff.added, 1);
  assert.equal(diff.removed, 2);
  assert.equal(diff.rows[1].after.number, 2);
  assert.equal(diff.rows[2].before.number, 3);
  assert.equal(sqlDiff('SELECT  id', ' SELECT id ', true).added, 0);
  assert.equal(sqlDiff('', 'SELECT').added, 1);
});

test('matches graph endpoints and compares each schema independently', () => {
  const { graph } = compareSqlVersions('SELECT id FROM orders', 'SELECT id FROM refunds');
  assert.ok(graph.nodes.some(n => n.type === 'removed' && n.label === 'orders'));
  assert.ok(graph.nodes.some(n => n.type === 'added' && n.label === 'refunds'));
  assert.ok(graph.edges.every(e => graph.nodes.some(n => n.id === e.from) && graph.nodes.some(n => n.id === e.to)));
  const sql = 'SELECT * FROM orders';
  const { comparison } = compareSqlVersions(sql, sql, { orders: ['id', 'amount'] }, 'generic', { orders: ['id'] }, 'postgresql');
  assert.ok(comparison.outputColumns.some(c => c.label === 'amount' && c.type === 'added'));
});
