import type { ParseResult, ProjectionScope } from './lineage-types';
import { matchingSourceColumns } from './relation-schema.ts';
import { identifierName, qualifiedMatch, sameIdentifier } from './sql-syntax.ts';

export type ProjectionLocation = { nodeId: string; index: number };

export type ColumnLineage = {
  name: string;
  expression: string;
  columnsByNode: Map<string, Set<string>>;
  edgeIds: Set<string>;
  sources: { relation: string; column: string }[];
  unresolved: { context: string; reason: string }[];
  dependencies: { from: ProjectionLocation; to: ProjectionLocation }[];
  sourceDependencies: { to: ProjectionLocation; nodeId: string; column: string; identifier: string }[];
};

function matchingColumns(scope: ProjectionScope, identifier: string) {
  return scope.columns.flatMap((column, index) =>
    column.identifier && sameIdentifier(column.identifier, identifier) ? [index] : []);
}

export function traceColumn(result: ParseResult, nodeId: string, columnIndex: number): ColumnLineage | null {
  const root = result.projections.get(nodeId)?.columns[columnIndex];
  if (!root) return null;

  const nodes = new Map(result.nodes.map((node) => [node.id, node]));
  const edges = new Map(result.edges.map((edge) => [JSON.stringify([edge.from, edge.to]), edge.id]));
  const columnsByNode = new Map<string, Set<string>>();
  const edgeIds = new Set<string>();
  const sources = new Map<string, ColumnLineage['sources'][number]>();
  const unresolved = new Map<string, ColumnLineage['unresolved'][number]>();
  const dependencies: ColumnLineage['dependencies'] = [];
  const sourceDependencies: ColumnLineage['sourceDependencies'] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function addColumn(id: string, name: string) {
    if (!columnsByNode.has(id)) columnsByNode.set(id, new Set());
    columnsByNode.get(id)!.add(name);
  }

  function addIssue(id: string, name: string, reason: string) {
    const context = (nodes.get(id)?.label ?? id) + '.' + name;
    unresolved.set(JSON.stringify([context, reason]), { context, reason });
  }

  function visit(id: string, index: number) {
    const scope = result.projections.get(id);
    const column = scope?.columns[index];
    if (!scope || !column) return;
    const key = JSON.stringify([id, index]);
    if (visiting.has(key)) {
      addIssue(id, column.name, 'The dependency loops back to this column.');
      return;
    }
    if (visited.has(key)) return;
    visiting.add(key);
    addColumn(id, column.name);
    if (column.issue) addIssue(id, column.name, column.issue);

    for (const { parts } of column.inputs) {
      const input = parts.join('.');
      const identifier = parts.at(-1)!;
      const qualifier = parts.slice(0, -1);
      if (!qualifier.length && scope.incomplete) {
        addIssue(id, input, 'The query has a relation that the column tracer could not identify.');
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
        addIssue(id, input, candidates.length > 1
          ? 'This reference could come from more than one relation.'
          : 'No matching input relation or column could be determined.');
        continue;
      }

      const sourceId = candidates[0].nodeId;
      const sourceNode = nodes.get(sourceId);
      const edge = edges.get(JSON.stringify([sourceId, id]));
      if (!sourceNode || !edge) {
        addIssue(id, input, 'The input relation could not be linked to the graph.');
        continue;
      }
      const upstream = result.projections.get(sourceId);
      if (!upstream) {
        const provided = result.sourceColumns?.get(sourceId);
        const matches = provided ? matchingSourceColumns(provided, identifier) : [identifierName(identifier)];
        if (matches.length !== 1) {
          addIssue(id, input, matches.length ? 'The schema matches more than one column.' : 'This column is missing from the provided schema.');
          continue;
        }
        const name = matches[0];
        edgeIds.add(edge);
        addColumn(sourceId, name);
        sources.set(JSON.stringify([sourceId, name]), { relation: sourceNode.label, column: name });
        sourceDependencies.push({ to: { nodeId: id, index }, nodeId: sourceId, column: name, identifier });
        continue;
      }

      const matches = matchingColumns(upstream, identifier);
      if (matches.length !== 1) {
        const wildcard = upstream.columns.find((field) => field.name === '*');
        addIssue(id, input, wildcard
          ? wildcard.issue ?? 'The upstream wildcard needs schema information.'
          : matches.length ? 'The upstream relation projects this name more than once.' : 'The upstream relation has no explicit projection with this name.');
        continue;
      }
      edgeIds.add(edge);
      dependencies.push({ from: { nodeId: sourceId, index: matches[0] }, to: { nodeId: id, index } });
      visit(sourceId, matches[0]);
    }
    visiting.delete(key);
    visited.add(key);
  }

  visit(nodeId, columnIndex);
  return { name: root.name, expression: root.expression, columnsByNode, edgeIds, sources: [...sources.values()], unresolved: [...unresolved.values()], dependencies, sourceDependencies };
}
