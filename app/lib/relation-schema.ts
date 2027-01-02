import { setColumns } from './query-scopes.ts';
import type { ColumnProjection, ParseResult, ProjectionScope } from './lineage-types';
import { identifierName, identifierParts, qualifiedMatch, sameIdentifier } from './sql-syntax.ts';

export type RelationSchema = Record<string, string[]>;

export function isRelationSchema(value: unknown): value is RelationSchema {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([relation, columns]) =>
    relation.trim() && Array.isArray(columns) && columns.length &&
    columns.every((column) => typeof column === 'string' && column.trim()) && new Set(columns).size === columns.length));
}

export function parseRelationSchema(json: string): RelationSchema | null {
  try {
    const value: unknown = JSON.parse(json);
    return isRelationSchema(value) ? value : null;
  } catch {
    return null;
  }
}

function columnIdentifier(name: string, quote = false) {
  return !quote && /^[a-z_][\w$]*$/i.test(name) ? name : `"${name.replaceAll('"', '""')}"`;
}

function schemaIdentifiers(names: string[]) {
  const seen = new Set<string>();
  const collisions = new Set<string>();
  for (const name of names) {
    const folded = name.toLowerCase();
    if (seen.has(folded)) collisions.add(folded);
    seen.add(folded);
  }
  return names.map((name) => columnIdentifier(name, collisions.has(name.toLowerCase())));
}

export function matchingSourceColumns(names: string[], requested: string) {
  return names.filter((name) => sameIdentifier(columnIdentifier(name), requested));
}

export function applyRelationSchema(result: ParseResult, schema: RelationSchema): ParseResult {
  const sourceColumns = new Map<string, string[]>();
  for (const node of result.nodes) {
    if ((node.kind === 'source' || node.kind === 'model') && Object.hasOwn(schema, node.label)) {
      sourceColumns.set(node.id, schema[node.label]);
    }
  }

  const projections = new Map<string, ProjectionScope>();
  const visiting = new Set<string>();

  function expand(id: string): ProjectionScope | undefined {
    if (projections.has(id)) return projections.get(id);
    const scope = result.projections.get(id);
    if (!scope || visiting.has(id)) return undefined;
    visiting.add(id);

    const branches = scope.set?.ids.map(branch => expand(branch)?.columns ?? []);
    const initial = scope.set && branches ? setColumns(branches, scope.set.ids, scope.set.operators, scope.columnAliases) : scope.columns;
    const columns = initial.flatMap((column) => {
      const wildcard = column.wildcard;
      if (!wildcard) return [column];
      if (!wildcard.length && scope.incomplete) return [{ ...column, issue: 'The wildcard includes a relation that could not be mapped.' }];
      if (!wildcard.length && scope.mergesJoinColumns && (!scope.using?.length || scope.relations.length !== 2)) return [{ ...column, issue: 'This join can merge shared columns. Use a qualified wildcard or explicit column list.' }];
      const relations = wildcard.length
        ? scope.relations.filter(({ qualifiers }) => qualifiers.some((qualifier) => qualifiedMatch(qualifier, wildcard)))
        : scope.relations.filter(relation => !relation.outer && !relation.membershipOnly);
      if (!relations.length || (wildcard.length && relations.length !== 1)) return [column];

      const fields: ColumnProjection[] = [];
      for (const relation of relations) {
        const known = sourceColumns.get(relation.nodeId);
        const identifiers = known ? schemaIdentifiers(known) : expand(relation.nodeId)?.columns.map((field) => field.identifier);
        if (!identifiers?.length) return [column];
        const qualifier = identifierParts(relation.qualifiers[0]);
        for (const identifier of identifiers) {
          if (!identifier) return [column];
          const parts = [...qualifier, identifier];
          fields.push({ name: identifierName(identifier), identifier, expression: parts.join('.'), inputs: [{ parts }] });
        }
      }
      if (!wildcard.length && scope.using?.length) {
        const merged: ColumnProjection[] = [];
        for (const name of scope.using) {
          const pair = fields.filter(field => sameIdentifier(field.identifier!, name));
          if (pair.length !== 2) return [column];
          merged.push({ ...pair[0], expression: 'USING (' + name + ')', inputs: pair.flatMap(item => item.inputs) });
        }
        const rest = fields.filter(field => !scope.using!.some(name => sameIdentifier(name, field.identifier!)));
        fields.splice(0, fields.length, ...merged, ...rest);
      }
      const modifiers = [...(column.exclude ?? []), ...(column.renames ?? []).map(([name]) => name),
        ...(column.replacements ?? []).map(item => item.identifier)];
      if (modifiers.some(name => !name || fields.filter(field => sameIdentifier(field.identifier!, name)).length !== 1)) {
        return [{ ...column, issue: 'Wildcard modifier requires a unique matching column.' }];
      }
      return fields.flatMap(field => {
        const id = field.identifier!;
        if (column.exclude?.some(name => sameIdentifier(id, name))) return [];
        const replacement = column.replacements?.find(item => sameIdentifier(item.identifier!, id));
        const alias = column.renames?.find(([name]) => sameIdentifier(name, id))?.[1];
        const projected = replacement ?? (alias ? { ...field, identifier: alias, name: identifierName(alias) } : field);
        return [column.controls ? { ...projected, controls: [...(projected.controls ?? []), ...column.controls] } : projected];
      });
    });
    if (scope.columnAliases?.length && !columns.some(({ name }) => name === '*')) {
      for (const [index, identifier] of scope.columnAliases.entries()) {
        if (columns[index]) columns[index] = { ...columns[index], name: identifierName(identifier), identifier };
      }
    }
    const expanded = { ...scope, columns };
    visiting.delete(id);
    projections.set(id, expanded);
    return expanded;
  }

  for (const id of result.projections.keys()) expand(id);
  const nodes = result.nodes.map((node) => {
    const fields = projections.get(node.id)?.columns.map(({ name }) => ({ name }));
    return fields ? { ...node, fields, columns: fields.length } : node;
  });
  return { ...result, nodes, projections, sourceColumns };
}
