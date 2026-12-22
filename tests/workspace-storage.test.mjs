import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWorkspaceSnapshot } from '../app/lib/workspace-storage.ts';

const layout = { viewport: { zoom: 0.8, offset: { x: 12, y: 16 } }, nodePositions: { orders: { x: 80, y: 86 } } };
const legacy = { version: 1, sql: 'SELECT id FROM orders', parsedSql: 'SELECT * FROM orders', layout, savedAt: 100 };

test('upgrades legacy backups while preserving draft, visualized SQL, and graph layout', () => {
  assert.deepEqual(parseWorkspaceSnapshot(JSON.stringify(legacy)), { ...legacy, version: 2, schema: {}, dialect: 'generic' });
});

test('round-trips local schema and dialect and defaults older version 2 backups to generic SQL', () => {
  const olderSnapshot = { ...legacy, version: 2, schema: { orders: ['id', 'email'] } };
  const snapshot = { ...olderSnapshot, dialect: 'snowflake' };
  assert.deepEqual(parseWorkspaceSnapshot(JSON.stringify(olderSnapshot)), { ...olderSnapshot, dialect: 'generic' });
  for (const dialect of ['snowflake', 'redshift', 'databricks', 'clickhouse']) {
    const saved = { ...snapshot, dialect };
    assert.deepEqual(parseWorkspaceSnapshot(JSON.stringify(saved)), saved);
  }
  for (const invalid of [
    { ...snapshot, version: 3 }, { ...snapshot, schema: { orders: 'id' } }, { ...snapshot, layout: {} },
    { ...snapshot, dialect: 'unsupported' }, { ...snapshot, dialect: null }, null,
  ]) {
    assert.equal(parseWorkspaceSnapshot(JSON.stringify(invalid)), null);
  }
});
