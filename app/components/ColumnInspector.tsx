'use client';

import type { ColumnImpact, ColumnLineage, DownstreamColumn } from '../lib/column-lineage';
import type { FlowNode } from '../lib/lineage-types';

type ColumnInspectorProps = {
  node: FlowNode;
  sourceColumns: { key: string; name: string }[];
  selectedColumn: number | string | null;
  direction: 'upstream' | 'downstream';
  lineage: ColumnLineage | null;
  includeControls: boolean;
  onControlsChange: (value: boolean) => void;
  impact: ColumnImpact | null;
  onSelect: (column: number | string) => void;
  onDirectionChange: (direction: 'upstream' | 'downstream') => void;
  onViewGraph: () => void;
};

function AffectedColumns({ heading, columns }: { heading: string; columns: DownstreamColumn[] }) {
  if (!columns.length) return null;
  return <>
    <h5>{heading} ({columns.length})</h5>
    <ul className="column-sources">
      {columns.map(({ nodeId, index, relation, column, isDuplicate, role }) => (
        <li key={JSON.stringify([nodeId, index])}>
          <code>{relation}.{column}</code>{role && <small> · {role}</small>}{isDuplicate && <> (column {index + 1})</>}
        </li>
      ))}
    </ul>
  </>;
}

const aggregateNotes = {
  rows: 'COUNT(*) counts input rows, including unmatched rows kept by an outer join.',
  nonNull: 'COUNT(expression) skips rows where the expression is NULL.',
  distinct: 'COUNT(DISTINCT) counts unique non-NULL values.',
  sum: 'SUM includes repeated values. A join with multiple matches can increase their contribution.',
  distinctSum: 'SUM(DISTINCT) adds each distinct non-NULL value once.',
};

export function ColumnInspector({
  node, sourceColumns, selectedColumn, direction, lineage, includeControls, onControlsChange, impact, onSelect, onDirectionChange, onViewGraph,
}: ColumnInspectorProps) {
  const isRoot = node.kind === 'source' || node.kind === 'model';
  const canChangeDirection = !isRoot && node.kind !== 'output';
  const heading = isRoot ? 'Source columns' : node.kind === 'output' ? 'Final output columns' : 'Output columns';
  const fields = isRoot && sourceColumns.length
    ? sourceColumns
    : node.fields.map(({ name }, index) => ({ name, key: isRoot ? null : index }));
  if (!isRoot && !fields.length) return null;

  return (
    <section className="inspect-section selected-fields-section">
      <div className="section-title"><h3>{heading}</h3><span>{fields.length}</span></div>
      {!!fields.length && <div className="field-list selected-field-list">
        {fields.map(({ name, key }, index) => {
          const content = <code title={name}>{name}</code>;
          return key === null
            ? <div key={index}>{content}</div>
            : (
              <button key={key} type="button" aria-pressed={selectedColumn === key} onClick={() => onSelect(key)}>
                {content}
              </button>
            );
        })}
      </div>}
      {selectedColumn === null && (
        <p className="column-note">
          {isRoot
            ? sourceColumns.length ? 'Select a source column to see which projections depend on it.' : 'Add a local schema to trace source columns that could not be identified.'
            : 'Select a column to trace its sources.'}
        </p>
      )}
      {canChangeDirection && selectedColumn !== null && (
        <div className="column-direction" role="group" aria-label="Column trace direction">
          <button className="history-button" type="button" aria-pressed={direction === 'upstream'} onClick={() => onDirectionChange('upstream')}>Upstream</button>
          <button className="history-button" type="button" aria-pressed={direction === 'downstream'} onClick={() => onDirectionChange('downstream')}>Downstream</button>
        </div>
      )}
      {lineage && (
        <div className="column-details" aria-live="polite">
          <h4>Column lineage</h4>
          {!!lineage.controls.length && <div className="column-direction" role="group" aria-label="Graph dependencies">
            <button type="button" className="history-button" aria-pressed={!includeControls} onClick={() => onControlsChange(false)}>Direct</button>
            <button type="button" className="history-button" aria-pressed={includeControls} onClick={() => onControlsChange(true)}>All dependencies</button>
          </div>}
          <code className="column-expression">{lineage.expression}</code>
          {lineage.aggregates.map(kind => <p key={kind}>{aggregateNotes[kind]}</p>)}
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
          {!!lineage.controls.length && <>
            <h5>Row and window dependencies</h5>
            <ul className="column-sources">
              {lineage.controls.map(({ role, relation, column }, index) =>
                <li key={index}>{role} · <code>{relation}.{column}</code></li>)}
            </ul>
          </>}
          {!!lineage.controlIssues.length && <details>
            <summary>Unresolved row dependencies ({lineage.controlIssues.length})</summary>
            <ul className="column-issues">{lineage.controlIssues.map(({ context, reason }, index) =>
              <li key={index}><code>{context}</code><span>{reason}</span></li>)}</ul>
          </details>}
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
          {!lineage.sources.length && !lineage.aggregates.length && !lineage.unresolved.length && <p>No source columns in this expression.</p>}
          <button className="history-button view-column-graph" type="button" onClick={onViewGraph}>View on graph</button>
        </div>
      )}
      {impact && (
        <div className="column-details" aria-live="polite">
          <h4>Downstream column impact</h4>
          <AffectedColumns heading="Affected final outputs" columns={impact.affected.filter(({ isOutput }) => isOutput)} />
          <AffectedColumns heading="Affected intermediate columns" columns={impact.affected.filter(({ isOutput }) => !isOutput)} />
          {!impact.affected.length && <p>No downstream column dependencies found.</p>}
          {impact.hasUnresolved && <p>Some downstream expressions could not be fully resolved. Additional columns may be affected.</p>}
          <button className="history-button view-column-graph" type="button" onClick={onViewGraph}>View on graph</button>
        </div>
      )}
    </section>
  );
}
