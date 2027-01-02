'use client';

import { useEffect, useRef, useState } from 'react';
import type { ComparisonPair } from './VersionHistory';
import { GraphDiff, SqlDiff } from './VersionDiff';
import { compareSqlVersions } from '../lib/lineage-comparison';
import type { AffectedOutput, ChangeType, LineageChange, LineageComparison } from '../lib/lineage-comparison';
import type { RelationSchema } from '../lib/relation-schema';
import { sqlDialectLabels } from '../lib/sql-dialect';
import type { SqlDialect } from '../lib/sql-dialect';

type SqlComparisonProps = {
  pair?: ComparisonPair;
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

function DependencyPath({ path }: { path: string[] }) {
  return <div className="comparison-path" role="group" aria-label="Dependency path">
    {path.map((step, index) => <span key={index}>{index > 0 && <i aria-hidden="true">→</i>}<code>{step}</code></span>)}
  </div>;
}

function PotentialOutputs({ outputs }: { outputs: LineageComparison['potentialOutputs'] }) {
  const [showAll, setShowAll] = useState(false);
  if (!outputs.length) return null;
  const hasWildcard = outputs.some(({ label }) => label === '*');
  return (
    <section className="comparison-section comparison-impacts comparison-potential" aria-label="Potential row impact">
      <h3>Potential row impact {!hasWildcard && <span>{outputs.length}</span>}</h3>
      <p>Different rows may contribute to these outputs. QLineage compares SQL without running it.</p>
      <ul>
        {(showAll ? outputs : outputs.slice(0, initialChangeCount)).map(({ label, expression }, index) => (
          <li key={index}>
            <strong>{label}</strong>
            {expression && expression !== label && <code>{expression}</code>}
          </li>
        ))}
      </ul>
      {hasWildcard && <p>Some wildcard columns could not be listed individually.</p>}
      {outputs.length > initialChangeCount && (
        <button className="comparison-use-current" type="button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
          {showAll ? 'Show fewer' : 'Show ' + (outputs.length - initialChangeCount) + ' more'}
        </button>
      )}
    </section>
  );
}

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
            {change.impact && (
              <div className="comparison-reason">
                {change.impact.reason}
                {change.impact.path.length > 1 && <DependencyPath path={change.impact.path} />}
              </div>
            )}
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
            {change.windowChanged && <p className="comparison-reason">Window definition changed</p>}
            <DependencyPath path={change.path} />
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

export function SqlComparison({ pair, currentSql, schema, dialect, onClose }: SqlComparisonProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const baselineEditor = useRef<HTMLTextAreaElement>(null);
  const nextEditor = useRef<HTMLTextAreaElement>(null);
  const [baselineSql, setBaselineSql] = useState(pair?.baseline.sql ?? '');
  const [nextSql, setNextSql] = useState(pair?.next.sql ?? currentSql);
  const [workspaceNext, setWorkspaceNext] = useState(false);

  const baseline = pair?.baseline;
  const revision = workspaceNext ? undefined : pair?.next;
  function analyze() {
    return compareSqlVersions(baselineSql, nextSql, revision?.schema ?? schema, revision?.dialect ?? dialect,
      baseline?.schema ?? schema, baseline?.dialect ?? dialect);
  }
  const [attempt, setAttempt] = useState<ReturnType<typeof compareSqlVersions> | null>(() => pair ? analyze() : null);

  const [view, setView] = useState(attempt && !attempt.comparison ? 'SQL diff' : 'Impact analysis');
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    baselineEditor.current?.focus();
    return () => element.close();
  }, []);

  function runComparison() {
    const result = analyze();
    setView(result.comparison ? 'Impact analysis' : 'SQL diff');
    setAttempt(result);
    if (result.baselineErrors.length) baselineEditor.current?.focus();
    else if (result.nextErrors.length) nextEditor.current?.focus();
  }

  const baselineErrors = attempt?.baselineErrors ?? [];
  const nextErrors = attempt?.nextErrors ?? [];
  const comparison = attempt?.comparison;
  const missingSchemas = attempt?.missingSchemas ?? [];
  const totalChanges = comparison ? comparison.nodes.length + comparison.relationships.length + comparison.filters.length + comparison.rowChanges.length + comparison.outputColumns.length : 0;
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
            {baseline ? <p>v{baseline.number} ({sqlDialectLabels[baseline.dialect]}) → {revision?.number ? 'v' + revision.number : 'Draft'} ({sqlDialectLabels[revision?.dialect ?? dialect]})</p>
            : <p>Analyzing both versions as {sqlDialectLabels[dialect]}.</p>}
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
            <button className="comparison-use-current" type="button" onClick={() => { setWorkspaceNext(true); setNextSql(currentSql); setAttempt(null); }}>
              Use workspace SQL
            </button>
            <button className="run-button" type="submit" aria-keyshortcuts="Control+Enter Meta+Enter">Compare versions</button>
          </footer>
        </form>
        {attempt && <div className="diff-controls comparison-section">
          {['SQL diff', 'Impact analysis', 'Graph diff'].map(name => <button key={name} aria-pressed={view === name}
            disabled={!comparison && name !== 'SQL diff'} onClick={() => setView(name)}>{name}</button>)}
        </div>}
        {attempt && view === 'SQL diff' && <SqlDiff before={baselineSql} after={nextSql} />}
        {attempt?.graph && view === 'Graph diff' && <GraphDiff graph={attempt.graph} />}
        <div role="status" aria-atomic="true">
          {comparison && (
            <p className="comparison-summary">
              {totalChanges ? totalChanges + (totalChanges === 1 ? ' change found' : ' changes found') : !impactCount && !missingSchemas.length && 'No lineage changes found.'}
              {impactCount > 0 && <span>{totalChanges > 0 && ' · '}{impactCount} {impactCount === 1 ? 'output has' : 'outputs have'} upstream changes</span>}
              {missingSchemas.length > 0 && <span> Comparison incomplete. Add schema for {missingSchemas.join(', ')} to expand * and verify column positions.</span>}
              {comparison.potentialOutputs.length > 0 && <span> · Rows may change</span>}
            </p>
          )}
        </div>
        {view === 'Impact analysis' && comparison && (totalChanges > 0 || impactCount > 0) && (
          <div className="comparison-results">
            <PotentialOutputs outputs={comparison.potentialOutputs} />
            <ChangeList title="Filters" changes={comparison.filters} />
            <ChangeList title="Relationships" changes={comparison.relationships} />
            <ChangeList title="Row selection and ordering" changes={comparison.rowChanges} />
            <ChangeList title="Output columns" changes={comparison.outputColumns} />
            <OutputImpacts impacts={comparison.affectedOutputs} />
            <ChangeList title="Nodes" changes={comparison.nodes} />
          </div>
        )}
      </section>
    </dialog>
  );
}
