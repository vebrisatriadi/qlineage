export type GraphViewport = {
  zoom: number;
  offset: { x: number; y: number };
};

export type WorkspaceLayout = {
  viewport: GraphViewport;
  nodePositions: Record<string, { x: number; y: number }>;
};

export type WorkspaceSnapshot = {
  version: 1;
  sql: string;
  parsedSql: string;
  layout: WorkspaceLayout | null;
  savedAt: number;
};

const databaseName = 'qlineage-workspace';
const storeName = 'snapshots';
const snapshotKey = 'active';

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

export function parseWorkspaceSnapshot(value: string): WorkspaceSnapshot | null {
  try {
    const parsed = JSON.parse(value) as Partial<WorkspaceSnapshot>;
    if (parsed.version !== 1 || typeof parsed.sql !== 'string' || typeof parsed.parsedSql !== 'string') return null;
    if (parsed.layout !== null && !isLayout(parsed.layout)) return null;
    return {
      version: 1,
      sql: parsed.sql,
      parsedSql: parsed.parsedSql,
      layout: parsed.layout || null,
      savedAt: isFiniteNumber(parsed.savedAt) ? parsed.savedAt : Date.now(),
    };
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

export async function loadWorkspace(): Promise<WorkspaceSnapshot | null> {
  const database = await openDatabase();
  try {
    const value = await new Promise<unknown>((resolve, reject) => {
      const request = database.transaction(storeName, 'readonly').objectStore(storeName).get(snapshotKey);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return value && typeof value === 'object' ? parseWorkspaceSnapshot(JSON.stringify(value)) : null;
  } finally {
    database.close();
  }
}

export async function saveWorkspace(snapshot: WorkspaceSnapshot) {
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore(storeName).put(snapshot, snapshotKey);
    });
  } finally {
    database.close();
  }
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
