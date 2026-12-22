'use client';

import { useEffect, useRef, useState } from 'react';
import { compareSqlVersions } from '../lib/lineage-comparison';
import type { AffectedOutput, ChangeType, LineageChange } from '../lib/lineage-comparison';
import type { RelationSchema } from '../lib/relation-schema';
import { sqlDialectLabels } from '../lib/sql-dialect';
import type { SqlDialect } from '../lib/sql-dialect';

type SqlComparisonProps = {
  currentSql: string;
  schema: RelationSchema;
  dialect: SqlDialect;
  onClose: () => void;
};

const changeLabel: Record<ChangeType, string> = {
  added: 'Added',
  removed: 'Removed',
  modified: 'Changed',
};

const initialChangeCount = 8;

function ChangeList({ title, changes }: { title: string; changes: LineageChange[] }) {
  const [showAll, setShowAll] = useState(false);
  if (!changes.length) return null;
  const visibleChanges = showAll ? changes : changes.slice(0, initialChangeCount);

  return (
    <section className="comparison-section">
      <h3>{title} <span>{changes.length}</span></h3>
      <ul className="comparison-list">
        {visibleChanges.map((change) => (
          <li key={change.id}>
            <div className="comparison-change-heading">
              <strong>{change.label}</strong>
              {change.detail && <small>{change.detail}</small>}
              <span className={'comparison-change ' + change.type}>{changeLabel[change.type]}</span>
            </div>
            {(change.before !== undefined || change.after !== undefined) && (
              <div className="comparison-snippets">
                <div><span>Before</span><pre><code>{change.before ?? '—'}</code></pre></div>
                <div><span>After</span><pre><code>{change.after ?? '—'}</code></pre></div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {changes.length > initialChangeCount && (
        <button className="comparison-use-current" type="button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
          {showAll ? 'Show fewer' : 'Show ' + (changes.length - initialChangeCount) + ' more'}
        </button>
      )}
    </section>
  );
}

function ValidationErrors({ id, errors }: { id: string; errors: string[] }) {
  if (!errors.length) return null;
  return (
    <ul id={id} className="comparison-validation" role="alert">
      {errors.map((error) => <li key={error}>{error}</li>)}
    </ul>
  );
}

function OutputImpacts({ impacts }: { impacts: AffectedOutput[] }) {
  if (!impacts.length) return null;
  return <section className="comparison-section comparison-impacts">
    <h3>Affected output columns <span>{impacts.length}</span></h3>
    <p>Upstream expressions or column dependencies changed for these outputs.</p>
    <div className="comparison-list">
      {impacts.map(({ id, label, changes }) => <details key={id} open={impacts.length === 1}>
        <summary><strong>{label}</strong></summary>
        <ul className="comparison-list">
          {changes.map((change) => <li key={change.id}>
            <div className="comparison-path" role="group" aria-label="Dependency path">
              {change.path.map((step, index) => <span key={index}>{index > 0 && <i aria-hidden="true">→</i>}<code>{step}</code></span>)}
            </div>
            <div className="comparison-snippets">
              <div><span>Before</span><pre><code>{change.before || '—'}</code></pre></div>
              <div><span>After</span><pre><code>{change.after || '—'}</code></pre></div>
            </div>
          </li>)}
        </ul>
      </details>)}
    </div>
  </section>;
}

export function SqlComparison({ currentSql, schema, dialect, onClose }: SqlComparisonProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const baselineEditor = useRef<HTMLTextAreaElement>(null);
  const nextEditor = useRef<HTMLTextAreaElement>(null);
  const [baselineSql, setBaselineSql] = useState('');
  const [nextSql, setNextSql] = useState(currentSql);
  const [attempt, setAttempt] = useState<ReturnType<typeof compareSqlVersions> | null>(null);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    baselineEditor.current?.focus();
    return () => element.close();
  }, []);

  function runComparison() {
    const result = compareSqlVersions(baselineSql, nextSql, schema, dialect);
    setAttempt(result);
    if (result.baselineErrors.length) baselineEditor.current?.focus();
    else if (result.nextErrors.length) nextEditor.current?.focus();
  }

  const baselineErrors = attempt?.baselineErrors ?? [];
  const nextErrors = attempt?.nextErrors ?? [];
  const comparison = attempt?.comparison;
  const totalChanges = comparison ? comparison.nodes.length + comparison.relationships.length + comparison.filters.length + comparison.outputColumns.length : 0;
  const impactCount = comparison?.affectedOutputs.length ?? 0;

  return (
    <dialog
      ref={dialog}
      className="comparison-overlay"
      aria-labelledby="comparison-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <section className="comparison-dialog">
        <header className="comparison-header">
          <div>
            <h2 id="comparison-title">Compare SQL versions</h2>
            <p>Analyzing both versions as {sqlDialectLabels[dialect]}.</p>
          </div>
          <button className="sidebar-icon-button" type="button" onClick={onClose} aria-label="Close SQL comparison">×</button>
        </header>
        <form
          onSubmit={(event) => { event.preventDefault(); runComparison(); }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.requestSubmit();
            }
          }}
        >
          <div className="comparison-editors">
            <div>
              <label htmlFor="comparison-baseline">Baseline SQL</label>
              <textarea
                id="comparison-baseline" ref={baselineEditor} value={baselineSql}
                onChange={(event) => { setBaselineSql(event.target.value); setAttempt(null); }}
                placeholder="Paste the previous version…" spellCheck={false}
                aria-invalid={baselineErrors.length > 0}
                aria-describedby={baselineErrors.length ? 'comparison-baseline-errors' : undefined}
              />
              <ValidationErrors id="comparison-baseline-errors" errors={baselineErrors} />
            </div>
            <div>
              <label htmlFor="comparison-next">New SQL</label>
              <textarea
                id="comparison-next" ref={nextEditor} value={nextSql}
                onChange={(event) => { setNextSql(event.target.value); setAttempt(null); }}
                placeholder="Paste the revised version…" spellCheck={false}
                aria-invalid={nextErrors.length > 0}
                aria-describedby={nextErrors.length ? 'comparison-next-errors' : undefined}
              />
              <ValidationErrors id="comparison-next-errors" errors={nextErrors} />
            </div>
          </div>
          <footer className="comparison-actions">
            <button className="comparison-use-current" type="button" onClick={() => { setNextSql(currentSql); setAttempt(null); }}>
              Use workspace SQL
            </button>
            <button className="run-button" type="submit" aria-keyshortcuts="Control+Enter Meta+Enter">Compare versions</button>
          </footer>
        </form>
        <div role="status" aria-atomic="true">
          {comparison && (
            <p className="comparison-summary">
              {totalChanges ? totalChanges + (totalChanges === 1 ? ' change found' : ' changes found') : !impactCount && 'No lineage changes found.'}
              {impactCount > 0 && <span>{totalChanges > 0 && ' · '}{impactCount} affected output {impactCount === 1 ? 'column' : 'columns'}</span>}
            </p>
          )}
        </div>
        {comparison && (totalChanges > 0 || impactCount > 0) && (
          <div className="comparison-results">
            <ChangeList title="Filters" changes={comparison.filters} />
            <ChangeList title="Relationships" changes={comparison.relationships} />
            <ChangeList title="Output columns" changes={comparison.outputColumns} />
            <OutputImpacts impacts={comparison.affectedOutputs} />
            <ChangeList title="Nodes" changes={comparison.nodes} />
          </div>
        )}
      </section>
    </dialog>
  );
}
