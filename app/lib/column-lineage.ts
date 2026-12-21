import { traceDependencies } from './graph.ts';
import type { ParseResult, ProjectionScope } from './lineage-types';
import { matchingSourceColumns } from './relation-schema.ts';
import { identifierName, qualifiedMatch, sameIdentifier } from './sql-syntax.ts';

export type ProjectionLocation = { nodeId: string; index: number };

type ColumnTrace = {
  name: string;
  columnsByNode: Map<string, Set<string>>;
  edgeIds: Set<string>;
};

type ColumnIssue = { context: string; reason: string };

export type ColumnLineage = ColumnTrace & {
  expression: string;
  sources: { relation: string; column: string }[];
  unresolved: ColumnIssue[];
  dependencies: { from: ProjectionLocation; to: ProjectionLocation }[];
  sourceDependencies: { to: ProjectionLocation; nodeId: string; column: string; identifier: string }[];
};

export type DownstreamColumn = ProjectionLocation & { column: string; relation: string; isOutput: boolean; isDuplicate: boolean };

export type ColumnImpact = ColumnTrace & {
  affected: DownstreamColumn[];
  hasUnresolved: boolean;
};

type SourceColumn = { key: string; name: string };
type ColumnInput =
  | (ProjectionLocation & { kind: 'projection'; edgeId: string })
  | (SourceColumn & { kind: 'source'; nodeId: string; identifier: string; edgeId: string });

function projectionKey({ nodeId, index }: ProjectionLocation) {
  return JSON.stringify([nodeId, index]);
}

function addColumn(columns: ColumnTrace['columnsByNode'], id: string, name: string) {
  if (!columns.has(id)) columns.set(id, new Set());
  columns.get(id)!.add(name);
}

function matchingColumns(scope: ProjectionScope, identifier: string) {
  return scope.columns.flatMap((column, index) =>
    column.identifier && sameIdentifier(column.identifier, identifier) ? [index] : []);
}

function createColumnResolver(result: ParseResult) {
  const nodes = new Map(result.nodes.map((node) => [node.id, node]));
  const edges = new Map(result.edges.map((edge) => [JSON.stringify([edge.from, edge.to]), edge.id]));

  function resolve({ nodeId, index }: ProjectionLocation) {
    const scope = result.projections.get(nodeId)!;
    const column = scope.columns[index];
    const inputs: ColumnInput[] = [];
    const issues: ColumnIssue[] = [];
    if (column.issue) issues.push({ context: column.name, reason: column.issue });

    for (const { parts } of column.inputs) {
      const context = parts.join('.');
      const identifier = parts.at(-1)!;
      const qualifier = parts.slice(0, -1);
      if (!qualifier.length && scope.incomplete) {
        issues.push({ context, reason: 'The query has a relation that the column tracer could not identify.' });
        continue;
      }
      const candidates = scope.relations.filter((relation) => {
        if (qualifier.length) return relation.qualifiers.some((value) => qualifiedMatch(value, qualifier));
        const projection = result.projections.get(relation.nodeId);
        if (projection) return projection.columns.some((field) => field.name === '*' ||
          (field.identifier && sameIdentifier(field.identifier, identifier)));
        const provided = result.sourceColumns?.get(relation.nodeId);
        return !provided || matchingSourceColumns(provided, identifier).length > 0;
      });
      if (candidates.length !== 1) {
        issues.push({ context, reason: candidates.length > 1
          ? 'This reference could come from more than one relation.'
          : 'No matching input relation or column could be determined.' });
        continue;
      }

      const sourceId = candidates[0].nodeId;
      const edgeId = edges.get(JSON.stringify([sourceId, nodeId]));
      if (!nodes.has(sourceId) || !edgeId) {
        issues.push({ context, reason: 'The input relation could not be linked to the graph.' });
        continue;
      }
      const upstream = result.projections.get(sourceId);
      if (!upstream) {
        const provided = result.sourceColumns?.get(sourceId);
        const unquoted = identifierName(identifier);
        const matches = provided ? matchingSourceColumns(provided, identifier) : [unquoted];
        if (matches.length !== 1) {
          issues.push({ context, reason: matches.length ? 'The schema matches more than one column.' : 'This column is missing from the provided schema.' });
          continue;
        }
        const name = matches[0];
        const key = provided || identifier !== unquoted ? name : name.toLowerCase();
        inputs.push({ kind: 'source', nodeId: sourceId, name, key, identifier, edgeId });
        continue;
      }

      const matches = matchingColumns(upstream, identifier);
      if (matches.length !== 1) {
        const wildcard = upstream.columns.find((field) => field.name === '*');
        issues.push({ context, reason: wildcard
          ? wildcard.issue ?? 'The upstream wildcard needs schema information.'
          : matches.length ? 'The upstream relation projects this name more than once.' : 'The upstream relation has no explicit projection with this name.' });
        continue;
      }
      inputs.push({ kind: 'projection', nodeId: sourceId, index: matches[0], edgeId });
    }
    return { inputs, issues };
  }
  return { nodes, resolve };
}

export function traceColumn(result: ParseResult, nodeId: string, columnIndex: number): ColumnLineage | null {
  const root = result.projections.get(nodeId)?.columns[columnIndex];
  if (!root) return null;

  const { nodes, resolve } = createColumnResolver(result);
  const columnsByNode = new Map<string, Set<string>>();
  const edgeIds = new Set<string>();
  const sources = new Map<string, ColumnLineage['sources'][number]>();
  const unresolved = new Map<string, ColumnIssue>();
  const dependencies: ColumnLineage['dependencies'] = [];
  const sourceDependencies: ColumnLineage['sourceDependencies'] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(location: ProjectionLocation) {
    const { nodeId, index } = location;
    const column = result.projections.get(nodeId)!.columns[index];
    const key = projectionKey(location);
    const relation = nodes.get(nodeId)?.label ?? nodeId;
    if (visiting.has(key)) {
      const context = relation + '.' + column.name;
      const reason = 'The dependency loops back to this column.';
      unresolved.set(JSON.stringify([context, reason]), { context, reason });
      return;
    }
    if (visited.has(key)) return;
    visiting.add(key);
    addColumn(columnsByNode, nodeId, column.name);
    const { inputs, issues } = resolve(location);
    for (const { context, reason } of issues) {
      const label = relation + '.' + context;
      unresolved.set(JSON.stringify([label, reason]), { context: label, reason });
    }

    for (const input of inputs) {
      edgeIds.add(input.edgeId);
      if (input.kind === 'source') {
        addColumn(columnsByNode, input.nodeId, input.name);
        sources.set(JSON.stringify([input.nodeId, input.name]), { relation: nodes.get(input.nodeId)!.label, column: input.name });
        sourceDependencies.push({ to: location, nodeId: input.nodeId, column: input.name, identifier: input.identifier });
      } else {
        const from = { nodeId: input.nodeId, index: input.index };
        dependencies.push({ from, to: location });
        visit(from);
      }
    }
    visiting.delete(key);
    visited.add(key);
  }

  visit({ nodeId, index: columnIndex });
  return { name: root.name, expression: root.expression, columnsByNode, edgeIds, sources: [...sources.values()], unresolved: [...unresolved.values()], dependencies, sourceDependencies };
}

type Consumer = { to: ProjectionLocation; edgeId: string };
type ImpactSource = SourceColumn & { consumers: Consumer[] };

function buildImpactIndex(result: ParseResult) {
  const { nodes, resolve } = createColumnResolver(result);
  const projected = new Map<string, Consumer[]>();
  const sources = new Map<string, Map<string, ImpactSource>>();
  const unresolvedNodes = new Set(result.relationIssues.map(({ nodeId }) => nodeId));

  for (const [nodeId, columns] of result.sourceColumns ?? []) {
    sources.set(nodeId, new Map(columns.map((name) => [name, { key: name, name, consumers: [] }])));
  }
  for (const [nodeId, scope] of result.projections) {
    scope.columns.forEach((_, index) => {
      const to = { nodeId, index };
      const { inputs, issues } = resolve(to);
      if (issues.length) unresolvedNodes.add(nodeId);
      for (const input of inputs) {
        const consumer = { to, edgeId: input.edgeId };
        if (input.kind === 'projection') {
          const key = projectionKey(input);
          if (!projected.has(key)) projected.set(key, []);
          projected.get(key)!.push(consumer);
        } else {
          if (!sources.has(input.nodeId)) sources.set(input.nodeId, new Map());
          const columns = sources.get(input.nodeId)!;
          if (!columns.has(input.key)) columns.set(input.key, { key: input.key, name: input.name, consumers: [] });
          columns.get(input.key)!.consumers.push(consumer);
        }
      }
    });
  }
  return { nodes, projected, sources, unresolvedNodes };
}

// Schema application and reparsing each produce a new result with its own index.
const impactIndexes = new WeakMap<ParseResult, ReturnType<typeof buildImpactIndex>>();

function getImpactIndex(result: ParseResult) {
  let index = impactIndexes.get(result);
  if (!index) {
    index = buildImpactIndex(result);
    impactIndexes.set(result, index);
  }
  return index;
}

export function getImpactSourceColumns(result: ParseResult, nodeId: string): SourceColumn[] {
  const sources = getImpactIndex(result).sources.get(nodeId);
  return Array.from(sources?.values() ?? [], ({ key, name }) => ({ key, name }));
}

export function traceColumnImpact(result: ParseResult, nodeId: string, column: number | string): ColumnImpact | null {
  const root = typeof column === 'number' ? { nodeId, index: column } : null;
  const rootKey = root ? projectionKey(root) : null;
  const { nodes, projected, sources, unresolvedNodes } = getImpactIndex(result);
  const source = typeof column === 'string' ? sources.get(nodeId)?.get(column) : undefined;
  const name = root ? result.projections.get(nodeId)?.columns[root.index]?.name : source?.name;
  if (name === undefined) return null;

  const columnsByNode = new Map<string, Set<string>>();
  addColumn(columnsByNode, nodeId, name);
  const edgeIds = new Set<string>();
  const affected: DownstreamColumn[] = [];
  const visited = new Set(rootKey ? [rootKey] : []);
  const queue = [...(rootKey ? projected.get(rootKey) ?? [] : source?.consumers ?? [])];
  for (const { to, edgeId } of queue) {
    edgeIds.add(edgeId);
    const key = projectionKey(to);
    if (visited.has(key)) continue;
    visited.add(key);
    const node = nodes.get(to.nodeId)!;
    const column = result.projections.get(to.nodeId)!.columns[to.index].name;
    addColumn(columnsByNode, to.nodeId, column);
    const isDuplicate = node.fields.some(({ name }, index) => index !== to.index && name === column);
    affected.push({ ...to, column, relation: node.label, isOutput: node.kind === 'output', isDuplicate });
    for (const consumer of projected.get(key) ?? []) queue.push(consumer);
  }

  const hasUnresolved = unresolvedNodes.size > 0 &&
    [...traceDependencies(result.edges, nodeId, 'downstream')].some((id) => unresolvedNodes.has(id));
  return { name, columnsByNode, edgeIds, affected, hasUnresolved };
}
