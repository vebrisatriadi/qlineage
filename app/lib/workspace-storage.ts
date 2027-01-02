import { catalogSchema, effectiveSchema, isCatalog, restoreOverrides } from './schema-catalog.ts';
import type { SchemaCatalog } from './schema-catalog.ts';
import { initialHistory, isHistory, restoredSnapshot, sameVersion, updateHistory } from './query-history.ts';
import type { History, HistoryAction } from './query-history.ts';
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
  catalogId?: string;
  savedAt: number;
};

export type WorkspaceQuery = { id: string; name: string };
export type WorkspaceLibrary = { activeId: string; queries: WorkspaceQuery[]; catalogs?: SchemaCatalog[] };
export type WorkspaceSelection = { library: WorkspaceLibrary; snapshot: WorkspaceSnapshot };
export type CatalogDraft = WorkspaceQuery & { snapshot: WorkspaceSnapshot };
export type CatalogReview = { catalog: SchemaCatalog; drafts: CatalogDraft[] };
type QueryBackup = { snapshot: WorkspaceSnapshot; history: History; catalog?: SchemaCatalog };
export type WorkspaceAction =
  | { type: 'link'; catalogId?: string; schema: RelationSchema; revision?: number }
  | { type: 'catalog'; name: string; schema: RelationSchema; review?: CatalogReview }
  | { type: 'importCatalog'; catalog: SchemaCatalog; queries: (QueryBackup & { name: string })[] }
  | { type: 'open'; id: string; reviewed?: string }
  | { type: 'create'; name: string; backup?: QueryBackup }
  | { type: 'rename'; name: string }
  | { type: 'delete' };

const databaseName = 'qlineage-workspace';
const storeName = 'snapshots';
const libraryKey = 'library';
const legacySnapshotKey = 'active';
const historyKey = (id: string) => 'history:' + id;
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
  if (snapshot.catalogId !== undefined && (typeof snapshot.catalogId !== 'string' || !snapshot.catalogId.trim())) return null;
  return {
    version: 2, sql: snapshot.sql, parsedSql: snapshot.parsedSql, layout: snapshot.layout,
    dialect,
    ...(typeof snapshot.catalogId === 'string' && snapshot.catalogId && { catalogId: snapshot.catalogId }),
    schema: snapshot.version === 2 ? snapshot.schema! : {},
    savedAt: isFiniteNumber(snapshot.savedAt) ? snapshot.savedAt : 0,
  };
}

export function parseHistoryBackup(text: string) {
  try {
    const data = JSON.parse(text);
    const snapshot = readSnapshot(data);
    if (!snapshot || data.version !== 2 || !isHistory(data.history) || data.catalogBackup !== undefined) return null;
    if (data.catalog !== undefined && (!isCatalog(data.catalog) || data.catalog.id !== snapshot.catalogId)) return null;
    if (snapshot.catalogId && !data.catalog) return null;
    return { snapshot, history: data.history as History, catalog: data.catalog as SchemaCatalog | undefined };
  } catch {
    return null;
  }
}

export function parseWorkspaceSnapshot(value: string): WorkspaceSnapshot | null {
  try {
    const data = JSON.parse(value);
    if (data && typeof data === 'object' && 'history' in data && (data.version !== 2 || !isHistory(data.history))) return null;
    if (data?.catalogId && isCatalog(data.catalog) && data.catalog.id === data.catalogId && !data.history) {
      const snapshot = readSnapshot(data);
      if (!snapshot) return null;
      return { ...snapshot, catalogId: undefined, schema: effectiveSchema(snapshot.schema, catalogSchema(data.catalog)) };
    }
    if (data && typeof data === 'object' && ('catalogId' in data || 'catalog' in data || 'catalogBackup' in data)) return null;
    return readSnapshot(data);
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

function migrateHistory(store: IDBObjectStore, id: string, snapshot: WorkspaceSnapshot) {
  const key = historyKey(id);
  const request = store.getKey(key);
  request.onsuccess = () => {
    if (request.result === undefined) store.put(initialHistory(snapshot), key);
  };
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
          if (snapshot) {
            migrateHistory(store, library.activeId, snapshot);
            done({ library, snapshot });
          }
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
        migrateHistory(store, migrated.activeId, snapshot);
        if (recovered) store.delete(legacySnapshotKey);
        done({ library: migrated, snapshot });
      };
    };
  });
}

export function saveWorkspace(id: string, snapshot: WorkspaceSnapshot, expected?: number) {
  return writeTransaction<boolean>((store, done, fail) => {
    const key = queryKey(id);
    const previous = store.get(key);
    previous.onsuccess = () => {
      const stored = readSnapshot(previous.result);
      if (!stored) {
        fail('This query is no longer available in local storage.');
        return;
      }
      const canSave = expected === undefined ? stored.savedAt <= snapshot.savedAt : stored.savedAt === expected;
      if (canSave) store.put(snapshot, key);
      done(canSave);
    };
  });
}

export function manageWorkspaceQuery(id: string, draft: WorkspaceSnapshot | null, action: WorkspaceAction, expected?: number) {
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
        if ((expected !== undefined && stored.savedAt !== expected) || (draft && draft.savedAt < stored.savedAt)) {
          fail('A newer draft was saved in another tab. Try again or download a backup of this draft.');
          return;
        }
        const snapshot = draft ?? stored;
        const finish = (activeId: string, queries: WorkspaceQuery[], activeSnapshot: WorkspaceSnapshot) => {
          const updated = { ...library, activeId, queries };
          store.put(updated, libraryKey);
          done({ library: updated, snapshot: activeSnapshot });
        };
        if (action.type !== 'delete' && snapshot !== stored) store.put(snapshot, queryKey(id));
        const catalogs = library.catalogs ?? [];
        const attach = (catalogId: string | undefined, schema: RelationSchema) => {
          const linked = { ...snapshot, schema, catalogId, savedAt: Math.max(Date.now(), snapshot.savedAt + 1) };
          store.put(linked, queryKey(id));
          finish(id, library.queries, linked);
        };
        switch (action.type) {
          case 'link': {
            const selected = catalogs.find(c => c.id === action.catalogId);
            if (action.catalogId && (!selected || selected.revisions.length !== action.revision)) {
              return fail('Catalog changed in another tab. Reopen Schema and retry.');
            }
            attach(action.catalogId, action.schema);
            break;
          }
          case 'catalog': {
            const revision = { schema: action.schema, savedAt: Date.now() };
            if (!action.review) {
              if (!action.name.trim() || catalogs.some(c => c.name.toLowerCase() === action.name.trim().toLowerCase())) {
                return fail('Choose a unique catalog name.');
              }
              const created = { name: action.name.trim(), id: crypto.randomUUID(), revisions: [revision] };
              library.catalogs = [...catalogs, created];
              attach(created.id, snapshot.schema);
              break;
            }
            const review = action.review;
            const catalog = catalogs.find(c => c.id === review.catalog.id);
            const conflict = 'The catalog or a saved draft changed in another tab. Preview again.';
            if (!catalog || catalog.revisions.length !== review.catalog.revisions.length) return fail(conflict);
            readCatalogDrafts(store, library, id, snapshot, catalog.id, drafts => {
              if (drafts.length !== review.drafts.length || drafts.some(({ id, snapshot }, i) => {
                const prior = review.drafts[i];
                return id !== prior.id || snapshot.sql !== prior.snapshot.sql || snapshot.dialect !== prior.snapshot.dialect
                  || JSON.stringify(snapshot.schema) !== JSON.stringify(prior.snapshot.schema);
              })) return fail(conflict);
              catalog.revisions.unshift(revision);
              finish(id, library.queries, snapshot);
            }, fail);
            break;
          }
          case 'importCatalog': {
            const catalog = { ...action.catalog, id: crypto.randomUUID(), name: action.catalog.name + ' (imported)' };
            library.catalogs = [...catalogs, catalog];
            const queries = [...library.queries];
            let first: WorkspaceSelection | undefined;
            for (const item of action.queries) {
              const key = crypto.randomUUID();
              const copy = { ...item.snapshot, catalogId: catalog.id, savedAt: Date.now() };
              store.put(copy, queryKey(key));
              store.put(item.history, historyKey(key));
              queries.push({ id: key, name: item.name + ' (imported)' });
              first ??= { library: { activeId: key, queries }, snapshot: copy };
            }
            finish(first?.library.activeId ?? id, queries, first?.snapshot ?? snapshot);
            break;
          }
          case 'create': {
            const next = action.backup ? { ...action.backup.snapshot, savedAt: Date.now() } : emptySnapshot();
            if (action.backup?.catalog) {
              const copy = { ...action.backup.catalog, id: crypto.randomUUID(), name: action.backup.catalog.name + ' (imported)' };
              library.catalogs = [...catalogs, copy];
              next.catalogId = copy.id;
            }
            store.put(action.backup?.history ?? initialHistory(next), historyKey(newId));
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
              if (action.type === 'delete') {
                store.delete(queryKey(id));
                store.delete(historyKey(id));
              }
              if (action.type === 'open' && action.reviewed !== undefined && action.reviewed !== next.sql) {
                return fail('Draft changed. Preview again to locate the reference.');
              }
              migrateHistory(store, targetId, next);
              finish(targetId, queries, next);
            };
            break;
          }
        }
      };
    };
  });
}

export function queryHistory(id: string, change?: { action: HistoryAction; revision?: number; catalogRevision?: number; draft?: WorkspaceSnapshot; expected?: number }) {
  return writeTransaction<{ history: History; restored?: WorkspaceSnapshot }>((store, done, fail) => {
    const current = store.get(queryKey(id));
    current.onsuccess = () => {
      const stored = readSnapshot(current.result);
      if (!stored) return fail('Query unavailable. Reload the workspace.');
      const request = store.get(historyKey(id));
      request.onsuccess = () => {
        const history = request.result ?? initialHistory(stored);
        if (!isHistory(history)) return fail('Cannot read local version history.');
        if (!change) return done({ history });
        if ((change.revision !== undefined && history.revision !== change.revision)
          || (change.expected !== undefined && change.expected !== stored.savedAt)) {
          return fail('Another tab saved changes. Back up your draft and reopen the query.');
        }
        try {
          const { action, draft } = change;
          let next = history;
          let restored: WorkspaceSnapshot | undefined;
          if (action.type === 'restore') {
            if (!draft) return fail('The current draft is required for restore.');
            if (draft.sql.trim() && !sameVersion(history.versions[0], draft)) {
              next = updateHistory(next, { type: 'manual', body: draft, message: 'Draft before restore' });
            }
            next = updateHistory(next, action);
            restored = restoredSnapshot(next, draft);
            if (draft.catalogId !== stored.catalogId) return fail('The catalog link changed. Reopen this query before restoring.');
            if (stored.catalogId) {
              const index = store.get(libraryKey);
              const snapshot = restored;
              index.onsuccess = () => {
                const catalog = (index.result as WorkspaceLibrary).catalogs?.find(c => c.id === stored.catalogId);
                if (!catalog || catalog.revisions.length !== change.catalogRevision) return fail('Catalog changed. Reload before restoring.');
                snapshot.schema = restoreOverrides(snapshot.schema, catalogSchema(catalog), stored.schema);
                store.put(snapshot, queryKey(id));
              };
            } else {
              store.put(restored, queryKey(id));
            }
          } else {
            next = updateHistory(history, action);
          }
          if (next !== history) store.put(next, historyKey(id));
          done({ history: next, restored });
        } catch {
          fail('Unable to update history. Reopen History and try again.');
        }
      };
    };
  });
}

export function downloadWorkspaceBackup(snapshot: (WorkspaceSnapshot & { history?: History; catalog?: SchemaCatalog })
  | { catalogBackup: 1; catalog: SchemaCatalog; queries: (QueryBackup & { name: string })[] }) {
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'catalogBackup' in snapshot ? 'qlineage-catalog.json' : 'qlineage-workspace.json';
  link.click();
  URL.revokeObjectURL(url);
}

function readCatalogDrafts(store: IDBObjectStore, library: WorkspaceLibrary, activeId: string, draft: WorkspaceSnapshot,
  catalogId: string, done: (drafts: CatalogDraft[]) => void, fail: (message: string) => void) {
  let pending = library.queries.length;
  const drafts: CatalogDraft[] = [];
  if (!pending) return done(drafts);
  for (const query of library.queries) {
    const request = store.get(queryKey(query.id));
    request.onsuccess = () => {
      const stored = readSnapshot(request.result);
      if (!stored) return fail('Unable to read a saved query. Reload the workspace.');
      if (query.id === activeId && stored.savedAt > draft.savedAt &&
        (stored.sql !== draft.sql || stored.catalogId !== draft.catalogId || stored.dialect !== draft.dialect
          || JSON.stringify(stored.schema) !== JSON.stringify(draft.schema))) {
        return fail('A newer draft was saved in another tab. Reload to review its changes.');
      }
      const snapshot = query.id === activeId ? draft : stored;
      if (snapshot.catalogId === catalogId) drafts.push({ ...query, snapshot });
      if (!--pending) done(drafts);
    };
  }
}

export function reviewCatalog(activeId: string, draft: WorkspaceSnapshot, catalog: SchemaCatalog, exportHistory = false) {
  return writeTransaction<CatalogReview & { queries: (QueryBackup & { name: string })[] }>((store, done, fail) => {
    const index = store.get(libraryKey);
    index.onsuccess = () => {
      const library = index.result as WorkspaceLibrary;
      if (!library?.queries.some(q => q.id === activeId)) return fail('This query is no longer available.');
      const latest = library.catalogs?.find(c => c.id === catalog.id);
      if (!latest || latest.revisions.length !== catalog.revisions.length) return fail('Catalog changed in another tab. Reload to review the latest revision.');
      readCatalogDrafts(store, library, activeId, draft, catalog.id, drafts => {
        const queries: (QueryBackup & { name: string })[] = [];
        if (!exportHistory || !drafts.length) return done({ catalog: latest, drafts, queries });
        for (const { id, name, snapshot } of drafts) {
          const request = store.get(historyKey(id));
          request.onsuccess = () => {
            const history = request.result ?? initialHistory({ ...snapshot, schema: effectiveSchema(snapshot.schema, catalogSchema(latest)) });
            if (!isHistory(history)) return fail('Unreadable history for ' + name);
            queries.push({ name, snapshot, history });
            if (queries.length === drafts.length) done({ catalog: latest, drafts, queries });
          };
        }
      }, fail);
    };
  });
}

export function parseCatalogBackup(text: string): Extract<WorkspaceAction, { type: 'importCatalog' }> | null {
  try {
    const data = JSON.parse(text);
    if (data.catalogBackup !== 1 || !isCatalog(data.catalog) || !Array.isArray(data.queries)) return null;
    const queries = [];
    for (const query of data.queries) {
      const snapshot = readSnapshot(query.snapshot);
      if (!snapshot || snapshot.catalogId !== data.catalog.id || typeof query.name !== 'string'
        || !query.name.trim() || !isHistory(query.history)) return null;
      queries.push({ name: query.name, snapshot, history: query.history as History });
    }
    return { type: 'importCatalog', catalog: data.catalog, queries };
  } catch {
    return null;
  }
}
