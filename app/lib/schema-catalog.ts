import type { RelationSchema } from './relation-schema.ts';
import { isRelationSchema } from './relation-schema.ts';

export type CatalogRevision = { schema: RelationSchema; savedAt: number };
export type SchemaCatalog = { id: string; name: string; revisions: CatalogRevision[] };

export function catalogSchema(catalog?: SchemaCatalog) {
  return catalog?.revisions[0].schema ?? {};
}

export function effectiveSchema(local: RelationSchema, shared: RelationSchema): RelationSchema {
  return { ...shared, ...local };
}

// Preserve only the tables that need a local definition to replay this version.
export function restoreOverrides(saved: RelationSchema, shared: RelationSchema, local: RelationSchema) {
  return Object.fromEntries(Object.entries(saved).filter(([table, fields]) =>
    Object.hasOwn(local, table) || !Object.hasOwn(shared, table) || !sameColumns(fields, shared[table])));
}

export function isCatalog(value: unknown): value is SchemaCatalog {
  if (!value || typeof value !== 'object') return false;
  const { id, name, revisions } = value as SchemaCatalog;
  return typeof id === 'string' && !!id.trim() && typeof name === 'string' && !!name.trim()
    && Array.isArray(revisions) && revisions.length > 0
    && revisions.every(r => r && Number.isFinite(r.savedAt) && isRelationSchema(r.schema));
}

function sameColumns(a: string[], b: string[]) {
  return a.length === b.length && a.every((field, index) => field === b[index]);
}

export type TableChange = {
  table: string;
  added: string[];
  removed: string[];
  reordered: boolean;
  created: boolean;
  dropped: boolean;
};

export function schemaChanges(before: RelationSchema, after: RelationSchema) {
  const changes: TableChange[] = [];
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const oldFields = Object.hasOwn(before, table) ? before[table] : [];
    const newFields = Object.hasOwn(after, table) ? after[table] : [];
    if (sameColumns(oldFields, newFields)) continue;
    const oldSet = new Set(oldFields);
    const newSet = new Set(newFields);
    changes.push({
      table, created: !oldFields.length, dropped: !newFields.length,
      added: newFields.filter(name => !oldSet.has(name)),
      removed: oldFields.filter(name => !newSet.has(name)),
      reordered: !sameColumns(oldFields.filter(name => newSet.has(name)), newFields.filter(name => oldSet.has(name))),
    });
  }
  return changes;
}
