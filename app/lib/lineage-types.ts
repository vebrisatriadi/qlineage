export type NodeKind = 'source' | 'model' | 'cte' | 'subquery' | 'output';
export type JoinKind = 'from' | 'filter' | 'left' | 'inner' | 'cross' | 'right' | 'full' | 'recursive';

export type ColumnInfo = {
  name: string;
};

export type ProjectionInput = { parts: string[]; ordinal?: number; usingEnd?: number; location?: { nodeId: string; index: number } };

export type AggregateKind = 'rows' | 'nonNull' | 'distinct' | 'sum' | 'distinctSum';

export type ColumnProjection = {
  aggregates?: AggregateKind[];
  name: string;
  identifier?: string;
  expression: string;
  inputs: ProjectionInput[];
  controls?: (ProjectionInput & { role: string })[];
  exclude?: string[];
  replacements?: ColumnProjection[];
  renames?: [string, string][];
  wildcard?: string[];
  issue?: string;
};

export type ProjectionScope = {
  columns: ColumnProjection[];
  relations: { nodeId: string; qualifiers: string[]; usingKeys?: string[]; outer?: boolean; membershipOnly?: boolean }[];
  incomplete: boolean;
  mergesJoinColumns?: boolean;
  using?: string[];
  columnAliases?: string[];
  set?: { ids: string[]; operators: string[]; orderKeys?: string[] };
};

export type FlowNode = {
  id: string;
  label: string;
  sqlIdentifier?: string;
  writeKind?: string;
  statementRange?: { start: number; end: number };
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
  relationIssues: { nodeId: string; reason: string }[];
  sourceColumns?: Map<string, string[]>;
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
