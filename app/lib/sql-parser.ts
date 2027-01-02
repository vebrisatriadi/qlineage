import { splitStatements, statementInfo, setColumns } from './query-scopes.ts';
import type { ColumnInfo, FlowEdge, FlowNode, NodeKind, ParseResult, ProjectionScope } from './lineage-types';
import { defaultSqlDialect } from './sql-dialect.ts';
import type { SqlDialect } from './sql-dialect.ts';
import { hasMultipleStatements, joinPredicate, isQuotedIdentifier, maskDbtTemplate, maskSqlQuotes,
  qualifiedMatch, sameIdentifier, selectClauses, stripSqlComments } from './sql-syntax.ts';
import { clauseInputs, projectionList, readProjection, selectProjections, splitSelectExpressions,
  splitSetQuery, stripSortDirection, type ControlInput } from './sql-projections.ts';
import { extractCtes, joinColumns, joinFieldLabels, maskSubqueries, referencedColumns, references } from './sql-relations.ts';

export { findSqlRelationRange } from './sql-relations.ts';

function lineNumberAt(sql: string, index: number) { return sql.slice(0, index).split('\n').length; }

const joinKeyword = /\b(?:natural\s+)?(?:(?:(?:left|right|full|inner|cross)(?:\s+(?:outer|semi|anti))?|semi|anti)\s+)?join\b/gi;

const multipleStatementsError = 'Each script entry must contain one SQL statement that the parser supports.';

export function validateSql(sql: string): string[] {
  const errors: string[] = [];
  const cleaned = stripSqlComments(maskDbtTemplate(sql));
  const syntax = maskSqlQuotes(cleaned);
  if (!cleaned.trim()) return ['SQL cannot be empty.'];
  if (hasMultipleStatements(syntax)) {
    const statements = splitStatements(cleaned);
    if (statements.length < 2) return [multipleStatementsError];
    return statements.flatMap((statement, index) => {
      const errors = /^(?:select|with|create|insert|merge|update|delete)\b/i.test(statement)
        ? validateSql(statement) : [multipleStatementsError];
      return errors.map(error => 'Statement ' + (index + 1) + ' · ' + error);
    });
  }
  const statement = cleaned.trim().replace(/;+$/, '');
  const info = statementInfo(statement);
  if (info.issue && info.body === statement) return [info.issue];
  if (info.target) return validateSql(info.body);
  if (!/\bselect\b/i.test(syntax)) errors.push('No SELECT statement was found.');

  let depth = 0, quote = '';
  for (let index = 0; index < syntax.length; index++) {
    const char = syntax[index];
    if ((char === "'" || char === '"' || char === '`') && syntax[index - 1] !== '\\') quote = quote === char ? '' : quote || char;
    if (quote) continue;
    if (char === '(') depth++;
    if (char === ')') { depth--; if (depth < 0) { errors.push(`Line ${lineNumberAt(cleaned, index)}: unmatched ')' character.`); depth = 0; } }
  }
  if (quote) errors.push('Unterminated string literal.');
  if (depth > 0) errors.push(`${depth} opening parenthesis${depth > 1 ? 'es are' : ' is'} not closed.`);

  const danglingComma = syntax.match(/\bselect\s*,|,\s*\bfrom\b/i);
  if (danglingComma && danglingComma.index !== undefined) errors.push(`Line ${lineNumberAt(cleaned, danglingComma.index)}: dangling comma in the SELECT list.`);

  const missingProjection = syntax.match(/\bselect\b(?:\s+(?:distinct|all)\b)?\s*(?:(?:from|where|having|qualify|union|intersect|except)\b|[;)]|$)/i);
  if (missingProjection) errors.push(`Line ${lineNumberAt(cleaned, missingProjection.index ?? 0)}: SELECT requires an output expression.`);

  const incompleteClause = syntax.match(/\b(from|where|having|qualify)\b\s*(?:(?:group\s+by|order\s+by|limit)\b|[;)]|$)/i);
  if (incompleteClause) errors.push(`Line ${lineNumberAt(cleaned, incompleteClause.index ?? 0)}: ${incompleteClause[1].toUpperCase()} requires a value.`);

  for (const join of syntax.matchAll(joinKeyword)) {
    if (/\barray\s*$/i.test(syntax.slice(0, join.index))) continue;
    if (/[\w$.]/.test(syntax[join.index - 1] ?? '') || /^(?:natural|cross)\b/i.test(join[0])) continue;
    if (!joinPredicate(cleaned, join.index + join[0].length)) {
      errors.push(`Line ${lineNumberAt(cleaned, join.index)}: JOIN requires an ON or USING clause.`);
    }
  }

  const withClause = /(?:^\s*|\(\s*|\bas\s+)with\b/i.exec(syntax);
  const withIndex = withClause ? withClause.index + withClause[0].length - 4 : -1;
  if (withIndex >= 0 && !/^with\s+(?:recursive\s+)?(?:[\w$.-]+|"[^"]+"|`[^`]+`)(?:\s*\([^)]*\))?\s+as\s+(?:(?:not\s+)?materialized\s+)?\(/i.test(cleaned.slice(withIndex))) errors.push('A CTE after WITH must use the name AS (...) pattern.');
  const declaredNames = new Set<string>();
  const unquotedNames = new Set<string>();
  extractCtes(cleaned).ctes.forEach((cte) => {
    const foldedName = cte.name.toLowerCase();
    if (declaredNames.has(cte.name) || (!cte.quoted && unquotedNames.has(foldedName))) errors.push(`Line ${lineNumberAt(cleaned, cte.start)}: duplicate CTE name \`${cte.name}\`.`);
    declaredNames.add(cte.name);
    if (!cte.quoted) unquotedNames.add(foldedName);
  });
  return [...new Set(errors)].slice(0, 5);
}

export function parseSql(sql: string, dialect: SqlDialect = defaultSqlDialect): ParseResult {
  const projections = new Map<string, ProjectionScope>();
  const relationIssues: ParseResult['relationIssues'] = [];
  if (!sql.trim()) return { nodes: [], edges: [], projections, relationIssues, cteCount: 0, joinCount: 0, recursiveCount: 0 };
  const script = sql.includes(';') && hasMultipleStatements(maskSqlQuotes(stripSqlComments(maskDbtTemplate(sql))))
    ? splitStatements(stripSqlComments(sql)) : [sql];
  const ctes: ReturnType<typeof extractCtes>['ctes'] = [];
  let finalSql = '';
  let outputLabel = 'FINAL OUTPUT';
  const rawEdges: Omit<FlowEdge, 'id'>[] = [];
  const joinConditionsByTarget = new Map<string, { condition: string; joinColumns?: string[] }[]>();
  const external = new Map<string, { kind: NodeKind; label: string; sqlIdentifier?: string }>();
  const externalFields = new Map<string, ColumnInfo[]>();
  const outputFields = new Map<string, ColumnInfo[]>();
  const aliasesByNode = new Map<string, Set<string>>();
  const subqueries = new Map<string, { label: string; sql: string }>();
  const recursiveCtes = new Set<string>();
  const branchOwners = new Map<string, string>();
  const nestedQueries = new Map<string, string[]>();

  // Walk from the nearest parent outwards. An intervening alias hides
  // the outer alias even when its schema lacks the requested column.
  function linkOuterReferences(id: string, relations: ProjectionScope['relations']) {
    const inner = projections.get(id)!;
    const visible = relations.filter(relation => !relation.membershipOnly && !relation.outer);
    for (const column of inner.columns) {
      for (const { parts } of [...column.inputs, ...(column.controls ?? [])]) {
        if (parts.length < 2) continue;
        const qualifier = parts.slice(0, -1);
        const matches = (r: ProjectionScope['relations'][number]) => r.qualifiers.some(q => qualifiedMatch(q, qualifier));
        if (inner.relations.some(matches)) continue;
        for (const relation of visible.filter(matches)) {
          inner.relations.push({ ...relation, outer: true });
          rawEdges.push({ from: relation.nodeId, to: id, kind: 'filter', condition: 'Correlated reference' });
        }
      }
    }
    // The child has already linked matching local aliases during collection.
    for (const child of nestedQueries.get(id) ?? []) linkOuterReferences(child, visible);
  }

  let subquerySequence = 0;
  type Bindings = Map<string, string>;
  const bindingKey = (name: string) => isQuotedIdentifier(name) ? name : name.toLowerCase();
  const collect = (body: string, target: string, columnAliases: string[] | undefined, inherited: Bindings) => {
    body = body.trim().replace(/;\s*$/, '');
    const bindings = new Map(inherited);
    if (/^with\b/i.test(body)) {
      const nested = extractCtes(body);
      for (const cte of nested.ctes) {
        const id = '__local_' + subquerySequence++;
        bindings.set(bindingKey(cte.identifier), id);
        subqueries.set(id, { label: cte.name + ' (local CTE)', sql: cte.body });
        collect(cte.body, id, cte.columnAliases, bindings);
      }
      body = nested.finalSql;
    }
    const { parts, operators, orderKeys } = splitSetQuery(body);
    const scope: ProjectionScope = { columns: [], relations: [], incomplete: false, columnAliases };
    if (parts.length > 1) {
      if (operators.some(operator => /by\s+name/i.test(operator)) && !['generic','bigquery','snowflake','databricks'].includes(dialect)) {
        relationIssues.push({ nodeId: target, reason: 'BY NAME is outside the selected dialect. Check the column mapping.' });
      }
      const ids = parts.map((part, index) => {
        const id = '__branch_' + subquerySequence++;
        branchOwners.set(id, target);
        const branch = part.replace(/^\(([\s\S]*)\)$/, '$1');
        subqueries.set(id, { label: target + ' · Branch ' + (index + 1), sql: branch });
        collect(branch, id, undefined, bindings);
        rawEdges.push({ from: id, to: target, kind: 'from', condition: operators[index - 1] });
        return id;
      });
      scope.set = { ids, operators, orderKeys };
      scope.columns = setColumns(ids.map(id => projections.get(id)!.columns), ids, operators, columnAliases, orderKeys);
      if (scope.columns.some(field => field.issue) && !ids.some(id => projections.get(id)!.columns.some(field => field.wildcard))) {
        relationIssues.push({ nodeId: target, reason: 'Check set operation column counts, names and wildcards.' });
      }
      projections.set(target, scope);
      outputFields.set(target, scope.columns.map(({ name }) => ({ name })));
      return;
    }
    const expansions = new Map<string, string>();
    if (dialect === 'clickhouse' && /\barray\s+join\b/i.test(maskSqlQuotes(body))) {
      body = body.replace(/\barray\s+join\s+([\w$.]+)\s+as\s+([\w$]+)/i, (fragment, path, alias, offset) => {
        if (maskSqlQuotes(body)[offset] === '~') return fragment;
        expansions.set(alias.toLowerCase(), path);
        return ' ';
      });
    }
    const maskedBody = maskSqlQuotes(body);
    const substitutions: { start: number; end: number; replacement: string }[] = [];
    const expandPattern = /(?:\b(cross\s+join|join|from|lateral\s+view|array\s+join)|,)\s*(?:lateral\s+)?(?:table\s*\(\s*)?(unnest|explode|posexplode|flatten|jsonb?_array_elements|arrayjoin)\s*\(\s*(?:input\s*=>\s*)?([\w$.]+)\s*\)\s*\)?\s+(?:as\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?/gi;
    for (const match of maskedBody.matchAll(expandPattern)) {
      if (match[2].toLowerCase() === 'posexplode') continue;
      if (match[1]?.toLowerCase() === 'from' && !match[3].includes('.')) continue;
      if (/^(where|on|join|group|order|limit|qualify)$/i.test(match[4])) continue;
      expansions.set((match[5] ?? match[4]).toLowerCase(), match[3]);
      substitutions.push({ start: match.index, end: match.index + match[0].length, replacement: match[1]?.toLowerCase() === 'from' ? ' FROM ' + match[3] + ' ' : ' ' });
    }
    for (const edit of substitutions.reverse()) body = body.slice(0, edit.start) + edit.replacement + body.slice(edit.end);
    const projectedColumns = selectProjections(body, dialect, columnAliases);
    if (columnAliases?.length && columnAliases.length !== projectedColumns.length && !projectedColumns.some(column => column.wildcard)) {
      relationIssues.push({ nodeId: target, reason: 'The declared column count differs from the SELECT list.' });
    }
    for (const column of projectedColumns) {
      for (const input of column.inputs) {
        const expanded = expansions.get(input.parts[0].toLowerCase());
        if (expanded) input.parts = expanded.split('.');
      }
    }
    scope.columns = projectedColumns;
    projections.set(target, scope);
    outputFields.set(target, projectedColumns.map(({ name }) => ({ name })));
    const { masked, definitions } = maskSubqueries(body, () => '__subquery_' + subquerySequence++);
    for (const definition of definitions) subqueries.set(definition.id, { label: definition.label, sql: definition.sql });
    for (const definition of definitions) {
      if (definition.type === 'filter') rawEdges.push({ from: definition.id, to: target, kind: 'filter', condition: definition.operator.toUpperCase() + ' (subquery)' });
      collect(definition.sql, definition.id, undefined, bindings);
    }
    const { refs: scopeRefs, outerRefs, issues } = references(masked, subqueries, scope);
    const controls: ControlInput[] = selectClauses(masked).flatMap(({ clause, sql }) => {
      if (clause === 'DISTINCT' && /^distinct\s+on\s*\(/i.test(sql)) {
        return clauseInputs(sql.replace(/^distinct\s+on\s*/i, ''), 'DISTINCT ON', dialect);
      }
      if (!['WHERE', 'HAVING', 'QUALIFY', 'GROUP BY', 'ORDER BY'].includes(clause)) return [];
      const expression = sql.replace(/^\w+(?:\s+by\b)?\s*/i, '');
      const positional = clause === 'GROUP BY' || clause === 'ORDER BY';
      const items = positional ? splitSelectExpressions(expression) : [expression];
      return items.flatMap((item): ControlInput[] => {
        const key = clause === 'ORDER BY' ? stripSortDirection(item) : item;
        // Resolve after applying the schema. SELECT * can change the position of every following item.
        if (positional && /^[1-9]\d*$/.test(key)) return [{ parts: [key], role: clause, ordinal: Number(key) }];
        return clauseInputs(key, clause, dialect).flatMap(input => {
          if (subqueries.has(input.parts[0])) return [];
          const matches = clause === 'WHERE' || input.parts.length !== 1 ? [] : projectedColumns.filter(field =>
            field.identifier && sameIdentifier(field.identifier, input.parts[0]));
          return matches.length === 1 ? matches[0].inputs.map(value => ({ ...value, role: clause })) : [input];
        });
      });
    });
    let relationCount = 0;
    for (const ref of outerRefs) {
      relationCount++;
      if (ref.joinColumns?.length) scope.using = [...new Set([...(scope.using ?? []), ...ref.joinColumns])];
      if (ref.condition && !ref.joinColumns?.length && !/^using\b/i.test(ref.condition)) controls.push(...clauseInputs(ref.condition, 'JOIN', dialect));
      for (const name of ref.joinColumns ?? []) {
        // A later join does not participate in this equality.
        controls.push({ parts: [name], role: 'JOIN', usingEnd: relationCount });
      }
    }
    for (const control of controls) {
      const expanded = expansions.get(control.parts[0].toLowerCase());
      if (expanded) control.parts = expanded.split('.');
    }
    if (controls.length) {
      for (const column of projectedColumns) column.controls = [...(column.controls ?? []), ...controls];
    }
    for (const reason of issues) relationIssues.push({ nodeId: target, reason });
    scopeRefs.forEach((ref) => {
      const bound = ref.kind === 'cte' && ref.identifier ? bindings.get(bindingKey(ref.identifier ?? ref.name)) : undefined;
      const cte = bound ? { name: bound } : undefined;
      const from = bound ?? (ctes.some(item => item.name === ref.name) ? 'source:' + ref.name : ref.name);
      if (outerRefs.has(ref)) scope.relations.push({ nodeId: from, qualifiers: ref.qualifiers, usingKeys: ref.joinColumns, ...(ref.join === 'filter' && { membershipOnly: true }) });
      const sourceAlias = ref.alias || ref.name.split('.').pop();
      const columns = ref.joinColumns?.length ? ref.joinColumns : joinColumns(ref.condition);
      const joinClauses = ref.joinOperator ? [{ operator: ref.joinOperator, condition: ref.condition }] : undefined;
      if (ref.condition) {
        const conditions = joinConditionsByTarget.get(target) || [];
        conditions.push({ condition: ref.condition, joinColumns: columns });
        joinConditionsByTarget.set(target, conditions);
      }
      if (cte && (from === target || (recursiveCtes.has(from) && branchOwners.get(target) === from))) {
        recursiveCtes.add(from);
        rawEdges.push({ from, to: target, kind: 'recursive', condition: ref.condition, joinClauses, sourceAlias });
        return;
      }
      const aliases = aliasesByNode.get(from) || new Set<string>();
      if (sourceAlias) aliases.add(sourceAlias.toLowerCase());
      aliasesByNode.set(from, aliases);
      if (!cte && !subqueries.has(from)) {
        external.set(from, { label: ref.name, sqlIdentifier: ref.identifier, kind: ref.kind === 'cte' ? 'source' : ref.kind });
        const fields = referencedColumns(ref, projectedColumns, scopeRefs.length === 1);
        externalFields.set(from, [...new Map([...(externalFields.get(from) || []), ...fields].map((field) => [field.name, field])).values()]);
      }
      rawEdges.push({ from, to: target, kind: ref.join, condition: ref.condition, joinClauses, joinColumns: columns, sourceAlias });
    });
    if (definitions.length) nestedQueries.set(target, definitions.filter(d => d.type !== 'relation').map(d => d.id));
    for (const definition of definitions) {
      const inner = projections.get(definition.id)!;
      linkOuterReferences(definition.id, scope.relations);
      if (definition.type === 'filter') {
        const predicate = inner.columns[0];
        if (!predicate) continue;
        for (const column of scope.columns) {
          const role = definition.operator.toUpperCase();
          (column.controls ??= []).push({ role, parts: [definition.id], location: { nodeId: definition.id, index: 0 } });
        }
      }
      if (definition.type === 'scalar') {
        rawEdges.push({ from: definition.id, to: target, kind: 'from' });
        const expressions = splitSelectExpressions(projectionList(masked));
        const index = expressions.findIndex(expression => expression.includes(definition.id));
        if (index >= 0) {
          const column = scope.columns[index];
          const outer = readProjection(expressions[index], index, dialect);
          column.inputs = outer.inputs.map(input => {
            const scalar = definitions.find(item => item.type === 'scalar' && input.parts[0] === item.id);
            return scalar ? { ...input, location: { nodeId: scalar.id, index: 0 } } : input;
          });
          column.issue = inner.columns.length === 1 ? outer.issue : 'A scalar subquery must return one column.';
        }
      }
    }
  };
  const statementRanges = new Map<string, { start: number; end: number }>();
  const writeTargets = new Map<string, string>();
  let statementStart = 0;
  const tables: Bindings = new Map();
  const scriptText = script.length > 1 ? stripSqlComments(sql) : sql;
  script.forEach((statement, index) => {
    const info = statementInfo(stripSqlComments(statement).trim().replace(/;+$/, ''));
    const last = index === script.length - 1;
    const target = last ? 'FINAL OUTPUT' : '__statement_' + (index + 1);
    const start = scriptText.indexOf(statement, statementStart);
    if (start >= 0 && (script.length > 1 || info.target)) {
      statementStart = start + statement.length;
      statementRanges.set(target, { start, end: statementStart });
    }
    if (info.kind) writeTargets.set(target, info.kind);
    const label = info.target ? info.kind + ' · ' + info.target : 'Statement ' + (index + 1);
    if (info.issue) relationIssues.push({ nodeId: target, reason: 'Statement ' + (index + 1) + ' · ' + info.issue });
    if (last && info.target) outputLabel = label;
    const query = extractCtes(info.body);
    const bindings = new Map(tables);
    const declarations = query.ctes.map(cte => {
      const name = script.length === 1 ? cte.name : target + '.' + cte.name;
      bindings.set(bindingKey(cte.identifier), name);
      return { ...cte, name };
    });
    ctes.push(...declarations);
    for (const cte of declarations) {
      if (/\b(?:union|intersect|except)\b/i.test(cte.body) &&
        references(cte.body).refs.some(ref => ref.identifier && bindings.get(bindingKey(ref.identifier)) === cte.name)) {
        recursiveCtes.add(cte.name);
      }
      collect(cte.body, cte.name, cte.columnAliases, bindings);
    }
    if (last) finalSql = query.finalSql;
    else subqueries.set(target, { label, sql: query.finalSql });
    collect(query.finalSql, target, info.aliases, bindings);
    if (info.target) tables.set(info.target.toLowerCase(), target);
  });
  const parentsByTarget = new Map<string, string[]>();
  rawEdges.forEach((edge) => {
    if (edge.from === edge.to) return;
    const parents = parentsByTarget.get(edge.to);
    if (parents) parents.push(edge.from);
    else parentsByTarget.set(edge.to, [edge.from]);
  });
  const cache = new Map<string, number>();
  const depthOf = (id: string, visiting = new Set<string>()): number => {
    if (external.has(id)) return 0;
    if (cache.has(id)) return cache.get(id)!;
    if (visiting.has(id)) return 1;
    visiting.add(id);
    const parents = parentsByTarget.get(id) || [];
    const depth = parents.length ? 1 + Math.max(...parents.map((parent) => depthOf(parent, new Set(visiting)))) : 1;
    cache.set(id, depth); return depth;
  };
  const all = [
    ...[...external].map(([id, relation]) => { const fields = externalFields.get(id) || []; return { id, ...relation, isRecursive: false, sql: '', columns: fields.length, fields, joinFields: [] as string[] }; }),
    ...[...subqueries].map(([id, subquery]) => { const fields = outputFields.get(id)!; return { id, statementRange: statementRanges.get(id), writeKind: writeTargets.get(id), label: subquery.label, kind: 'subquery' as NodeKind, isRecursive: false, sql: subquery.sql, columns: fields.length, fields, joinFields: [] as string[] }; }),
    ...ctes.map((cte) => { const fields = outputFields.get(cte.name)!; return { id: cte.name, label: cte.name, sqlIdentifier: cte.identifier, kind: 'cte' as NodeKind, isRecursive: recursiveCtes.has(cte.name), sql: cte.body, columns: fields.length, fields, joinFields: [] as string[] }; }),
    (() => { const fields = outputFields.get('FINAL OUTPUT')!; return { id: 'FINAL OUTPUT', statementRange: statementRanges.get('FINAL OUTPUT'), writeKind: writeTargets.get('FINAL OUTPUT'), label: outputLabel, kind: 'output' as NodeKind, isRecursive: false, sql: finalSql, columns: fields.length, fields, joinFields: [] as string[] }; })(),
  ];
  const nonOutputNodes = all.filter((node) => node.id !== 'FINAL OUTPUT');
  const maxPredecessorDepth = nonOutputNodes.reduce((max, node) => Math.max(max, node.kind === 'source' || node.kind === 'model' ? 0 : depthOf(node.id)), 0);
  const finalOutputCalculated = depthOf('FINAL OUTPUT');
  const finalOutputDepth = Math.max(finalOutputCalculated, maxPredecessorDepth ? maxPredecessorDepth + 1 : 1);

  const layers = new Map<number, typeof all>();
  all.forEach((node) => {
    const depth = node.id === 'FINAL OUTPUT' ? finalOutputDepth : (node.kind === 'source' || node.kind === 'model' ? 0 : depthOf(node.id));
    const layer = layers.get(depth);
    if (layer) layer.push(node);
    else layers.set(depth, [node]);
  });
  const uniqueEdges = new Map<string, Omit<FlowEdge, 'id'>>();
  rawEdges.forEach((edge) => {
    const key = `${edge.from}\u0000${edge.to}`;
    const existing = uniqueEdges.get(key);
    if (!existing) {
      uniqueEdges.set(key, edge);
      return;
    }
    const conditions = [...new Set([existing.condition, edge.condition].filter(Boolean))] as string[];
    const mergedColumns = [...new Set([...(existing.joinColumns || []), ...(edge.joinColumns || [])])];
    const joinClauses = [...(existing.joinClauses ?? []), ...(edge.joinClauses ?? [])];
    uniqueEdges.set(key, {
      ...existing,
      kind: existing.kind === 'from' && edge.kind !== 'from' ? edge.kind : existing.kind,
      condition: conditions.length ? conditions.join(' AND ') : undefined,
      joinClauses: joinClauses.length ? joinClauses : undefined,
      joinColumns: mergedColumns.length ? mergedColumns : undefined,
      sourceAlias: edge.condition ? edge.sourceAlias : existing.sourceAlias,
    });
  });
  const edges: FlowEdge[] = [...uniqueEdges.values()].map((edge, index) => ({ ...edge, id: `edge-${index}` }));
  const joinFieldsByNode = new Map<string, Set<string>>();
  const joinDescriptors = [...joinConditionsByTarget].flatMap(([target, conditions]) => conditions.map((condition) => ({ target, ...condition })));
  joinDescriptors.forEach((joinDescriptor) => {
    edges.filter((candidate) => candidate.to === joinDescriptor.target).forEach((candidate) => {
      const aliases = aliasesByNode.get(candidate.from) || new Set([candidate.sourceAlias?.toLowerCase() || candidate.from.toLowerCase()]);
      const labels = /^using\s*\(/i.test(joinDescriptor.condition)
        ? (joinDescriptor.joinColumns || []).map((column) => `key ${column}`)
        : [...aliases].flatMap((alias) => joinFieldLabels(joinDescriptor.condition, alias));
      if (!labels.length) return;
      const fields = joinFieldsByNode.get(candidate.from) || new Set<string>();
      labels.forEach((label) => fields.add(label));
      joinFieldsByNode.set(candidate.from, fields);
    });
  });
  const sortedLayers = [...layers.entries()].sort(([a], [b]) => a - b);
  const maxNodesInCol = Math.max(...sortedLayers.map(([, layer]) => layer.length), 1);
  const totalGraphHeight = (maxNodesInCol - 1) * 142;

  const nodes: FlowNode[] = [];
  sortedLayers.forEach(([, layer], colIndex) => {
    const colHeight = (layer.length - 1) * 142;
    const startY = 86 + (totalGraphHeight - colHeight) / 2;
    layer.forEach((node, index) => {
      nodes.push({
        ...node,
        joinFields: [...(joinFieldsByNode.get(node.id) || [])],
        row: colIndex,
        x: 80 + colIndex * 280,
        y: Math.round(startY + index * 142 + (colIndex % 2) * 16),
      });
    });
  });
  return { nodes, edges, projections, relationIssues, cteCount: ctes.length, joinCount: edges.filter((edge) => !['from', 'filter', 'recursive'].includes(edge.kind)).length, recursiveCount: recursiveCtes.size };
}
