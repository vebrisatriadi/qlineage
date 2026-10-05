'use client';

import { useEffect, useMemo, useState } from 'react';
import { compareLineage } from '../lib/lineage-comparison';
import type { ChangeType, LineageChange } from '../lib/lineage-comparison';
import type { ParseResult } from '../lib/lineage-types';

type SqlComparisonProps = {
  currentSql: string;
  parseSql: (sql: string) => ParseResult;
  onClose: () => void;
};

const changeLabel: Record<ChangeType, string> = {
  added: 'Added',
  removed: 'Removed',
  modified: 'Changed',
};

function ChangeList({ title, changes }: { title: string; changes: LineageChange[] }) {
  const visibleChanges = changes.slice(0, 8);
  return <section className="comparison-section">
    <div className="comparison-section-head"><h3>{title}</h3><span>{changes.length}</span></div>
    {changes.length ? <ul className="comparison-list">
      {visibleChanges.map((change) => <li key={`${change.type}-${change.label}`}>
        <b className={`comparison-change ${change.type}`}>{changeLabel[change.type]}</b>
        <span><strong>{change.label}</strong>{change.detail && <small>{change.detail}</small>}</span>
      </li>)}
      {changes.length > visibleChanges.length && <li className="comparison-more">+{changes.length - visibleChanges.length} more changes</li>}
    </ul> : <p className="comparison-empty">No structural changes found.</p>}
  </section>;
}

export function SqlComparison({ currentSql, parseSql, onClose }: SqlComparisonProps) {
  const [baselineSql, setBaselineSql] = useState('');
  const [nextSql, setNextSql] = useState(currentSql);
  const [hasCompared, setHasCompared] = useState(false);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  const comparison = useMemo(() => {
    if (!hasCompared || !baselineSql.trim() || !nextSql.trim()) return null;
    return compareLineage(parseSql(baselineSql), parseSql(nextSql));
  }, [baselineSql, hasCompared, nextSql, parseSql]);

  const totalChanges = comparison ? comparison.nodes.length + comparison.relationships.length + comparison.outputColumns.length : 0;
  const canCompare = Boolean(baselineSql.trim() && nextSql.trim());

  return <div className="comparison-overlay" role="presentation" onMouseDown={onClose}>
    <section className="comparison-dialog" role="dialog" aria-modal="true" aria-labelledby="comparison-title" onMouseDown={(event) => event.stopPropagation()}>
      <header className="comparison-header">
        <div><span className="eyebrow">CLIENT-SIDE ANALYSIS</span><h2 id="comparison-title">Compare SQL versions</h2><p>See lineage and output-schema changes before you replace a query.</p></div>
        <button className="sidebar-icon-button" onClick={onClose} aria-label="Close SQL comparison" title="Close comparison">×</button>
      </header>
      <div className="comparison-editors">
        <label><span>BASELINE SQL</span><textarea value={baselineSql} onChange={(event) => { setBaselineSql(event.target.value); setHasCompared(false); }} placeholder="Paste the previous version…" spellCheck={false} /></label>
        <label><span>NEW SQL</span><textarea value={nextSql} onChange={(event) => { setNextSql(event.target.value); setHasCompared(false); }} placeholder="Paste the revised version…" spellCheck={false} /></label>
      </div>
      <footer className="comparison-actions">
        <button className="comparison-use-current" onClick={() => { setNextSql(currentSql); setHasCompared(false); }}>Use workspace SQL</button>
        <button className="run-button" onClick={() => setHasCompared(true)} disabled={!canCompare}>Compare versions</button>
      </footer>
      {hasCompared && !comparison && <p className="comparison-validation">Add both SQL versions to compare them.</p>}
      {comparison && <div className="comparison-results" aria-live="polite">
        <div className="comparison-summary"><strong>{totalChanges ? `${totalChanges} lineage changes found` : 'No lineage changes found'}</strong><span>{comparison.nodes.filter((change) => change.type === 'added').length} added · {comparison.nodes.filter((change) => change.type === 'removed').length} removed · {comparison.nodes.filter((change) => change.type === 'modified').length} changed nodes</span></div>
        <div className="comparison-grid">
          <ChangeList title="Nodes" changes={comparison.nodes} />
          <ChangeList title="Relationships" changes={comparison.relationships} />
          <ChangeList title="Output columns" changes={comparison.outputColumns} />
        </div>
      </div>}
    </section>
  </div>;
}
