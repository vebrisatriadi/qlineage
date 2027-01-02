import type { WorkspaceSnapshot } from './workspace-storage.ts';
import { isSqlDialect } from './sql-dialect.ts';
import { isRelationSchema } from './relation-schema.ts';
import { validateSql } from './sql-parser.ts';

export type VersionBody = Pick<WorkspaceSnapshot, 'sql' | 'schema' | 'dialect'>;
export type QueryVersion = VersionBody & {
  number: number;
  createdAt: number;
  source: 'manual' | 'automatic' | 'restore';
  message: string;
  pinned: boolean;
  restoredFrom?: number;
};
export type History = { revision: number; counter: number; versions: QueryVersion[] };
export type HistoryAction =
  | { type: 'manual' | 'automatic'; body: VersionBody; message?: string }
  | { type: 'restore' | 'pin' | 'delete'; number: number }
  | { type: 'edit'; number: number; message: string }
  | { type: 'clear' };

export function sameVersion(a: VersionBody | undefined, b: VersionBody) {
  return a?.sql === b.sql && a.dialect === b.dialect && JSON.stringify(a.schema) === JSON.stringify(b.schema);
}

export function updateHistory(history: History, action: HistoryAction, now = Date.now()): History {
  const versions = history.versions.slice();
  const index = 'number' in action ? versions.findIndex(v => v.number === action.number) : -1;
  if ('number' in action && index < 0) throw new Error('Version no longer available.');
  const selected = versions[index];
  let counter = history.counter;
  function append(body: VersionBody, source: QueryVersion['source'], message = '', restoredFrom?: number) {
    if (!body.sql.trim() || (source !== 'restore' && sameVersion(versions[0], body))) return;
    versions.unshift({ sql: body.sql, schema: body.schema, dialect: body.dialect,
      number: ++counter, createdAt: now, source, message: message.trim(), pinned: false, restoredFrom });
  }
  switch (action.type) {
    case 'automatic':
    case 'manual':
      append(action.body, action.type, action.message);
      if (counter === history.counter) return history;
      break;
    case 'restore':
      append(selected, 'restore', 'Restored from v' + selected.number, selected.number);
      break;
    case 'delete':
      versions.splice(index, 1);
      break;
    case 'clear':
      return { counter, revision: history.revision + 1, versions: versions.filter(v => v.pinned || v.source !== 'automatic') };
    case 'pin':
      versions[index] = { ...selected, pinned: !selected.pinned };
      break;
    case 'edit':
      versions[index] = { ...selected, message: action.message.trim() };
      break;
  }
  // Manual saves, restores and pinned versions do not consume the automatic quota.
  let automatic = 0;
  return { counter, revision: history.revision + 1,
    versions: versions.filter(v => v.source !== 'automatic' || v.pinned || ++automatic <= 50) };
}

export function initialHistory(snapshot: WorkspaceSnapshot) {
  let history: History = { counter: 0, revision: 0, versions: [] };
  for (const sql of [snapshot.parsedSql, snapshot.sql]) {
    history = updateHistory(history, { type: 'manual', body: { ...snapshot, sql }, message: 'Previous workspace' }, snapshot.savedAt);
  }
  return history;
}

export function restoredSnapshot(history: History, draft: WorkspaceSnapshot): WorkspaceSnapshot {
  const { sql, schema, dialect } = history.versions[0];
  return { ...draft, sql, schema, dialect, layout: null, parsedSql: validateSql(sql).length ? '' : sql };
}

export function isHistory(value: unknown): value is History {
  if (!value || typeof value !== 'object') return false;
  const { versions, counter, revision } = value as History;
  if (!Array.isArray(versions) || !Number.isSafeInteger(counter) || counter < 0 || counter >= Number.MAX_SAFE_INTEGER
    || !Number.isSafeInteger(revision) || revision < 0) return false;
  let previous = counter + 1;
  return versions.every(v => {
    if (!v || typeof v !== 'object' || !Number.isSafeInteger(v.number) || v.number <= 0 || v.number >= previous) return false;
    previous = v.number;
    return typeof v.sql === 'string' && !!v.sql.trim() && typeof v.message === 'string'
      && typeof v.pinned === 'boolean' && Number.isFinite(new Date(v.createdAt).getTime()) && typeof v.createdAt === 'number'
      && isRelationSchema(v.schema) && isSqlDialect(v.dialect)
      && (v.source === 'automatic' || v.source === 'manual' || (v.source === 'restore'
        && typeof v.restoredFrom === 'number' && Number.isSafeInteger(v.restoredFrom) && v.restoredFrom > 0 && v.restoredFrom < v.number));
  });
}
