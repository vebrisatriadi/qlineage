'use client';

import { useState } from 'react';
import { catalogSchema, effectiveSchema, schemaChanges } from '../lib/schema-catalog';
import type { SchemaCatalog } from '../lib/schema-catalog';
import { prepareImpact } from '../lib/schema-impact';
import type { ImpactReport, Rename, SqlRange } from '../lib/schema-impact';
import { parseRelationSchema } from '../lib/relation-schema';
import type { RelationSchema } from '../lib/relation-schema';
import { downloadWorkspaceBackup, reviewCatalog } from '../lib/workspace-storage';
import type { WorkspaceLibrary, WorkspaceSnapshot, WorkspaceAction, CatalogReview } from '../lib/workspace-storage';
import { WorkspaceDialog } from './WorkspaceTools';

type Props = {
  library: WorkspaceLibrary;
  draft: WorkspaceSnapshot;
  onAction: (action: WorkspaceAction) => Promise<void>;
  onJump: (id: string, sql: string, range?: SqlRange) => Promise<void>;
  onClose: () => void;
};

type Preview = { review: CatalogReview; schema: RelationSchema; reports: ImpactReport[] };

async function scanDrafts(drafts: CatalogReview['drafts'], inspect: ReturnType<typeof prepareImpact>,
  progress: (message: string) => void) {
  const reports: ImpactReport[] = [];
  // Release the UI thread between groups while scanning a large library.
  let start = performance.now();
  for (const item of drafts) {
    reports.push(inspect(item));
    if (performance.now() - start >= 32) {
      progress('Reviewed ' + reports.length + ' of ' + drafts.length + ' queries…');
      await new Promise(resolve => window.setTimeout(resolve, 0));
      start = performance.now();
    }
  }
  return reports;
}

function Reports({ reports, jump }: { reports: ImpactReport[]; jump: Props['onJump'] }) {
  const [status, setStatus] = useState('');
  const counts = new Map<string, number>();
  for (const report of reports) counts.set(report.status, (counts.get(report.status) ?? 0) + 1);
  return <section className="catalog-results">
    <h3>Schema impact · {reports.length} linked queries</h3>
    {!reports.length && <p>No saved queries use this catalog yet.</p>}
    <div className="diff-controls">
      <button type="button" aria-pressed={!status} onClick={() => setStatus('')}>All</button>
      {[...counts].map(([key, count]) => <button type="button" key={key} aria-pressed={status === key}
        onClick={() => setStatus(key)}>{key} ({count})</button>)}
    </div>
    {reports.filter(r => !status || r.status === status).map(report => <article key={report.id}>
      <header><strong>{report.name}</strong><span>{report.status}</span></header>
      {report.overrides.length > 0 && <p>Local override · {report.overrides.join(', ')}</p>}
      {report.outputs.length > 0 && <p>Outputs · {report.outputs.join(', ')}</p>}
      {report.findings.map(({ description, range }) => <button key={description} type="button"
        className="catalog-reference" onClick={() => void jump(report.id, report.sql, range)}>
        {description} <small>{range ? 'Line ' + report.sql.slice(0, range.from).split('\n').length : 'Open SQL'} ↗</small>
      </button>)}
      {report.warnings.length > 0 && <details open>
        <summary>Review required · {report.warnings.length}</summary>
        {report.warnings.map(warning => <p key={warning}>{warning}</p>)}
      </details>}
      {!report.findings.length && <button type="button" className="comparison-use-current" onClick={() => void jump(report.id, report.sql)}>Open query</button>}
    </article>)}
  </section>;
}

export function CatalogDialog({ library, draft, onAction, onClose, onJump }: Props) {
  const catalogs = library.catalogs ?? [];
  const [id, setId] = useState(draft.catalogId ?? '');
  const [creating, setCreating] = useState(!catalogs.length);
  const [name, setName] = useState('');
  const catalog = catalogs.find(item => item.id === id);
  const linked = !!catalog && id === draft.catalogId;
  const current = catalogSchema(catalog);
  const [text, setText] = useState(() => JSON.stringify(catalogSchema(catalog), null, 2));
  const [filter, setFilter] = useState('');
  const [fieldTarget, setFieldTarget] = useState<{ table: string; field: string }>();
  const [replacement, setReplacement] = useState('');
  const [renames, setRenames] = useState<Rename[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const query = library.queries.find(item => item.id === library.activeId);
  const local = draft.schema;
  const term = filter.trim().toLowerCase();
  const rows = Object.entries(effectiveSchema(local, current)).filter(([table, fields]) =>
    [table, ...fields].some(value => value.toLowerCase().includes(term)));
  const proposed = parseRelationSchema(text);
  const changes = proposed ? schemaChanges(current, proposed) : [];

  function edit(value: string) {
    setError('');
    setPreview(undefined);
    setFieldTarget(undefined);
    setRenames([]);
    setText(value);
  }
  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not save changes. Check browser storage.');
      setPreview(undefined);
    } finally {
      setBusy(false);
      setProgress('');
    }
  }
  function choose(next?: SchemaCatalog) {
    setId(next?.id ?? '');
    setCreating(false);
    edit(JSON.stringify(catalogSchema(next), null, 2));
  }
  function rename(table: string, from: string, to: string) {
    setPreview(undefined);
    const rest = renames.filter(r => r.table !== table || r.from !== from);
    setRenames(to ? [...rest, { table, from, to }] : rest);
  }
  function simulateRename() {
    if (!fieldTarget || !proposed) return;
    const { table, field } = fieldTarget;
    const next = replacement.trim();
    if (!next || proposed[table].includes(next)) {
      setError('Enter a new, unique column name.');
      return;
    }
    const fields = proposed[table].map(item => item === field ? next : item);
    setText(JSON.stringify({ ...proposed, [table]: fields }, null, 2));
    setFieldTarget(undefined);
    setError('');
    rename(table, field, next);
  }
  async function previewChanges() {
    if (!catalog || !proposed) return;
    const review = await reviewCatalog(library.activeId, draft, catalog);
    const inspect = prepareImpact(current, proposed, renames);
    const reports = await scanDrafts(review.drafts, inspect, setProgress);
    setPreview({ review, schema: proposed, reports });
  }
  const close = () => { if (!busy) onClose(); };
  return <WorkspaceDialog title="Schema Catalog" onClose={close}>
    <div className="workspace-dialog-content catalog-panel">
      <fieldset disabled={busy} aria-label="Catalog settings and impact">
        <label>Catalog for {query?.name}
          <select value={creating ? 'create' : id} onChange={e => {
            if (e.target.value === 'create') {
              setCreating(true);
              setId('');
              edit('{}');
            } else choose(catalogs.find(c => c.id === e.target.value));
          }}>
            <option value="">Query schema only</option>
            {catalogs.map(c => <option key={c.id} value={c.id}>{c.name} · r{c.revisions.length}{c.id === draft.catalogId && ' · Linked'}</option>)}
            <option value="create">Create catalog…</option>
          </select>
        </label>
        {!creating && id !== (draft.catalogId ?? '') && <button type="button" className="run-button"
          onClick={() => void run(() => onAction({ type: 'link', catalogId: catalog?.id, revision: catalog?.revisions.length, schema: local }))}>
          {catalog ? 'Use catalog' : 'Unlink catalog'}
        </button>}
        {creating && <label>Catalog name<input maxLength={80} placeholder="Analytics" value={name} onChange={e => setName(e.target.value)} /></label>}
        {!creating && <>
          <input type="search" aria-label="Search tables and columns" placeholder="Search tables and columns" value={filter} onChange={e => setFilter(e.target.value)} />
          {catalog && <p>Select a shared column to simulate a rename or edit the ordered JSON below.</p>}
          <div className="catalog-tables">
            {rows.map(([table, fields]) => <div key={table}>
              <strong>{table}</strong><small>{Object.hasOwn(local, table) ? 'Query override' : 'Shared catalog'}</small>
              <span>{fields.map(field => catalog && !Object.hasOwn(local, table) && proposed && Object.hasOwn(proposed, table) && proposed[table].includes(field)
                ? <button key={field} type="button" title={'Simulate a rename of ' + table + '.' + field}
                  onClick={() => { setFieldTarget({ table, field }); setReplacement(field); setPreview(undefined); }}>{field}</button>
                : <span key={field}>{field} </span>)}</span>
            </div>)}
            {!rows.length && <p>No matching tables.</p>}
          </div>
        </>}
        {fieldTarget && <div className="workspace-dialog-actions">
          <label>New name for {fieldTarget.table}.{fieldTarget.field}
            <input value={replacement} maxLength={240} onChange={event => setReplacement(event.currentTarget.value)} />
          </label>
          <button type="button" className="comparison-use-current" onClick={simulateRename}>Stage rename</button>
        </div>}
        {catalog && <div className="workspace-dialog-actions">
          <label>Load revision into preview
            <select defaultValue="" key={catalog.id} onChange={e => {
              if (e.target.value) edit(JSON.stringify(catalog.revisions[Number(e.target.value)].schema, null, 2));
              e.target.value = '';
            }}>
              <option value="">Select revision…</option>
              {catalog.revisions.map((r, index) => <option key={index} value={index}>r{catalog.revisions.length - index} · {new Date(r.savedAt).toLocaleString()}</option>)}
            </select>
          </label>
          <button type="button" className="comparison-use-current" onClick={() => void run(async () => {
            const backup = await reviewCatalog(library.activeId, draft, catalog, true);
            downloadWorkspaceBackup({ catalogBackup: 1, catalog: backup.catalog, queries: backup.queries });
          })}>Backup catalog</button>
        </div>}
        {(creating || catalog) && <>
          <label>Catalog JSON
            <textarea rows={7} spellCheck={false} value={text} onChange={event => edit(event.target.value)}
              placeholder={'{"orders":["id","amount"]}'} />
          </label>
          <div className="workspace-dialog-actions">
            <label className="upload-button">Import JSON<input type="file" accept=".json,application/json" onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void run(async () => edit(await file.text()));
            }} /></label>
            {creating ? <button type="button" className="run-button" disabled={!name.trim() || !proposed || !Object.keys(proposed).length}
              onClick={() => proposed && void run(() => onAction({ type: 'catalog', name, schema: proposed }))}>Create and link</button>
              : <button type="button" className="run-button" disabled={!changes.length || !!fieldTarget} onClick={() => void run(previewChanges)}>Preview changes</button>}
          </div>
          {!proposed && <p role="alert">Enter a JSON object with a non-empty ordered list of unique columns per table.</p>}
          {creating && <p>Creating a catalog links this query. Its local table definitions take priority.</p>}
          {catalog && !linked && <p>Preview scans saved queries linked to {catalog.name}. Link this query to include it.</p>}
          {catalog && changes.map(c => <article key={c.table}>
            <strong>{c.table}</strong>{c.created && ' · New table'}{c.dropped && ' · Removed table'}{c.reordered && ' · Column order changed'}
            {c.added.filter(f => !renames.some(r => r.table === c.table && r.to === f)).map(f => <p key={f}>Added · {f}</p>)}
            {c.removed.filter(f => !renames.some(r => r.table === c.table && r.from === f)).map(f => <p key={f}>Removed · {f}</p>)}
            {renames.filter(r => r.table === c.table).map(r => <p key={r.from}>Renamed · {r.from} → {r.to}</p>)}
            {c.removed.length > 0 && c.added.length > 0 && c.removed.map(field => <label key={field}>Confirm rename of {c.table}.{field}
              <select value={renames.find(r => r.table === c.table && r.from === field)?.to ?? ''}
                onChange={e => rename(c.table, field, e.target.value)}>
                <option value="">Treat as removal</option>
                {c.added.map(target => <option key={target} disabled={renames.some(r => r.table === c.table && r.to === target && r.from !== field)}
                  value={target}>{target}</option>)}
              </select>
            </label>)}
          </article>)}
        </>}
        {preview && catalog && <>
          <Reports reports={preview.reports} jump={(id, sql, range) => run(() => onJump(id, sql, range))} />
          <p>Apply saves revision {catalog.revisions.length + 1} of {catalog.name} for all linked queries. SQL edits are manual.</p>
          <div className="workspace-dialog-actions">
            <button type="button" className="run-button" onClick={() => void run(() => onAction({
              type: 'catalog', name: catalog.name, schema: preview.schema, review: preview.review,
            }))}>Apply changes</button>
          </div>
        </>}
      </fieldset>
      {busy && <p role="status">{progress || 'Working…'}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  </WorkspaceDialog>;
}
