import { traceColumn } from './column-lineage.ts';
import type { ProjectionLocation } from './column-lineage.ts';
import type { ColumnProjection, FlowEdge, FlowNode, ParseResult } from './lineage-types';
import { applyRelationSchema } from './relation-schema.ts';
import type { RelationSchema } from './relation-schema.ts';
import { defaultSqlDialect } from './sql-dialect.ts';
import type { SqlDialect } from './sql-dialect.ts';
import { parseSql, validateSql } from './sql-parser.ts';
import { normalizeSql } from './sql-syntax.ts';
import { comparisonScopes, isFilter } from './row-impact.ts';
import type { ComparisonScopes, RowImpact } from './row-impact';

export type ChangeType = 'added' | 'removed' | 'modified';

type ComparedItem = {
  key: string;
  label: string;
  detail?: string;
  sql?: string;
  signature: string;
  contextSql?: string;
  impact?: RowImpact;
  windowSignature?: string;
};

export type LineageChange = {
  id: string;
  label: string;
  type: ChangeType;
  detail?: string;
  before?: string;
  after?: string;
  impact?: RowImpact;
};

export type LineageComparison = {
  nodes: LineageChange[];
  relationships: LineageChange[];
  filters: LineageChange[];
  rowChanges: LineageChange[];
  potentialOutputs: { label: string; expression?: string }[];
  outputColumns: LineageChange[];
  affectedOutputs: AffectedOutput[];
};

export type AffectedOutput = {
  id: string;
  label: string;
  changes: { id: string; path: string[]; before: string; after: string; windowChanged?: boolean }[];
};

function indexItems<T extends { key: string }>(items: T[]) {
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
    const showContext = old && next && (old.contextSql || next.contextSql) && normalizeSql(old.sql) === normalizeSql(next.sql);
    const impact = next?.impact?.kind === 'rows' ? next.impact : old?.impact ?? next?.impact;
    changes.push({
      id,
      label: item.label,
      type: !old ? 'added' : !next ? 'removed' : 'modified',
      detail: old && next && old.windowSignature !== next.windowSignature ? 'Window definition changed' : detail,
      ...(impact && { impact }),
      before: showContext ? old.contextSql ?? old.sql : old?.sql,
      after: showContext ? next.contextSql ?? next.sql : next?.sql,
    });
  }
  return changes.sort((left, right) => left.label.localeCompare(right.label));
}

function nodeKey(node: FlowNode) {
  return JSON.stringify([node.kind, node.label.toLowerCase()]);
}

function nodesOf(result: ParseResult): ComparedItem[] {
  return result.nodes.map((node) => {
    const fields = node.fields.map(({ name }) => name.toLowerCase()).sort();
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

function relationshipsOf(result: ParseResult, scopes: ComparisonScopes): ComparedItem[] {
  const nodes = new Map(result.nodes.map((node) => [node.id, node]));
  return result.edges.map((edge) => {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    const sql = edgeSnippet(edge);
    const impact = edge.joinClauses?.length ? scopes.get(edge.to)?.impact('JOIN') : undefined;
    if (impact && edge.kind === 'left') {
      impact.reason = 'The ON condition controls matches and repetitions. LEFT JOIN keeps unmatched left rows with NULLs on the right. A WHERE filter can remove those rows.';
    }
    if (impact && result.projections.get(edge.to)?.columns.some(column => column.aggregates?.includes('sum'))) {
      impact.reason += ' Multiple matches can repeat a value in SUM() even when the formula stays the same.';
    }
    return {
      key: JSON.stringify([from ? nodeKey(from) : edge.from, to ? nodeKey(to) : edge.to]),
      label: (from?.label ?? edge.from) + ' → ' + (to?.label ?? edge.to),
      detail: edge.kind === 'from' ? 'Dependency' : edge.kind === 'filter' ? 'Filter subquery' : edge.kind === 'recursive' ? 'Recursive dependency' : undefined,
      sql,
      signature: JSON.stringify([edge.kind, normalizeSql(sql)]),
      impact,
    };
  });
}

function clausesOf(result: ParseResult, scopes: ComparisonScopes) {
  const filters: ComparedItem[] = [];
  const rows: ComparedItem[] = [];
  for (const node of result.nodes) {
    const scope = scopes.get(node.id)!;
    const branchCount = scope.clauses.filter(({ clause }) => clause === 'SET').length + 1;
    for (const entry of scope.clauses) {
      const { clause, branch, sql } = entry;
      const setTail = branchCount > 1 && branch === branchCount
        && ['ORDER BY', 'LIMIT', 'OFFSET', 'FETCH'].includes(clause);
      if (clause === 'WINDOW' || (branchCount > 1 && clause !== 'SET' && !setTail)) continue;
      const items = isFilter(clause) ? filters : rows;
      const contextSql = scope.clauseContext(entry);
      items.push({
        key: JSON.stringify([nodeKey(node), clause, branch]),
        label: node.label + ' · ' + (clause === 'SET' ? 'Set operation' : clause),
        detail: clause === 'SET' ? 'Branches ' + branch + ' and ' + (branch + 1) : node.label.match(/ · (Branch \d+)$/)?.[1],
        sql,
        contextSql,
        signature: normalizeSql(contextSql ?? sql),
        impact: scope.impact(clause),
      });
    }
  }
  return { filters, rows };
}

function projectionKey(projection: ColumnProjection | undefined, name: string, index: number) {
  if (projection?.identifier) return 'name:' + normalizeSql(projection.identifier);
  if (name === '*') return '*';
  return projection ? 'position:' + index : 'name:' + normalizeSql(name);
}

function outputColumnsOf(result: ParseResult, scopes: ComparisonScopes) {
  const output = result.nodes.find((node) => node.kind === 'output');
  if (!output) return [];
  const columns = result.projections.get(output.id)?.columns;
  return output.fields.map((field, index) => {
    const projection = columns?.[index];
    const window = scopes.get(output.id)?.projectionWindows?.[index];
    const expression = window?.expression ?? projection?.expression;
    return {
      key: projectionKey(projection, field.name, index),
      index,
      label: field.name,
      sql: expression,
      signature: normalizeSql(expression),
      windowSignature: window?.signature,
    };
  });
}

function locationKey({ nodeId, index }: ProjectionLocation) {
  return JSON.stringify([nodeId, index]);
}

function impactNodeKey(node: FlowNode) {
  return [node.kind, node.sqlIdentifier ? normalizeSql(node.sqlIdentifier) : node.label];
}

function indexProjectionSteps(result: ParseResult, scopes: ComparisonScopes) {
  const nodes = new Map(result.nodes.map((node) => [node.id, node]));
  const locations = new Map<string, { id: string; label: string; expression: string; windowSignature?: string }>();
  for (const [nodeId, scope] of result.projections) {
    const node = nodes.get(nodeId);
    if (!node) continue;
    const nodeIdentity = impactNodeKey(node);
    const occurrences = new Map<string, number>();
    scope.columns.forEach((column, index) => {
      const name = projectionKey(column, column.name, index);
      const occurrence = occurrences.get(name) ?? 0;
      occurrences.set(name, occurrence + 1);
      const window = scopes.get(nodeId)?.projectionWindows?.[index];
      locations.set(locationKey({ nodeId, index }), {
        id: JSON.stringify([...nodeIdentity, name, occurrence]),
        label: node.label + '.' + column.name,
        expression: window?.expression ?? column.expression,
        windowSignature: window?.signature,
      });
    });
  }
  return { nodes, locations };
}

function outputPathSteps(result: ParseResult, root: ProjectionLocation, { nodes, locations }: ReturnType<typeof indexProjectionSteps>) {
  const trace = traceColumn(result, root.nodeId, root.index);
  const steps = new Map<string, { path: string[]; expression: string; windowSignature?: string; inputs: string; inputSignature: string }>();
  if (!trace) return { steps, fullyResolved: false };

  const upstream = new Map<string, ProjectionLocation[]>();
  const sources = new Map<string, Map<string, string>>();
  for (const dependency of trace.dependencies) {
    const key = locationKey(dependency.to);
    if (!upstream.has(key)) upstream.set(key, []);
    upstream.get(key)!.push(dependency.from);
  }
  for (const dependency of trace.sourceDependencies) {
    const key = locationKey(dependency.to);
    const node = nodes.get(dependency.nodeId);
    if (!node) continue;
    if (!sources.has(key)) sources.set(key, new Map());
    const signature = JSON.stringify([...impactNodeKey(node), normalizeSql(dependency.identifier)]);
    sources.get(key)!.set(signature, node.label + '.' + dependency.column);
  }
  const visited = new Set<string>();
  const queue = [{ location: root, downstream: [] as string[] }];
  for (const { location, downstream } of queue) {
    const key = locationKey(location);
    if (visited.has(key)) continue;
    visited.add(key);
    const step = locations.get(key);
    if (!step) continue;
    const path = [step.label, ...downstream];
    const inputs = new Map(sources.get(key));
    for (const location of upstream.get(key) ?? []) {
      const parent = locations.get(locationKey(location));
      if (parent) inputs.set(parent.id, parent.label);
      queue.push({ location, downstream: path });
    }
    steps.set(step.id, { path, expression: step.expression, windowSignature: step.windowSignature, inputs: [...inputs.values()].sort().join('\n'), inputSignature: JSON.stringify([...inputs.keys()].sort()) });
  }
  return { steps, fullyResolved: trace.unresolved.length === 0 };
}

function affectedOutputColumns(previous: ParseResult, current: ParseResult, previousScopes: ComparisonScopes, currentScopes: ComparisonScopes,
  beforeColumns: ReturnType<typeof outputColumnsOf>, afterColumns: ReturnType<typeof outputColumnsOf>) {
  const beforeByKey = indexItems(beforeColumns);
  const beforeOutput = previous.nodes.find((node) => node.kind === 'output');
  const currentOutput = current.nodes.find((node) => node.kind === 'output');
  const impacts: AffectedOutput[] = [];
  if (!beforeOutput || !currentOutput) return impacts;
  const previousSteps = indexProjectionSteps(previous, previousScopes);
  const currentSteps = indexProjectionSteps(current, currentScopes);
  for (const [id, after] of indexItems(afterColumns)) {
    const before = beforeByKey.get(id);
    if (!before || before.signature !== after.signature) continue;
    const oldTrace = outputPathSteps(previous, { nodeId: beforeOutput.id, index: before.index }, previousSteps);
    const newTrace = outputPathSteps(current, { nodeId: currentOutput.id, index: after.index }, currentSteps);
    const changes: AffectedOutput['changes'] = [];
    for (const [stepId, step] of newTrace.steps) {
      const old = oldTrace.steps.get(stepId);
      if (!old) continue;
      if (normalizeSql(old.expression) !== normalizeSql(step.expression)) {
        changes.push({ id: stepId, path: step.path, before: old.expression, after: step.expression, windowChanged: old.windowSignature !== step.windowSignature });
      } else if (oldTrace.fullyResolved && newTrace.fullyResolved && old.inputSignature !== step.inputSignature) {
        changes.push({ id: stepId, path: step.path, before: old.inputs, after: step.inputs });
      }
    }
    if (changes.length) impacts.push({ id, label: after.label, changes });
  }
  return impacts;
}

export function compareLineage(previous: ParseResult, current: ParseResult): LineageComparison {
  const previousScopes = comparisonScopes(previous);
  const currentScopes = comparisonScopes(current);
  const beforeColumns = outputColumnsOf(previous, previousScopes);
  const afterColumns = outputColumnsOf(current, currentScopes);
  const before = clausesOf(previous, previousScopes);
  const after = clausesOf(current, currentScopes);
  const filters = compareItems(before.filters, after.filters);
  const rowChanges = compareItems(before.rows, after.rows);
  const relationships = compareItems(relationshipsOf(previous, previousScopes), relationshipsOf(current, currentScopes));
  // Row membership can affect every projection, including COUNT(*) and literals.
  // Store this list once, separately from proven expression dependencies.
  const mayChangeRows = [...filters, ...rowChanges, ...relationships].some((change) => change.impact?.kind === 'rows');
  return {
    nodes: compareItems(nodesOf(previous), nodesOf(current)),
    relationships,
    filters,
    rowChanges,
    potentialOutputs: mayChangeRows ? afterColumns.map(({ label, sql }) => ({ label, expression: sql })) : [],
    outputColumns: compareItems(beforeColumns, afterColumns),
    affectedOutputs: affectedOutputColumns(previous, current, previousScopes, currentScopes, beforeColumns, afterColumns),
  };
}

function graphItems(result: ParseResult) {
  const nodes = indexItems(result.nodes.map(node => ({ key: nodeKey(node), node })));
  const keys = new Map([...nodes].map(([key, { node }]) => [node.id, key]));
  const edges = indexItems(result.edges.map(edge => ({
    key: JSON.stringify([keys.get(edge.from), keys.get(edge.to)]),
    from: keys.get(edge.from)!, to: keys.get(edge.to)!,
    description: edgeSnippet(edge) ?? edge.kind,
  })));
  return { nodes, edges };
}

export function compareGraph(previous: ParseResult, current: ParseResult, changes: LineageComparison) {
  const before = graphItems(previous);
  const after = graphItems(current);
  const nodes = new Map([...before.nodes, ...after.nodes]);
  const edges = new Map([...before.edges, ...after.edges]);
  const nodeChanges = new Map(changes.nodes.map(c => [c.id, c.type]));
  const edgeChanges = new Map(changes.relationships.map(c => [c.id, c.type]));
  return {
    columns: [
      ...changes.outputColumns.map(change => ({ label: change.label, type: change.type })),
      ...changes.affectedOutputs.map(output => ({ label: output.label, type: 'upstream' })),
      ...changes.potentialOutputs.map(output => ({ label: output.label, type: 'rows' })),
    ],
    nodes: [...nodes].map(([id, { node }]) => ({
      id, label: node.label, type: nodeChanges.get(id), kind: node.kind,
      before: before.nodes.get(id)?.node.sql, after: after.nodes.get(id)?.node.sql,
    })),
    edges: [...edges].map(([id, edge]) => ({
      id, ...edge, type: edgeChanges.get(id), before: before.edges.get(id)?.description, after: after.edges.get(id)?.description,
    })),
  };
}

export function compareSqlVersions(baselineSql: string, nextSql: string, schema: RelationSchema = {},
  dialect: SqlDialect = defaultSqlDialect, baselineSchema = schema, baselineDialect = dialect) {
  const baselineErrors = validateSql(baselineSql);
  const nextErrors = validateSql(nextSql);
  if (baselineErrors.length || nextErrors.length) return { baselineErrors, nextErrors, comparison: null, graph: null };
  const before = applyRelationSchema(parseSql(baselineSql, baselineDialect), baselineSchema);
  const after = applyRelationSchema(parseSql(nextSql, dialect), schema);
  const missingSchemas = new Set([...before.missingSchemas, ...after.missingSchemas]);
  const comparison = compareLineage(before, after);
  return { baselineErrors, nextErrors, missingSchemas: [...missingSchemas], comparison, graph: compareGraph(before, after, comparison) };
}
