import { catalogSchema, schemaChanges } from '../lib/schema-catalog';
import type { SchemaCatalog } from '../lib/schema-catalog';
import { useEffect, useMemo, useState } from 'react';
import { WorkspaceDialog } from './WorkspaceTools';
import { downloadWorkspaceBackup, queryHistory } from '../lib/workspace-storage';
import type { WorkspaceSnapshot } from '../lib/workspace-storage';
import { sameVersion } from '../lib/query-history';
import type { History, HistoryAction, QueryVersion, VersionBody } from '../lib/query-history';
import { sqlDialectLabels } from '../lib/sql-dialect';

export type ComparisonPair = { baseline: QueryVersion; next: VersionBody & { number?: number } };

type Props = {
  queryId: string;
  draft: WorkspaceSnapshot;
  catalog?: SchemaCatalog;
  localSchema: WorkspaceSnapshot["schema"];
  save: boolean;
  onClose: () => void;
  onCompare: (pair: ComparisonPair) => void;
  onRestore: (action: { type: 'restore'; number: number }, revision: number) => Promise<void>;
};

export function VersionHistory({ queryId, draft, catalog, localSchema, save, onClose, onCompare, onRestore }: Props) {
  const [history, setHistory] = useState<History>();
  const [selectedNumber, setNumber] = useState<number>();
  const [target, setTarget] = useState(0);
  const [filter, setFilter] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const versions = history?.versions ?? [];
  const term = filter.trim().toLowerCase();
  const visible = versions.filter(v => v.message.toLowerCase().includes(term));
  const selected = visible.find(v => v.number === selectedNumber) ?? visible[0];
  const next = versions.find(v => v.number === target);
  const size = useMemo(() => history ? new Blob([JSON.stringify(history)]).size : 0, [history]);
  const differences = selected && catalog ? schemaChanges(catalogSchema(catalog), selected.schema) : [];
  const duplicate = sameVersion(versions[0], draft);

  useEffect(() => {
    let active = true;
    queryHistory(queryId).then(({ history }) => {
      if (active) setHistory(history);
    }).catch(() => { if (active) setError('Could not load history. Reopen History to retry.'); });
    return () => { active = false; };
  }, [queryId]);

  async function apply(action: HistoryAction) {
    if (!history || busy) return;
    setBusy(true);
    setError('');
    try {
      if (action.type === 'restore') {
        if (window.confirm('Restore v' + action.number + '? Your current SQL will be preserved in history.' +
          (differences.length ? ' Review local overrides for ' + differences.map(d => d.table).join(', ') + '.' : ''))) {
          await onRestore({ type: action.type, number: action.number }, history.revision);
        }
        return;
      }
      const result = await queryHistory(queryId, { action, revision: history.revision });
      setHistory(result.history);
      if (action.type === 'manual') onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save changes. Check browser storage.');
    } finally {
      setBusy(false);
    }
  }

  return <WorkspaceDialog title={save ? 'Save version' : 'Version history'} onClose={() => { if (!busy) onClose(); }}>
    <div className="workspace-dialog-content version-panel">
      {error && <p role="alert">{error}</p>}
      {!history && !error && <p>Loading versions…</p>}
      {history && save && <form onSubmit={event => {
        event.preventDefault();
        if (!duplicate && draft.sql.trim()) void apply({ type: 'manual', body: draft, message });
      }}>
        {duplicate ? <p>Already saved as v{versions[0].number}. Edit the note in History.</p> : <>
          <label>Version note (optional)
            <input autoFocus maxLength={240} value={message} placeholder="What changed?" onChange={event => setMessage(event.target.value)} />
          </label>
          <button className="run-button" disabled={busy || !draft.sql.trim()}>Save version</button>
        </>}
      </form>}
      {history && !save && <>
        <p>{versions.length} versions · {(size / 1024).toFixed(1)} KB locally</p>
        {versions.length > 0 && <input type="search" aria-label="Search version notes" placeholder="Search version notes" onChange={e => setFilter(e.target.value)} />}
        {!visible.length && <p>{versions.length ? 'No matching versions.' : 'Visualize SQL or save a version to start history.'}</p>}
        <div className="version-list">
          {visible.map(v => <button key={v.number} aria-pressed={v === selected} onClick={() => setNumber(v.number)}>
            <strong>v{v.number} {v.pinned && '· Pinned'} {sameVersion(v, draft) && v === versions[0] && '· Current'}</strong>
            <span>{v.message || sqlDialectLabels[v.dialect]}</span>
            <small>{v.source} · {new Date(v.createdAt).toLocaleString()}</small>
          </button>)}
        </div>
        {selected && <>
          <strong>v{selected.number} · {sqlDialectLabels[selected.dialect]}</strong>
          <pre>{selected.sql}</pre>
          {differences.length > 0 && <details open>
            <summary>Schema differences from {catalog?.name}</summary>
            {differences.map(({ table }) => <p key={table}><strong>{table}</strong> · Catalog [{catalogSchema(catalog)[table]?.join(', ') ?? 'absent'}] → v{selected.number} [{selected.schema[table]?.join(', ') ?? 'absent'}]</p>)}
            <p>Restore keeps previous definitions as query overrides. New catalog tables continue to be inherited.</p>
          </details>}
          {selected.restoredFrom && <small>Restored from v{selected.restoredFrom}</small>}
          <form key={selected.number} onSubmit={e => {
            e.preventDefault();
            void apply({ type: 'edit', number: selected.number, message: String(new FormData(e.currentTarget).get('note')) });
          }}>
            <input aria-label="Version note" placeholder="Version note" name="note" defaultValue={selected.message} maxLength={240} />
            <button disabled={busy}>Update note</button>
          </form>
          <div className="workspace-dialog-actions">
            <button disabled={busy} onClick={() => void apply({ type: 'pin', number: selected.number })}>{selected.pinned ? 'Unpin' : 'Pin'}</button>
            <button disabled={busy} onClick={() => {
              if (window.confirm('Delete v' + selected.number + ' permanently?')) void apply({ type: 'delete', number: selected.number });
            }}>Delete version</button>
            <button disabled={busy} onClick={() => void apply({ type: 'restore', number: selected.number })}>Restore v{selected.number}</button>
          </div>
          <div className="workspace-dialog-actions">
            <label>Compare v{selected.number} with
              <select value={next === selected ? 0 : next?.number ?? 0} onChange={e => setTarget(Number(e.target.value))}>
                <option value={0}>Current draft</option>
                {versions.filter(v => v !== selected).map(v => <option key={v.number} value={v.number}>v{v.number}</option>)}
              </select>
            </label>
            <button className="run-button" onClick={() => onCompare({ baseline: selected, next: next && next !== selected ? next : draft })}>Compare versions</button>
          </div>
        </>}
        <div className="workspace-dialog-actions">
          <button onClick={() => downloadWorkspaceBackup({ ...draft, schema: localSchema, catalog, savedAt: Date.now(), history })}>Backup with history</button>
          <button disabled={busy || !versions.some(v => v.source === 'automatic' && !v.pinned)} onClick={() => {
            if (window.confirm('Delete all unpinned automatic versions?')) void apply({ type: 'clear' });
          }}>Clear automatic history</button>
        </div>
      </>}
    </div>
  </WorkspaceDialog>;
}
