'use client';

import type { ColumnLineage } from '../lib/column-lineage';
import type { FlowNode } from '../lib/lineage-types';

type ColumnInspectorProps = {
  node: FlowNode;
  selectedIndex: number | null;
  lineage: ColumnLineage | null;
  onSelect: (index: number) => void;
  onViewGraph: () => void;
};

export function ColumnInspector({ node, selectedIndex, lineage, onSelect, onViewGraph }: ColumnInspectorProps) {
  if (!node.fields.length) return null;

  const isRoot = node.kind === 'source' || node.kind === 'model';
  const heading = isRoot ? 'Referenced columns' : node.kind === 'output' ? 'Final output columns' : 'Output columns';

  return (
    <section className="inspect-section selected-fields-section">
      <div className="section-title"><h3>{heading}</h3><span>{node.fields.length}</span></div>
      <div className="field-list selected-field-list">
        {node.fields.map((field, index) => {
          const content = <>
            <code title={field.name}>{field.name}</code>
            <span className={field.inferred ? '' : 'unknown'}>{field.type}</span>
          </>;
          return isRoot
            ? <div key={index}>{content}</div>
            : (
              <button key={index} type="button" aria-pressed={selectedIndex === index} onClick={() => onSelect(index)}>
                {content}
              </button>
            );
        })}
      </div>
      {!isRoot && !lineage && <p className="type-note">Select a column to trace its sources.</p>}
      {lineage && (
        <div className="column-details" aria-live="polite">
          <h4>Column lineage</h4>
          <code className="column-expression">{lineage.expression}</code>
          {!!lineage.sources.length && (
            <>
              <h5>Source columns</h5>
              <ul className="column-sources">
                {lineage.sources.map(({ relation, column }) => (
                  <li key={JSON.stringify([relation, column])}><code>{relation}.{column}</code></li>
                ))}
              </ul>
            </>
          )}
          {!!lineage.unresolved.length && (
            <>
              <h5>{lineage.sources.length ? 'Partially resolved' : 'Unresolved'}</h5>
              <ul className="column-issues">
                {lineage.unresolved.map(({ context, reason }) => (
                  <li key={JSON.stringify([context, reason])}><code>{context}</code><span>{reason}</span></li>
                ))}
              </ul>
            </>
          )}
          {!lineage.sources.length && !lineage.unresolved.length && <p>No source columns in this expression.</p>}
          <button className="history-button view-column-graph" type="button" onClick={onViewGraph}>View on graph</button>
        </div>
      )}
    </section>
  );
}
