import { traceDependencies } from './graph.ts';
import type { AggregateKind, ParseResult, ProjectionScope } from './lineage-types';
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
  aggregates: AggregateKind[];
  expression: string;
  controls: { role: string; relation: string; column: string }[];
  controlIssues: ColumnIssue[];
  sources: { relation: string; column: string }[];
  unresolved: ColumnIssue[];
  dependencies: { from: ProjectionLocation; to: ProjectionLocation }[];
  sourceDependencies: { to: ProjectionLocation; nodeId: string; column: string; identifier: string }[];
};

export type DownstreamColumn = ProjectionLocation & { column: string; relation: string; isOutput: boolean; isDuplicate: boolean; role?: string };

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

// Keep duplicate positions. A quoted reference requires exact case, while
// an unquoted reference folds only against other unquoted identifiers.
function indexColumns(scope: ProjectionScope) {
  const folded = new Map<string, number[]>();
  const exact = new Map<string, number[]>();
  const quoted = new Map<string, number[]>();
  const wildcard = scope.columns.find(column => column.name === '*' && !column.identifier);
  function add(map: Map<string, number[]>, name: string, position: number) {
    const positions = map.get(name);
    if (positions) positions.push(position);
    else map.set(name, [position]);
  }
  scope.columns.forEach(({ identifier }, position) => {
    if (!identifier) return;
    const name = identifierName(identifier);
    add(exact, name, position);
    if (identifier === name) add(folded, name.toLowerCase(), position);
    else add(quoted, name, position);
  });
  function matches(identifier: string) {
    const name = identifierName(identifier);
    if (identifier !== name) return exact.get(name) ?? [];
    const ordinary = folded.get(name.toLowerCase()) ?? [];
    const literal = quoted.get(name);
    return literal ? [...ordinary, ...literal] : ordinary;
  }
  return { matches, wildcard };
}

function createColumnResolver(result: ParseResult) {
  const nodes = new Map(result.nodes.map((node) => [node.id, node]));
  const edges = new Map(result.edges.map((edge) => [JSON.stringify([edge.from, edge.to]), edge.id]));

  // Each trace in Compare shares the same immutable projection scopes.
  const indexes = new Map<ProjectionScope, ReturnType<typeof indexColumns>>();
  function lookup(scope: ProjectionScope) {
    let index = indexes.get(scope);
    if (!index) {
      index = indexColumns(scope);
      indexes.set(scope, index);
    }
    return index;
  }

  function resolve({ nodeId, index }: ProjectionLocation, role?: string) {
    const scope = result.projections.get(nodeId)!;
    const column = scope.columns[index];
    const inputs: ColumnInput[] = [];
    const issues: ColumnIssue[] = [];
    if (!role && column.issue) issues.push({ context: column.name, reason: column.issue });

    const references = role ? (column.controls ?? []).flatMap((input) => {
      if (input.role !== role) return [];
      if (input.ordinal === undefined) return [input];
      const projected = scope.columns[input.ordinal - 1];
      if (!projected || projected.issue || scope.columns.slice(0, input.ordinal).some(c => c.wildcard)) {
        issues.push({ context: input.parts[0], reason: 'The output position could not be resolved.' });
        return [];
      }
      return projected.inputs;
    }) : column.inputs;
    for (const reference of references) {
      const { parts, location } = reference;
      if (location) {
        const edgeId = edges.get(JSON.stringify([location.nodeId, nodeId]));
        if (edgeId && result.projections.get(location.nodeId)?.columns[location.index]) {
          inputs.push({ ...location, kind: 'projection', edgeId });
        } else issues.push({ context: column.name, reason: 'Missing branch output.' });
        continue;
      }
      let path = parts;
      if (parts.length > 1 && !scope.relations.some(relation => relation.qualifiers.some(value => qualifiedMatch(value, parts.slice(0, -1))))) {
        const named = scope.relations.some(relation => relation.qualifiers.some(value => qualifiedMatch(value, parts.slice(0, 1))));
        if (named && parts.length > 2) path = parts.slice(0, 2);
        else if (!named && scope.relations.length === 1 && result.sourceColumns?.get(scope.relations[0].nodeId)?.includes(parts[0])) path = parts.slice(0, 1);
      }
      const context = parts.join('.');
      const identifier = path.at(-1)!;
      const qualifier = path.slice(0, -1);
      if (!qualifier.length && scope.incomplete) {
        issues.push({ context, reason: 'The query has a relation that the column tracer could not identify.' });
        continue;
      }
      const relations = reference.usingEnd ? scope.relations.slice(0, reference.usingEnd) : scope.relations;
      const candidates = relations.filter((relation) => {
        if (qualifier.length) return relation.qualifiers.some((value) => qualifiedMatch(value, qualifier));
        if (relation.outer || (relation.membershipOnly && !role)) return false;
        const projection = result.projections.get(relation.nodeId);
        if (projection) {
          const fields = lookup(projection);
          return Boolean(fields.wildcard || fields.matches(identifier).length);
        }
        const provided = result.sourceColumns?.get(relation.nodeId);
        return !provided || matchingSourceColumns(provided, identifier).length > 0;
      });
      if (!qualifier.length && scope.using?.some(name => sameIdentifier(name, identifier))) {
        // A USING join merges exactly one key on its left with the key
        // on its right. A subsequent ON join may introduce a separate key.
        const rights = relations.filter(r => r.usingKeys?.some(key => sameIdentifier(key, identifier)));
        const left = candidates.filter(r => !rights.includes(r));
        if (left.length !== 1 || !rights.length || relations.indexOf(left[0]) > relations.indexOf(rights[0])) {
          issues.push({ context, reason: left.length > 1
            ? 'This reference could come from more than one relation.'
            : 'Missing or ambiguous USING column in the input relations.' });
          continue;
        }
        for (const relation of [...left, ...rights]) {
          const qualified = relation.qualifiers[0];
          const key = JSON.stringify([relation.nodeId, nodeId]);
          const edgeId = edges.get(key);
          if (!edgeId || !qualified) continue;
          const upstream = result.projections.get(relation.nodeId);
          if (upstream) {
            const fields = lookup(upstream);
            const indexes = fields.matches(identifier);
            if (!fields.wildcard && indexes.length === 1) inputs.push({ kind: 'projection', nodeId: relation.nodeId, index: indexes[0], edgeId });
            else issues.push({ context, reason: 'Ambiguous or missing USING column.' });
          } else {
            const schema = result.sourceColumns?.get(relation.nodeId);
            const matches = schema ? matchingSourceColumns(schema, identifier) : [identifierName(identifier)];
            if (matches.length === 1) inputs.push({ kind: 'source', nodeId: relation.nodeId, name: matches[0], key: schema ? matches[0] : matches[0].toLowerCase(), identifier, edgeId });
            else issues.push({ context, reason: 'Missing USING column in the supplied schema.' });
          }
        }
        continue;
      }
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

      const { matches: find, wildcard } = lookup(upstream);
      const matches = find(identifier);
      if (wildcard || matches.length !== 1) {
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

const resolvers = new WeakMap<ParseResult, ReturnType<typeof createColumnResolver>>();
function getColumnResolver(result: ParseResult) {
  let resolver = resolvers.get(result);
  if (!resolver) {
    resolver = createColumnResolver(result);
    resolvers.set(result, resolver);
  }
  return resolver;
}

// Clause controls are shared by all projections in a SELECT. Follow only
// their value inputs so an unrelated output cannot change the predicate.
export function rowInputLocations(result: ParseResult, nodeId: string, role: string, branch: number) {
  const scope = result.projections.get(nodeId);
  if (!scope?.columns.length) return [];
  const { resolve } = getColumnResolver(result);
  const pending: ProjectionLocation[] = [];
  // Even with identical SQL, expanding a revised schema may bind a
  // positional clause to a different projected expression.
  for (const input of scope.columns[0].controls ?? []) {
    if (input.role !== role || !input.ordinal) continue;
    const index = input.ordinal - 1;
    if (scope.columns[index] && !scope.columns.slice(0, index + 1).some(c => c.wildcard || c.issue)) {
      pending.push({ nodeId, index });
    }
  }
  if (role === 'SET' && scope.set) {
    // The first operator consumes the first two branches. Later operators
    // also consume the accumulated rows from preceding UNION ALL branches.
    for (const id of scope.set.ids.slice(0, branch + 1)) {
      result.projections.get(id)?.columns.forEach((_, index) => pending.push({ nodeId: id, index }));
    }
  } else {
    for (const input of resolve({ nodeId, index: 0 }, role).inputs) {
      if (input.kind === 'projection') pending.push(input);
    }
  }
  const seen = new Set<string>();
  const locations: ProjectionLocation[] = [];
  for (const location of pending) {
    const key = projectionKey(location);
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push(location);
    const column = result.projections.get(location.nodeId)!.columns[location.index];
    // Only controls local to this expression affect its value. Re-entering
    // the scope's WHERE or ORDER BY would mix unrelated outputs into it.
    const roles = new Set<string | undefined>([undefined]);
    for (const { role } of column.controls ?? []) {
      if (role.startsWith('Window ') || role === 'Aggregate order' || role === 'FILTER') roles.add(role);
    }
    for (const role of roles) {
      for (const input of resolve(location, role).inputs) {
        if (input.kind === 'projection') pending.push(input);
      }
    }
  }
  return locations;
}

export function traceColumn(result: ParseResult, nodeId: string, columnIndex: number, includeControls = false): ColumnLineage | null {
  const root = result.projections.get(nodeId)?.columns[columnIndex];
  if (!root) return null;

  const { nodes, resolve } = getColumnResolver(result);
  const columnsByNode = new Map<string, Set<string>>();
  const edgeIds = new Set<string>();
  const sources = new Map<string, ColumnLineage['sources'][number]>();
  const aggregates = new Set<AggregateKind>();
  const unresolved = new Map<string, ColumnIssue>();
  const dependencies: ColumnLineage['dependencies'] = [];
  const sourceDependencies: ColumnLineage['sourceDependencies'] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const controls = new Map<string, ColumnLineage['controls'][number]>();
  const controlIssues = new Map<string, ColumnIssue>();
  function visit(location: ProjectionLocation, role?: string) {
    const { nodeId, index } = location;
    const column = result.projections.get(nodeId)!.columns[index];
    if (!role) for (const kind of column.aggregates ?? []) aggregates.add(kind);
    const key = JSON.stringify([projectionKey(location), role]);
    const relation = nodes.get(nodeId)?.label ?? nodeId;
    if (visiting.has(key)) {
      const context = relation + '.' + column.name;
      const reason = 'The dependency loops back to this column.';
      unresolved.set(JSON.stringify([context, reason]), { context, reason });
      return;
    }
    if (visited.has(key)) return;
    visiting.add(key);
    if (!role || includeControls) addColumn(columnsByNode, nodeId, column.name);
    const roles = new Set([undefined, ...(column.controls ?? []).map(control => control.role)]);
    for (const localRole of roles) {
      const dependencyRole = localRole ?? role;
      const { inputs, issues } = resolve(location, localRole);
      for (const { context, reason } of issues) {
        const label = (dependencyRole ? dependencyRole + ' · ' : '') + relation + '.' + context;
        const diagnostics = dependencyRole ? controlIssues : unresolved;
        diagnostics.set(JSON.stringify([label, reason]), { context: label, reason });
      }
      for (const input of inputs) {
        if (!dependencyRole || includeControls) edgeIds.add(input.edgeId);
        if (input.kind === 'source') {
          if (!dependencyRole || includeControls) addColumn(columnsByNode, input.nodeId, input.name);
          const source = { relation: nodes.get(input.nodeId)!.label, column: input.name };
          if (dependencyRole) {
            controls.set(JSON.stringify([dependencyRole, input.nodeId, input.name]), { role: dependencyRole, ...source });
          } else {
            sources.set(JSON.stringify([input.nodeId, input.name]), source);
            sourceDependencies.push({ to: location, nodeId: input.nodeId, column: input.name, identifier: input.identifier });
          }
        } else {
          const from = { nodeId: input.nodeId, index: input.index };
          if (!dependencyRole) dependencies.push({ from, to: location });
          visit(from, dependencyRole);
        }
      }
    }
    visiting.delete(key);
    visited.add(key);
  }

  visit({ nodeId, index: columnIndex });
  return { aggregates: [...aggregates], controls: [...controls.values()], controlIssues: [...controlIssues.values()], name: root.name, expression: root.expression, columnsByNode, edgeIds, sources: [...sources.values()], unresolved: [...unresolved.values()], dependencies, sourceDependencies };
}

type Consumer = { to: ProjectionLocation; edgeId: string; role?: string };
type ImpactSource = SourceColumn & { consumers: Consumer[] };

function buildImpactIndex(result: ParseResult) {
  const { nodes, resolve } = getColumnResolver(result);
  const projected = new Map<string, Consumer[]>();
  const sources = new Map<string, Map<string, ImpactSource>>();
  const unresolvedNodes = new Set(result.relationIssues.map(({ nodeId }) => nodeId));

  for (const [nodeId, columns] of result.sourceColumns ?? []) {
    sources.set(nodeId, new Map(columns.map((name) => [name, { key: name, name, consumers: [] }])));
  }
  for (const [nodeId, scope] of result.projections) {
    scope.columns.forEach((_, index) => {
      const to = { nodeId, index };
      const roles = new Set([undefined, ...(scope.columns[index].controls ?? []).map(input => input.role)]);
      for (const role of roles) {
        const { inputs, issues } = resolve(to, role);
        if (issues.length) unresolvedNodes.add(nodeId);
        for (const input of inputs) {
          const consumer = { to, edgeId: input.edgeId, role };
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
  for (const { to, edgeId, role } of queue) {
    edgeIds.add(edgeId);
    const key = projectionKey(to);
    if (visited.has(key)) continue;
    visited.add(key);
    const node = nodes.get(to.nodeId)!;
    const column = result.projections.get(to.nodeId)!.columns[to.index].name;
    addColumn(columnsByNode, to.nodeId, column);
    const isDuplicate = node.fields.some(({ name }, index) => index !== to.index && name === column);
    affected.push({ ...to, column, relation: node.label, isOutput: node.kind === 'output', isDuplicate, ...(role && { role }) });
    for (const consumer of projected.get(key) ?? []) queue.push(role ? { ...consumer, role } : consumer);
  }

  const hasUnresolved = unresolvedNodes.size > 0 &&
    [...traceDependencies(result.edges, nodeId, 'downstream')].some((id) => unresolvedNodes.has(id));
  return { name, columnsByNode, edgeIds, affected, hasUnresolved };
}

// Count each projection once, even when it has several missing dependencies.
export function resolutionSummary(result: ParseResult) {
  const nodes = new Map(result.nodes.map(node => [node.id, node]));
  const incomplete = new Set(result.relationIssues.map(issue => issue.nodeId));
  const details: { nodeId: string; column: string; reason: string }[] = [];
  let total = 0;
  let resolved = 0;
  let partial = 0;
  let unknown = 0;
  for (const [nodeId, scope] of result.projections) {
    if (nodeId.startsWith('__branch_')) continue;
    scope.columns.forEach((field, index) => {
      total++;
      const trace = traceColumn(result, nodeId, index)!;
      const issues = [...trace.unresolved, ...trace.controlIssues];
      if (!issues.length && !incomplete.has(nodeId)) resolved++;
      else if (trace.sources.length || trace.controls.length) partial++;
      else unknown++;
      for (const issue of issues.slice(0, 3)) {
        details.push({ nodeId, column: (nodes.get(nodeId)?.label ?? nodeId) + '.' + field.name, reason: issue.context + ' · ' + issue.reason });
      }
    });
  }
  return { total, resolved, partial, unknown, details };
}
