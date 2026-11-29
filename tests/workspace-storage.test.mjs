import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWorkspaceSnapshot } from '../app/lib/workspace-storage.ts';

const layout = { viewport: { zoom: 0.8, offset: { x: 12, y: 16 } }, nodePositions: { orders: { x: 80, y: 86 } } };
const legacy = { version: 1, sql: 'SELECT id FROM orders', parsedSql: 'SELECT * FROM orders', layout, savedAt: 100 };

test('upgrades legacy backups while preserving draft, visualized SQL, and graph layout', () => {
  assert.deepEqual(parseWorkspaceSnapshot(JSON.stringify(legacy)), { ...legacy, version: 2, schema: {} });
});

test('round-trips backups with local schema and rejects invalid or unsupported backups', () => {
  const snapshot = { ...legacy, version: 2, schema: { orders: ['id', 'email'] } };
  assert.deepEqual(parseWorkspaceSnapshot(JSON.stringify(snapshot)), snapshot);
  for (const invalid of [
    { ...snapshot, version: 3 }, { ...snapshot, schema: { orders: 'id' } }, { ...snapshot, layout: {} }, null,
  ]) {
    assert.equal(parseWorkspaceSnapshot(JSON.stringify(invalid)), null);
  }
});
