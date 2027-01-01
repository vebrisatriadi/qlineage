import type { ParseResult } from './lineage-types';
import { namedWindows, normalizeSql, selectClauses, sqlTokens, windowExpression } from './sql-syntax.ts';
import type { SelectClause } from './sql-syntax';

export type RowImpact = {
  kind: 'rows' | 'order';
  reason: string;
  path: string[];
};

const reasons = {
  WHERE: 'Different rows may pass the filter and contribute to aggregates.',
  HAVING: 'Different groups may survive the aggregate filter.',
  QUALIFY: 'Different rows may survive filtering after window calculations.',
  JOIN: 'Matches may change, dropping rows or repeating them in aggregates.',
  'GROUP BY': 'Grouping keys can change the level of detail and totals per group.',
  DISTINCT: 'Removing duplicates can change row counts and downstream totals.',
  SET: 'Combining branches differently can change which rows or duplicates are kept.',
  LIMIT: 'The number or subset of rows returned may change.',
  OFFSET: 'Skipping a different number of rows can change the returned subset.',
  FETCH: 'The number or subset of rows returned may change.',
  'ORDER BY': 'The sort order can change which rows are selected.',
};

type RowOperation = keyof typeof reasons;

// A predicate such as QUALIFY rn = 1 can select a different row even when
// only the definition of the projected rank changes.
function referencedWindows(sql: string, aliases: Map<string, string>) {
  if (!aliases.size) return;
  const tokens = [...sqlTokens(sql)].filter(({ kind }) => kind !== 'comment');
  const expressions = new Set<string>();
  tokens.forEach(({ text }, index) => {
    if (tokens[index - 1]?.text === '.' || tokens[index + 1]?.text === '(' || tokens[index + 1]?.text === '.') return;
    const expression = aliases.get(normalizeSql(text));
    if (expression) expressions.add(expression);
  });
  return expressions.size ? [...expressions].join('\n') : undefined;
}

export function comparisonScopes(result: ParseResult) {
  const inputs = new Map<string, string[]>();
  for (const { from, to } of result.edges) {
    if (!inputs.has(to)) inputs.set(to, []);
    inputs.get(to)!.push(from);
  }
  // Walk back from the result once. One shortest path suffices, even for
  // recursive CTEs or multiple consumers of the same intermediate result.
  const output = result.nodes.find((node) => node.kind === 'output');
  const paths = new Map<string, string[]>();
  const labels = new Map(result.nodes.map(({ id, label }) => [id, label]));
  if (output) paths.set(output.id, [output.label]);
  for (const [id, path] of paths) {
    for (const input of inputs.get(id) ?? []) {
      if (!paths.has(input)) paths.set(input, [labels.get(input) ?? input, ...path]);
    }
  }

  return new Map(result.nodes.map((node) => {
    const clauses = selectClauses(node.sql);
    const windows = namedWindows(clauses);
    const aliases = new Map<string, string>();
    const projectionWindows = result.projections.get(node.id)?.columns.map((column) => {
      const window = windowExpression(column.expression, windows);
      if (window && column.identifier) {
        aliases.set(normalizeSql(column.identifier), column.identifier + ' = ' + window.expression);
      }
      return window;
    });
    const path = paths.get(node.id);
    const selectsRows = clauses.some(({ clause, sql }) =>
      clause === 'LIMIT' || clause === 'OFFSET' || clause === 'FETCH' ||
      (clause === 'DISTINCT' && /^distinct\s+on\b/i.test(sql)));

    function impact(operation: RowOperation): RowImpact | undefined {
      if (!path) return;
      if (operation === 'ORDER BY' && !selectsRows) {
        return { kind: 'order', path, reason: 'The sort order changed. No row selection was detected in this scope.' };
      }
      return { kind: 'rows', path, reason: reasons[operation] };
    }
    function windowContext({ clause, sql, branch }: SelectClause) {
      if (branch !== 1 || (clause !== 'QUALIFY' && clause !== 'ORDER BY')) return;
      const definition = windowExpression(sql, windows)?.expression;
      const bindings = referencedWindows(sql, aliases);
      if (bindings || (definition && definition !== sql)) {
        return [bindings, definition ?? sql].filter(Boolean).join('\n');
      }
    }

    return [node.id, { clauses, projectionWindows, impact, windowContext }];
  }));
}

export type ComparisonScopes = ReturnType<typeof comparisonScopes>;

export function isFilter(clause: SelectClause['clause']) {
  return clause === 'WHERE' || clause === 'HAVING' || clause === 'QUALIFY';
}
