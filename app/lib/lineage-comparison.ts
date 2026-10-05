import type { ColumnInfo, FlowEdge, FlowNode, ParseResult } from './lineage-types';

export type ChangeType = 'added' | 'removed' | 'modified';

export type LineageChange = {
  label: string;
  type: ChangeType;
  detail?: string;
};

export type LineageComparison = {
  nodes: LineageChange[];
  relationships: LineageChange[];
  outputColumns: LineageChange[];
};

function normalize(value?: string) {
  return (value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function nodeKey(node: FlowNode) {
  return `${node.kind}:${normalize(node.label)}`;
}

function nodeSignature(node: FlowNode) {
  const fields = node.fields.map((field) => `${normalize(field.name)}:${normalize(field.type)}`).sort().join('|');
  return `${node.isRecursive}|${fields}|${normalize(node.sql)}`;
}

function edgeKey(edge: FlowEdge) {
  return `${normalize(edge.from)}>${normalize(edge.to)}`;
}

function edgeSignature(edge: FlowEdge) {
  return `${edge.kind}|${normalize(edge.condition)}|${(edge.joinColumns || []).map(normalize).sort().join('|')}`;
}

function compareEntities<T>(
  previous: T[],
  current: T[],
  key: (item: T) => string,
  signature: (item: T) => string,
  describe: (item: T) => { label: string; detail?: string },
): LineageChange[] {
  const previousByKey = new Map(previous.map((item) => [key(item), item]));
  const currentByKey = new Map(current.map((item) => [key(item), item]));
  const changes: LineageChange[] = [];

  currentByKey.forEach((item, itemKey) => {
    const oldItem = previousByKey.get(itemKey);
    const description = describe(item);
    if (!oldItem) changes.push({ ...description, type: 'added' });
    else if (signature(oldItem) !== signature(item)) changes.push({ ...description, type: 'modified' });
  });

  previousByKey.forEach((item, itemKey) => {
    if (!currentByKey.has(itemKey)) changes.push({ ...describe(item), type: 'removed' });
  });

  return changes.sort((left, right) => left.label.localeCompare(right.label));
}

function outputColumns(result: ParseResult) {
  return result.nodes.find((node) => node.kind === 'output')?.fields || [];
}

function columnKey(column: ColumnInfo) {
  return normalize(column.name);
}

function columnSignature(column: ColumnInfo) {
  return normalize(column.type);
}

export function compareLineage(previous: ParseResult, current: ParseResult): LineageComparison {
  return {
    nodes: compareEntities(
      previous.nodes,
      current.nodes,
      nodeKey,
      nodeSignature,
      (node) => ({ label: node.label, detail: node.kind === 'output' ? 'output' : node.kind }),
    ),
    relationships: compareEntities(
      previous.edges,
      current.edges,
      edgeKey,
      edgeSignature,
      (edge) => ({ label: `${edge.from} → ${edge.to}`, detail: edge.kind === 'from' ? 'dependency' : `${edge.kind} join` }),
    ),
    outputColumns: compareEntities(
      outputColumns(previous),
      outputColumns(current),
      columnKey,
      columnSignature,
      (column) => ({ label: column.name, detail: column.type }),
    ),
  };
}
