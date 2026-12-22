import { isRelationSchema } from './relation-schema.ts';
import type { RelationSchema } from './relation-schema.ts';
import { defaultSqlDialect, isSqlDialect } from './sql-dialect.ts';
import type { SqlDialect } from './sql-dialect.ts';

export type GraphViewport = {
  zoom: number;
  offset: { x: number; y: number };
};

export type WorkspaceLayout = {
  viewport: GraphViewport;
  nodePositions: Record<string, { x: number; y: number }>;
};

export type WorkspaceSnapshot = {
  version: 2;
  sql: string;
  parsedSql: string;
  dialect: SqlDialect;
  layout: WorkspaceLayout | null;
  schema: RelationSchema;
  savedAt: number;
};

export type WorkspaceQuery = { id: string; name: string };
export type WorkspaceLibrary = { activeId: string; queries: WorkspaceQuery[] };
export type WorkspaceSelection = { library: WorkspaceLibrary; snapshot: WorkspaceSnapshot };
export type WorkspaceAction =
  | { type: 'open'; id: string }
  | { type: 'create'; name: string }
  | { type: 'rename'; name: string }
  | { type: 'delete' };

const databaseName = 'qlineage-workspace';
const storeName = 'snapshots';
const libraryKey = 'library';
const legacySnapshotKey = 'active';
const queryKey = (id: string) => `query:${id}`;

function emptySnapshot(): WorkspaceSnapshot {
  return { version: 2, sql: '', parsedSql: '', dialect: defaultSqlDialect, layout: null, schema: {}, savedAt: 0 };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isLayout(value: unknown): value is WorkspaceLayout {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<WorkspaceLayout>;
  if (!candidate.viewport || !candidate.nodePositions || typeof candidate.nodePositions !== 'object') return false;
  return isFiniteNumber(candidate.viewport.zoom)
    && isFiniteNumber(candidate.viewport.offset?.x)
    && isFiniteNumber(candidate.viewport.offset?.y)
    && Object.values(candidate.nodePositions).every((position) => isFiniteNumber(position?.x) && isFiniteNumber(position?.y));
}

function readSnapshot(value: unknown): WorkspaceSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const snapshot = value as Partial<Omit<WorkspaceSnapshot, 'version'>> & { version?: number };
  if ((snapshot.version !== 1 && snapshot.version !== 2) || typeof snapshot.sql !== 'string' || typeof snapshot.parsedSql !== 'string') return null;
  if (snapshot.layout !== null && !isLayout(snapshot.layout)) return null;
  if (snapshot.version === 2 && !isRelationSchema(snapshot.schema)) return null;
  const dialect = snapshot.version === 2 && snapshot.dialect !== undefined ? snapshot.dialect : defaultSqlDialect;
  if (!isSqlDialect(dialect)) return null;
  return {
    version: 2, sql: snapshot.sql, parsedSql: snapshot.parsedSql, layout: snapshot.layout,
    dialect,
    schema: snapshot.version === 2 ? snapshot.schema! : {},
    savedAt: isFiniteNumber(snapshot.savedAt) ? snapshot.savedAt : 0,
  };
}

export function parseWorkspaceSnapshot(value: string): WorkspaceSnapshot | null {
  try {
    return readSnapshot(JSON.parse(value));
  } catch {
    return null;
  }
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(storeName)) request.result.createObjectStore(storeName);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function writeTransaction<T>(run: (store: IDBObjectStore, done: (value: T) => void, fail: (message: string) => void) => void): Promise<T> {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite');
      let result: T;
      let failure: Error | undefined;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('Local storage transaction failed.'));
      run(transaction.objectStore(storeName), (value) => { result = value; }, (message) => {
        failure = new Error(message);
        transaction.abort();
      });
    });
  } finally {
    database.close();
  }
}

export function loadWorkspaceLibrary() {
  return writeTransaction<WorkspaceSelection>((store, done, fail) => {
    const index = store.get(libraryKey);
    index.onsuccess = () => {
      const library = index.result as WorkspaceLibrary | undefined;
      if (library) {
        const active = store.get(queryKey(library.activeId));
        active.onsuccess = () => {
          const snapshot = readSnapshot(active.result);
          if (snapshot) done({ library, snapshot });
          else fail('The active local query could not be read.');
        };
        return;
      }

      const legacy = store.get(legacySnapshotKey);
      legacy.onsuccess = () => {
        const recovered = readSnapshot(legacy.result);
        const snapshot = recovered ?? emptySnapshot();
        const migrated = { activeId: 'initial', queries: [{ id: 'initial', name: recovered ? 'Previous workspace' : 'Untitled query' }] };
        store.put(snapshot, queryKey(migrated.activeId));
        store.put(migrated, libraryKey);
        if (recovered) store.delete(legacySnapshotKey);
        done({ library: migrated, snapshot });
      };
    };
  });
}

export function saveWorkspace(id: string, snapshot: WorkspaceSnapshot) {
  return writeTransaction<boolean>((store, done, fail) => {
    const key = queryKey(id);
    const previous = store.get(key);
    previous.onsuccess = () => {
      const stored = readSnapshot(previous.result);
      if (!stored) {
        fail('This query is no longer available in local storage.');
        return;
      }
      const canSave = stored.savedAt <= snapshot.savedAt;
      if (canSave) store.put(snapshot, key);
      done(canSave);
    };
  });
}

export function manageWorkspaceQuery(id: string, draft: WorkspaceSnapshot | null, action: WorkspaceAction) {
  const newId = action.type === 'create' ? crypto.randomUUID() : '';
  return writeTransaction<WorkspaceSelection>((store, done, fail) => {
    const index = store.get(libraryKey);
    index.onsuccess = () => {
      const library = index.result as WorkspaceLibrary;
      if (!library?.queries.some((query) => query.id === id)) {
        fail('This query is no longer available in local storage.');
        return;
      }
      const current = store.get(queryKey(id));
      current.onsuccess = () => {
        const stored = readSnapshot(current.result);
        if (!stored) {
          fail('This query could not be read from local storage.');
          return;
        }
        if (draft && draft.savedAt < stored.savedAt && action.type !== 'delete') {
          fail('A newer draft was saved in another tab. Try again or download a backup of this draft.');
          return;
        }
        const snapshot = draft ?? stored;
        const finish = (activeId: string, queries: WorkspaceQuery[], activeSnapshot: WorkspaceSnapshot) => {
          const updated = { activeId, queries };
          store.put(updated, libraryKey);
          done({ library: updated, snapshot: activeSnapshot });
        };
        if (action.type !== 'delete' && snapshot !== stored) store.put(snapshot, queryKey(id));
        switch (action.type) {
          case 'create': {
            const next = emptySnapshot();
            store.put(next, queryKey(newId));
            finish(newId, [...library.queries, { id: newId, name: action.name }], next);
            break;
          }
          case 'rename':
            finish(id, library.queries.map((query) => query.id === id ? { id, name: action.name } : query), snapshot);
            break;
          case 'open':
          case 'delete': {
            const queries = action.type === 'delete' ? library.queries.filter((query) => query.id !== id) : library.queries;
            const targetId = action.type === 'open' ? action.id : queries[0]?.id;
            if (!queries.some((query) => query.id === targetId) || !targetId) {
              fail(action.type === 'open' ? 'The selected query is no longer available.' : 'Keep at least one local query.');
              return;
            }
            if (targetId === id) {
              finish(id, queries, snapshot);
              return;
            }
            const target = store.get(queryKey(targetId));
            target.onsuccess = () => {
              const next = readSnapshot(target.result);
              if (!next) {
                fail('The selected query could not be read from local storage.');
                return;
              }
              if (action.type === 'delete') store.delete(queryKey(id));
              finish(targetId, queries, next);
            };
            break;
          }
        }
      };
    };
  });
}

export function downloadWorkspaceBackup(snapshot: WorkspaceSnapshot) {
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'qlineage-workspace.json';
  link.click();
  URL.revokeObjectURL(url);
}
