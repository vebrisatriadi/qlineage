export type NodeKind = 'source' | 'model' | 'cte' | 'subquery' | 'output';
export type JoinKind = 'from' | 'filter' | 'left' | 'inner' | 'cross' | 'right' | 'full' | 'recursive';

export type ColumnInfo = {
  name: string;
  type: string;
  inferred: boolean;
};

export type ProjectionInput = { parts: string[] };

export type ColumnProjection = {
  name: string;
  identifier?: string;
  expression: string;
  inputs: ProjectionInput[];
  issue?: string;
};

export type ProjectionScope = {
  columns: ColumnProjection[];
  relations: { nodeId: string; qualifiers: string[] }[];
  incomplete: boolean;
};

export type FlowNode = {
  id: string;
  label: string;
  kind: NodeKind;
  isRecursive: boolean;
  sql: string;
  columns: number;
  fields: ColumnInfo[];
  joinFields: string[];
  row: number;
  x: number;
  y: number;
};

export type FlowEdge = {
  id: string;
  from: string;
  to: string;
  kind: JoinKind;
  condition?: string;
  joinClauses?: { operator: string; condition?: string }[];
  joinColumns?: string[];
  sourceAlias?: string;
};

export type ParseResult = {
  nodes: FlowNode[];
  edges: FlowEdge[];
  projections: Map<string, ProjectionScope>;
  cteCount: number;
  joinCount: number;
  recursiveCount: number;
};

export const kindLabel: Record<NodeKind, string> = {
  source: 'SOURCE',
  model: 'DBT MODEL',
  cte: 'CTE',
  subquery: 'SUBQUERY',
  output: 'OUTPUT',
};

export function breakableIdentifier(value: string) {
  return value.replace(/_/g, '_\u200b');
}
