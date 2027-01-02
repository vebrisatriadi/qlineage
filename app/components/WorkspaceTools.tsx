'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { parseRelationSchema } from '../lib/relation-schema';
import type { RelationSchema } from '../lib/relation-schema';
import type { WorkspaceAction, WorkspaceLibrary } from '../lib/workspace-storage';

export function WorkspaceDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return <dialog ref={dialog} className="comparison-overlay" aria-labelledby="workspace-dialog-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="comparison-dialog workspace-dialog">
      <header className="comparison-header">
        <h2 id="workspace-dialog-title">{title}</h2>
        <button className="sidebar-icon-button" type="button" aria-label={`Close ${title.toLowerCase()}`} onClick={onClose}>×</button>
      </header>
      {children}
    </section>
  </dialog>;
}

export function SchemaDialog({ schema, catalogName, onCatalog, onSave, onClose }: {
  schema: RelationSchema; catalogName?: string; onCatalog?: () => void; onSave: (schema: RelationSchema) => void; onClose: () => void }) {
  const [text, setText] = useState(() => Object.keys(schema).length ? JSON.stringify(schema, null, 2) : '');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);

  function applySchema() {
    const parsed = text.trim() ? parseRelationSchema(text) : {};
    if (parsed) onSave(parsed);
    else {
      setError('Enter a JSON object with one list of unique column names per relation.');
      input.current?.focus();
    }
  }

  return <WorkspaceDialog title="Local schema" onClose={onClose}>
    <form className="workspace-dialog-content" onSubmit={(event) => { event.preventDefault(); applySchema(); }}>
      {onCatalog && <div className="workspace-dialog-actions">
        <label>{catalogName ? 'Shared catalog · ' + catalogName : 'Query schema only'}</label>
        <button type="button" className="comparison-use-current" disabled={reading} onClick={() => {
          const current = Object.keys(schema).length ? JSON.stringify(schema, null, 2) : '';
          if (text !== current && !window.confirm('Discard unapplied local schema edits?')) return;
          onCatalog();
        }}>Schema Catalog</button>
      </div>}
      {catalogName && <p>Each table below overrides its entire shared definition. Remove a table here to inherit it again.</p>}
      <p id="schema-help">Use the exact relation names shown on the graph and list columns in source order. This schema is saved with the query in this browser.</p>
      <label htmlFor="workspace-schema">Schema JSON</label>
      <textarea id="workspace-schema" ref={input} value={text} rows={8} spellCheck={false}
        placeholder={'{\n  "orders": ["id", "user_id", "amount"],\n  "users": ["id", "email"]\n}'}
        onChange={(event) => { setText(event.target.value); setError(''); }}
        disabled={reading} aria-invalid={Boolean(error)} aria-describedby={error ? 'schema-help schema-error' : 'schema-help'} />
      {error && <p className="workspace-form-error" id="schema-error" role="alert">{error}</p>}
      <div className="workspace-dialog-actions">
        <label className="upload-button">Import JSON<input type="file" accept=".json,application/json" disabled={reading} onChange={async (event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          setReading(true);
          try {
            setText(await file.text());
            setError('');
          } catch {
            setError('This schema file could not be read.');
          } finally {
            setReading(false);
          }
        }} /></label>
        {text && <button className="comparison-use-current" type="button" disabled={reading} onClick={() => { setText(''); setError(''); }}>Clear</button>}
        <button className="run-button" type="submit" disabled={reading}>Apply schema</button>
      </div>
    </form>
  </WorkspaceDialog>;
}

const maxQueryNameLength = 80;

export function QueryDialog({ library, onAction, onClose }: { library: WorkspaceLibrary; onAction: (action: WorkspaceAction) => Promise<void>; onClose: () => void }) {
  const [mode, setMode] = useState<'list' | 'create' | 'rename' | 'delete'>('list');
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const nameInput = useRef<HTMLInputElement>(null);
  const activeQuery = library.queries.find(({ id }) => id === library.activeId);

  useEffect(() => { nameInput.current?.focus(); }, [mode]);

  async function run(action: WorkspaceAction) {
    setPending(true);
    setError('');
    try {
      await onAction(action);
    } catch (failure) {
      setError(failure instanceof Error && failure.name === 'Error' ? failure.message : 'The local query could not be saved. Try again or download a backup.');
      setPending(false);
    }
  }

  return <WorkspaceDialog title="Saved queries" onClose={() => { if (!pending) onClose(); }}>
    <div className="workspace-dialog-content" aria-busy={pending}>
      {mode === 'list' && <>
        <ul className="saved-query-list">
          {library.queries.map((query) => <li key={query.id}>
            <button type="button" aria-current={query.id === library.activeId} disabled={pending || query.id === library.activeId}
              onClick={() => void run({ type: 'open', id: query.id })}>
              <span>{query.name}</span>{query.id === library.activeId && <small>Current</small>}
            </button>
          </li>)}
        </ul>
        <div className="workspace-dialog-actions">
          <button className="comparison-use-current" type="button" disabled={pending || library.queries.length < 2} onClick={() => { setError(''); setMode('delete'); }}>Delete current</button>
          <button className="comparison-use-current" type="button" disabled={pending} onClick={() => { setError(''); setName(activeQuery?.name ?? ''); setMode('rename'); }}>Rename</button>
          <button className="run-button" type="button" disabled={pending} onClick={() => { setError(''); setName(''); setMode('create'); }}>New query</button>
        </div>
      </>}
      {(mode === 'create' || mode === 'rename') && <form className="workspace-query-form" onSubmit={(event) => {
        event.preventDefault();
        if (name.trim() && !pending) void run({ type: mode, name: name.trim() });
      }}>
        <label htmlFor="workspace-query-name">Query name</label>
        <input id="workspace-query-name" ref={nameInput} value={name} onChange={(event) => setName(event.target.value)} maxLength={maxQueryNameLength} required disabled={pending} />
        <div className="workspace-dialog-actions">
          <button className="comparison-use-current" type="button" disabled={pending} onClick={() => { setError(''); setMode('list'); }}>Back</button>
          <button className="run-button" type="submit" disabled={pending || !name.trim()}>{mode === 'create' ? 'Create query' : 'Save name'}</button>
        </div>
      </form>}
      {mode === 'delete' && <>
        <p>Delete <strong>{activeQuery?.name}</strong> and its SQL, graph layout, schema and entire version history from this browser?</p>
        <div className="workspace-dialog-actions">
          <button className="comparison-use-current" type="button" disabled={pending} onClick={() => { setError(''); setMode('list'); }}>Back</button>
          <button className="run-button delete-query-button" type="button" disabled={pending} onClick={() => void run({ type: 'delete' })}>Delete query</button>
        </div>
      </>}
      {error && <p className="workspace-form-error" role="alert">{error}</p>}
    </div>
  </WorkspaceDialog>;
}
