import { useMemo, useRef, useState } from 'react';
import { sqlDiff } from '../lib/sql-diff';
import type { compareGraph } from '../lib/lineage-comparison';

export function SqlDiff({ before, after }: { before: string; after: string }) {
  const [ignore, setIgnore] = useState(false);
  const [unified, setUnified] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const position = useRef(-1);
  const { rows, added, removed, limited } = useMemo(() => sqlDiff(before, after, ignore), [before, after, ignore]);
  function jump(direction: number) {
    const groups = container.current?.querySelectorAll<HTMLElement>('[data-hunk]');
    if (!groups?.length) return;
    position.current = position.current < 0 && direction < 0 ? groups.length - 1 : (position.current + direction + groups.length) % groups.length;
    const group = groups[position.current];
    group.focus({ preventScroll: true });
    group.scrollIntoView({ block: 'center' });
  }

  return <section className="comparison-section" aria-label="SQL diff">
    <div className="diff-controls">
      <strong>+{added} added · −{removed} removed</strong>
      <label><input type="checkbox" checked={ignore} onChange={e => { position.current = -1; setIgnore(e.target.checked); }} /> Ignore whitespace</label>
      <label><input type="checkbox" checked={unified} onChange={e => setUnified(e.target.checked)} /> Unified</label>
      <button disabled={!added && !removed} onClick={() => jump(-1)}>Previous change</button>
      <button disabled={!added && !removed} onClick={() => jump(1)}>Next change</button>
    </div>
    {limited && <p>Large diff. Showing the full replacement.</p>}
    <div ref={container} className="sql-diff">
      {rows.map(({ before, after, changed }, index) => <div key={index} className={unified ? 'unified' : 'split'}
        data-hunk={changed && !rows[index - 1]?.changed ? true : undefined} tabIndex={-1}>
        {(!unified || (changed && before)) && <code className={changed && before ? 'removed' : ''}><b>{before?.number} {changed && before && '−'}</b>{before?.text}</code>}
        {(!unified || after) && <code className={changed && after ? 'added' : ''}><b>{after?.number} {changed && '+'}</b>{after?.text}</code>}
      </div>)}
    </div>
  </section>;
}

type Graph = ReturnType<typeof compareGraph>;
type Item = Graph['edges'][number] | Graph['nodes'][number];
const labels = { added: 'Added', removed: 'Removed', modified: 'Modified' };

export function GraphDiff({ graph }: { graph: Graph }) {
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [selected, setSelected] = useState<Item>();
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const edges = graph.edges.filter(edge => !onlyChanges || edge.type || nodes.get(edge.from)?.type || nodes.get(edge.to)?.type);
  const connected = new Set(edges.flatMap(edge => [edge.from, edge.to]));
  function itemButton(item: Item, name: string) {
    return <button className={item.type ?? 'unchanged'} aria-pressed={item === selected} onClick={() => setSelected(item)}>
      <small>{item.type ? labels[item.type] : 'Unchanged'}</small>{name}
    </button>;
  }
  function nodeButton(id: string) {
    const node = nodes.get(id)!;
    return itemButton(node, node.label);
  }
  return <section className="comparison-section" aria-label="Graph diff">
    <div className="diff-controls">
      <label><input type="checkbox" checked={onlyChanges} onChange={e => { setOnlyChanges(e.target.checked); setSelected(undefined); }} /> Show changes only</label>
      <span className="added">+ Added</span><span className="removed">− Removed</span><span className="modified">~ Modified</span><span>Unchanged</span>
    </div>
    {graph.columns.length > 0 && <div className="diff-controls">
      <strong>Output columns</strong>
      {graph.columns.map((column, index) => <span key={index} className={column.type === 'rows' || column.type === 'upstream' ? 'modified' : column.type}>
        {column.label} · {column.type === 'rows' ? 'Rows may change' : column.type === 'upstream' ? 'Upstream change' : column.type}
      </span>)}
    </div>}
    <div className="graph-diff">
      {edges.map(edge => <div key={edge.id}>
        {nodeButton(edge.from)}
        {itemButton(edge, '── ' + edge.description + ' ──▶')}
        {nodeButton(edge.to)}
      </div>)}
      {graph.nodes.filter(n => !connected.has(n.id) && (!onlyChanges || n.type)).map(n => <div key={n.id}>{nodeButton(n.id)}</div>)}
    </div>
    {onlyChanges && !edges.length && !graph.nodes.some(n => n.type) && <p>No graph changes.</p>}
    {selected && <div className="comparison-snippets">
      <div><span>Before</span><pre>{selected.before ?? '—'}</pre></div>
      <div><span>After</span><pre>{selected.after ?? '—'}</pre></div>
    </div>}
  </section>;
}
