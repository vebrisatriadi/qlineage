import type { FlowEdge, FlowNode, ParseResult } from './lineage-types';
import { parseSql, validateSql } from './sql-parser.ts';
import { normalizeSql, selectFilters } from './sql-syntax.ts';

export type ChangeType = 'added' | 'removed' | 'modified';

type ComparedItem = {
  key: string;
  label: string;
  detail?: string;
  sql?: string;
  signature: string;
};

export type LineageChange = {
  id: string;
  label: string;
  type: ChangeType;
  detail?: string;
  before?: string;
  after?: string;
};

export type LineageComparison = {
  nodes: LineageChange[];
  relationships: LineageChange[];
  filters: LineageChange[];
  outputColumns: LineageChange[];
};

function indexItems(items: ComparedItem[]) {
  const occurrences = new Map<string, number>();
  return new Map(items.map((item) => {
    const index = occurrences.get(item.key) ?? 0;
    occurrences.set(item.key, index + 1);
    return [JSON.stringify([item.key, index]), item];
  }));
}

function compareItems(previous: ComparedItem[], current: ComparedItem[]): LineageChange[] {
  const before = indexItems(previous);
  const after = indexItems(current);
  const changes: LineageChange[] = [];
  for (const id of new Set([...after.keys(), ...before.keys()])) {
    const old = before.get(id);
    const next = after.get(id);
    if (old && next && old.signature === next.signature) continue;
    const item = next ?? old;
    if (!item) continue;
    const detail = old?.detail && next?.detail && old.detail !== next.detail
      ? old.detail + ' → ' + next.detail
      : item.detail;
    changes.push({
      id,
      label: item.label,
      type: !old ? 'added' : !next ? 'removed' : 'modified',
      detail,
      before: old?.sql,
      after: next?.sql,
    });
  }
  return changes.sort((left, right) => left.label.localeCompare(right.label));
}

function nodeKey(node: FlowNode) {
  return JSON.stringify([node.kind, node.label.toLowerCase()]);
}

function nodesOf(result: ParseResult): ComparedItem[] {
  return result.nodes.map((node) => {
    const fields = node.fields.map(({ name, type }) => JSON.stringify([name.toLowerCase(), type])).sort();
    return {
      key: nodeKey(node),
      label: node.label,
      detail: node.kind === 'output' ? 'Final query' : node.kind,
      signature: JSON.stringify([node.isRecursive, fields, normalizeSql(node.sql)]),
    };
  });
}

function joinSnippet(operator: string, condition?: string) {
  if (!condition) return operator;
  const predicate = /^USING\s*\(/i.test(condition) ? condition : 'ON ' + condition;
  return operator + '\n' + predicate;
}

function edgeSnippet(edge: FlowEdge) {
  if (edge.joinClauses?.length) {
    return edge.joinClauses.map(({ operator, condition }) => joinSnippet(operator, condition)).join('\n\n');
  }
  if (edge.kind === 'from') return undefined;
  if (edge.kind === 'filter' || edge.kind === 'recursive') return edge.condition;
  return joinSnippet(edge.kind.toUpperCase() + ' JOIN', edge.condition);
}

function relationshipsOf(result: ParseResult): ComparedItem[] {
  const nodes = new Map(result.nodes.map((node) => [node.id, node]));
  return result.edges.map((edge) => {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    const sql = edgeSnippet(edge);
    return {
      key: JSON.stringify([from ? nodeKey(from) : edge.from, to ? nodeKey(to) : edge.to]),
      label: (from?.label ?? edge.from) + ' → ' + (to?.label ?? edge.to),
      detail: edge.kind === 'from' ? 'Dependency' : edge.kind === 'filter' ? 'Filter subquery' : edge.kind === 'recursive' ? 'Recursive dependency' : undefined,
      sql,
      signature: JSON.stringify([edge.kind, normalizeSql(sql)]),
    };
  });
}

function filtersOf(result: ParseResult): ComparedItem[] {
  return result.nodes.flatMap((node) => {
    const filters = selectFilters(node.sql);
    const hasBranches = filters.some(({ branch }) => branch > 1);
    return filters.map(({ clause, branch, sql }) => ({
      key: JSON.stringify([nodeKey(node), clause, branch]),
      label: node.label + ' · ' + clause,
      detail: hasBranches ? 'Branch ' + branch : undefined,
      sql,
      signature: normalizeSql(sql),
    }));
  });
}

function outputColumnsOf(result: ParseResult): ComparedItem[] {
  const output = result.nodes.find((node) => node.kind === 'output');
  if (!output) return [];
  const columns = result.projections.get(output.id)?.columns;
  return output.fields.map((field, index) => {
    const projection = columns?.[index];
    const identifier = projection?.identifier;
    const key = identifier ? 'name:' + normalizeSql(identifier)
      : field.name === '*' ? '*'
      : projection ? 'position:' + index
      : 'name:' + normalizeSql(field.name);
    const expression = projection?.expression;
    return {
      key,
      label: field.name,
      detail: field.type,
      sql: expression,
      signature: JSON.stringify([field.type, normalizeSql(expression)]),
    };
  });
}

export function compareLineage(previous: ParseResult, current: ParseResult): LineageComparison {
  return {
    nodes: compareItems(nodesOf(previous), nodesOf(current)),
    relationships: compareItems(relationshipsOf(previous), relationshipsOf(current)),
    filters: compareItems(filtersOf(previous), filtersOf(current)),
    outputColumns: compareItems(outputColumnsOf(previous), outputColumnsOf(current)),
  };
}

export function compareSqlVersions(baselineSql: string, nextSql: string) {
  const baselineErrors = validateSql(baselineSql);
  const nextErrors = validateSql(nextSql);
  const comparison = baselineErrors.length || nextErrors.length
    ? null
    : compareLineage(parseSql(baselineSql), parseSql(nextSql));
  return { baselineErrors, nextErrors, comparison };
}
