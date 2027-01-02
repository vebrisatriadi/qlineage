import { cleanName, identifierParts, isQuotedIdentifier, joinPredicate, maskDbtTemplate, maskSqlQuotes,
  qualifiedMatch, sameIdentifier, sqlTokens, stripSqlComments } from './sql-syntax.ts';
import { splitSelectExpressions } from './sql-projections.ts';
import type { ColumnProjection, ProjectionScope, NodeKind, JoinKind } from './lineage-types';

export function extractCtes(sql: string) {
  const cleaned = stripSqlComments(sql.replace(/\{%-?[\s\S]*?-?%\}|\{\{\s*config[\s\S]*?\}\}/gi,
    (template) => template.replace(/[^\r\n]/g, ' ')));
  const syntax = maskSqlQuotes(cleaned);
  const withIndex = syntax.search(/\bwith\b/i);
  const ctes: { name: string; identifier: string; quoted: boolean; body: string; start: number; end: number; columnAliases: string[] }[] = [];
  if (withIndex < 0) return { ctes, finalSql: cleaned };
  let cursor = withIndex + 4;
  const recursive = cleaned.slice(cursor).match(/^\s*recursive\b/i);
  if (recursive) cursor += recursive[0].length;
  while (cursor < cleaned.length) {
    while (/[\s,]/.test(cleaned[cursor] ?? '')) cursor++;
    const match = cleaned.slice(cursor).match(/^((?:[\w$.-]+|"[^"]+"|`[^`]+`))(?:\s*\(([^)]*)\))?\s+as\s+(?:(?:not\s+)?materialized\s+)?\(/i);
    if (!match) break;
    const name = cleanName(match[1]);
    const open = cursor + match[0].lastIndexOf('(');
    let depth = 1, i = open + 1;
    for (; i < syntax.length && depth > 0; i++) {
      const char = syntax[i];
      if (char === '(') depth++;
      if (char === ')') depth--;
    }
    const columnAliases = match[2] ? splitSelectExpressions(match[2]) : [];
    ctes.push({ name, identifier: match[1], quoted: isQuotedIdentifier(match[1]), body: cleaned.slice(open + 1, i - 1).trim(), start: cursor, end: i, columnAliases });
    cursor = i;
    if (!cleaned.slice(cursor).match(/^\s*,/)) break;
  }
  return { ctes, finalSql: ctes.length ? cleaned.slice(cursor).replace(/^\s*,/, '').trim() : cleaned };
}

function relationOperators(sql: string) {
  const syntax = maskDbtTemplate(sql);
  const operators: { start: number; end: number; operator: string; depth: number }[] = [];
  const scopes: ('select' | 'from' | 'afterFrom' | undefined)[] = [];
  let depth = 0, consumed = 0, previous = '', beforePrevious = '';
  for (const token of sqlTokens(syntax)) {
    if (token.kind === 'comment' || token.start < consumed) continue;
    const word = token.text.toLowerCase();
    if (word === ')' || word === ']') {
      scopes[depth] = undefined;
      depth = Math.max(0, depth - 1);
    } else if (word === '(' || word === '[') {
      depth++;
    } else if (token.kind === 'code' && previous !== '.') {
      if (word === 'select') scopes[depth] = 'select';
      if (/^(?:where|group|having|qualify|window|order|limit|offset|fetch|union|intersect|except|;)$/.test(word)
        && scopes[depth] === 'from') scopes[depth] = 'afterFrom';
      const comparison = previous === 'distinct' && (beforePrevious === 'is' || beforePrevious === 'not');
      if (word === 'from' && !comparison && scopes[depth] === 'select') {
        scopes[depth] = 'from';
        operators.push({ start: token.start, end: token.end, operator: 'from', depth });
      } else if (scopes[depth] === 'from') {
        const join = /^(?:natural\s+)?(?:(?:(?:left|right|full|inner|cross)(?:\s+(?:outer|semi|anti))?|semi|anti)\s+)?join\b/i.exec(syntax.slice(token.start));
        if (word === ',' || join) {
          const operator = join?.[0].toLowerCase() ?? ',';
          consumed = token.start + operator.length;
          operators.push({ start: token.start, end: consumed, operator, depth });
        }
      }
    }
    beforePrevious = previous;
    previous = token.kind === 'code' ? word : '';
  }
  return operators;
}

const relationPattern = /\s*(@[^\s,;)]+|(?:`[^`]+`|"(?:[^"]|"")+"|[\w$-]+)(?:\.(?:`[^`]+`|"(?:[^"]|"")+"|[\w$-]+))*)(?:\s+(?:as\s+)?(?!(?:at|before|changes|for|tablesample|on|using|natural|left|right|full|inner|outer|semi|anti|cross|join|where|group|order|having|qualify|window|limit|union|intersect|except|offset|fetch)\b)(`[^`]+`|"(?:[^"]|"")+"|[\w$-]+))?/iy;

export function findSqlRelationRange(sql: string, kind: 'cte' | 'source', identifier: string) {
  if (kind === 'cte') {
    const match = extractCtes(sql).ctes.find((cte) => sameIdentifier(cte.identifier, identifier));
    return match ? { from: match.start, to: match.end } : null;
  }

  // Mask comments without moving the offsets in the editor document.
  const cleaned = stripSqlComments(sql);
  for (const { end } of relationOperators(cleaned)) {
    relationPattern.lastIndex = end;
    const match = relationPattern.exec(cleaned);
    if (!match || !qualifiedMatch(identifier, identifierParts(match[1]))) continue;
    const from = end + match[0].indexOf(match[1]);
    return { from, to: from + match[1].length };
  }
  return null;
}

export function maskSubqueries(sql: string, createId: () => string) {
  const definitions: { id: string; label: string; sql: string; type: 'relation' | 'filter' | 'scalar'; operator: string }[] = [];
  const syntax = maskSqlQuotes(sql);
  const candidates = [
    ...relationOperators(sql).flatMap(({ end, operator }) => {
      const opening = /^\s*\(/.exec(syntax.slice(end));
      return opening ? [{ open: end + opening[0].length - 1, operator }] : [];
    }),
    ...[...syntax.matchAll(/\b(in|exists)\s*\(/gi)].map((match) => ({
      open: match.index + match[0].length - 1, operator: match[1].toLowerCase(),
    })),
    ...[...syntax.matchAll(/\(\s*(?=select\b|with\b)/gi)].map(match => ({ open: match.index, operator: 'scalar' })),
  ].sort((left, right) => left.open - right.open);
  let cursor = 0, masked = '';
  for (const { open, operator } of candidates) {
    if (open < cursor) continue;
    let depth = 1, index = open + 1;
    for (; index < syntax.length && depth > 0; index++) {
      const char = syntax[index];
      if (char === '(') depth++;
      if (char === ')') depth--;
    }
    const body = sql.slice(open + 1, index - 1).trim();
    if (!/^\s*(select|with)\b/i.test(body)) continue;
    const id = createId();
    const type = operator === 'scalar' ? 'scalar' : /^(in|exists)$/i.test(operator) ? 'filter' : 'relation';
    const alias = sql.slice(index).match(/^\s+(?:as\s+)?([\w"`-]+)/i)?.[1];
    const number = id.match(/(\d+)$/)?.[1] || String(definitions.length + 1);
    definitions.push({ id, label: type === 'filter' ? `${operator.toUpperCase()} subquery ${number}` : alias ? `${cleanName(alias)} (subquery)` : `Subquery ${number}`, sql: body, type, operator });
    masked += sql.slice(cursor, open) + ' ' + id + ' ';
    cursor = index;
  }
  return { masked: masked + sql.slice(cursor), definitions };
}

export function referencedColumns(ref: RelationReference, columns: ColumnProjection[], singleSource: boolean) {
  const names = new Set<string>();
  const matches = (parts: string[]) => ref.qualifiers.some(q => qualifiedMatch(q, parts));
  for (const column of columns) {
    if (column.wildcard && (!column.wildcard.length || matches(column.wildcard))) names.add('*');
    for (const { parts } of [...column.inputs, ...(column.controls ?? [])]) {
      if (parts.length === 1 ? singleSource : matches(parts.slice(0, -1))) {
        names.add(cleanName(parts[parts.length - 1]));
      }
    }
  }
  return [...names].map(name => ({ name }));
}

export function joinColumns(condition?: string) {
  if (!condition) return [];
  const columns = new Set<string>();
  const comparison = /([\w"`-]+\.[\w"`-]+)\s*(?:=|<=>|is\s+not\s+distinct\s+from)\s*([\w"`-]+\.[\w"`-]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = comparison.exec(condition))) columns.add(`${match[1]} = ${match[2]}`);
  return [...columns];
}

function joinColumnNames(condition?: string, alias?: string, excludeAlias = false) {
  if (!condition) return [];
  const columns = new Set<string>();
  const aliases = new Set((alias || '').replace(/["`]/g, '').toLowerCase().split('.'));
  const qualified = /([\w"`-]+)\.([\w"`-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = qualified.exec(condition))) {
    const matchesAlias = aliases.has(cleanName(match[1]).toLowerCase());
    if ((!excludeAlias && matchesAlias) || (excludeAlias && !matchesAlias)) columns.add(cleanName(match[2]));
  }
  return [...columns];
}

export function joinFieldLabels(condition?: string, alias?: string) {
  if (!condition) return [];
  const names = joinColumnNames(condition, alias);
  const equalityFields = new Set<string>();
  const aliases = new Set((alias || '').replace(/["`]/g, '').toLowerCase().split('.'));
  const comparison = /([\w"`-]+)\.([\w"`-]+)\s*(?:=|<=>|is\s+not\s+distinct\s+from)\s*([\w"`-]+)\.([\w"`-]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = comparison.exec(condition))) {
    if (aliases.has(cleanName(match[1]).toLowerCase())) equalityFields.add(cleanName(match[2]).toLowerCase());
    if (aliases.has(cleanName(match[3]).toLowerCase())) equalityFields.add(cleanName(match[4]).toLowerCase());
  }
  const isTimeWindow = /\bbetween\b|\binterval\b/i.test(condition);
  return names.map((name) => equalityFields.has(name.toLowerCase()) ? `key ${name}` : `${isTimeWindow ? 'time' : 'range'} ${name}`);
}

type RelationReference = {
  name: string;
  identifier?: string;
  quoted: boolean;
  alias?: string;
  qualifiers: string[];
  kind: NodeKind;
  join: JoinKind;
  joinOperator?: string;
  condition?: string;
  joinColumns?: string[];
};

export function references(sql: string, subqueries = new Map<string, { label: string; sql: string }>(), scope?: ProjectionScope) {
  const refs: RelationReference[] = [];
  const dbt = new Map<string, { name: string; kind: NodeKind }>();
  const cleaned = stripSqlComments(sql);
  const cleanedSyntax = maskSqlQuotes(cleaned);
  const normalized = cleaned.replace(/\{\{\s*(ref|source)\s*\(\s*([^)]*?)\s*\)\s*\}\}/gi, (match, macro: string, argumentsText: string, offset: number) => {
    if (cleanedSyntax[offset] !== '{') return match;
    const names = [...argumentsText.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1]);
    const isSource = macro.toLowerCase() === 'source';
    const name = isSource ? (names.length >= 2 ? `${names[0]}.${names[1]}` : undefined) : names.at(-1);
    if (!name) return match;
    const token = `dbt_${isSource ? 'source' : 'ref'}_${dbt.size}`;
    dbt.set(token, { name, kind: isSource ? 'source' : 'model' });
    return token;
  });
  const outerRefs = new Set<RelationReference>();
  const issues = new Set<string>();
  for (const { end, operator, depth } of relationOperators(normalized)) {
    const isOuter = depth === 0;
    const after = operator === ',' ? 'a FROM-list comma' : operator.replace(/\s+/g, ' ').toUpperCase();
    const report = (reason: string) => {
      issues.add(reason);
      if (scope && isOuter) scope.incomplete = true;
    };
    relationPattern.lastIndex = end;
    const match = relationPattern.exec(normalized);
    if (!match) {
      report(`A relation after ${after} could not be identified.`);
      continue;
    }
    const rawToken = match[1];
    const raw = cleanName(rawToken);
    const quoted = isQuotedIdentifier(rawToken);
    const unsupported = !quoted && /^(select|unnest|lateral|flatten|table|values|generator|generate_series|generate_array|sequence|range|explode|posexplode|inline|json_table|xmltable|openrowset|openquery|changetable|containstable|freetexttable|predict)$/i.test(raw);
    const rawEnd = end + match[0].indexOf(rawToken) + rawToken.length;
    if (unsupported || /^\s*\(/.test(normalized.slice(rawEnd))) {
      report(`The relation or table function ${raw} after ${after} could not be mapped.`);
      continue;
    }
    const token = dbt.get(raw);
    const isFileBackedSource = /^(?:delta|parquet|orc|avro|json|csv|text|binaryfile)\.`/i.test(rawToken);
    const joinWord = operator.match(/\b(left|right|full|inner|cross)\b/)?.[1];
    const membership = /\b(?:semi|anti)\b/i.test(operator);
    const join = membership ? 'filter' : operator === 'from' || operator === ',' ? 'from' : ((joinWord || 'inner') as JoinKind);
    const joinOperator = join === 'from' ? undefined : operator.replace(/\s+/g, ' ').replace(' outer ', ' ')
      .replace(/^(natural )?join$/, '$1inner join').toUpperCase();
    const predicate = join === 'from' || join === 'cross' ? undefined : joinPredicate(normalized, relationPattern.lastIndex);
    if (scope && isOuter && operator.startsWith('natural')) scope.mergesJoinColumns = true;
    const usingColumns = predicate?.clause === 'USING' ? predicate.value.match(/^\(([\s\S]*)\)$/)?.[1] : undefined;
    let condition = predicate?.clause === 'USING' ? 'USING ' + predicate.value : predicate?.value;
    if (condition && subqueries.size) {
      const parts = [...sqlTokens(condition)].filter((token) => token.kind === 'code' && subqueries.has(token.text));
      for (const token of parts.reverse()) {
        condition = condition.slice(0, token.start) + '(' + subqueries.get(token.text)!.sql + ')' + condition.slice(token.end);
      }
    }
    const joinColumns = usingColumns && splitSelectExpressions(usingColumns).filter(Boolean);
    if (scope && isOuter && predicate?.clause === 'USING' && !joinColumns?.length) scope.mergesJoinColumns = true;
    const name = token?.name || raw;
    const qualifier = token?.name ?? rawToken;
    const qualifierParts = qualifier.match(/`[^`]+`|"(?:[^"]|"")+"|[^.]+/g) ?? [qualifier];
    const qualifiers = match[2] ? [match[2]] : [qualifier, qualifierParts.at(-1)!];
    const ref = { name, identifier: token ? undefined : rawToken, quoted, alias: match[2] ? cleanName(match[2]) : undefined, qualifiers, kind: token?.kind || (isFileBackedSource ? 'source' : subqueries.has(raw) ? 'subquery' : 'cte'), join, joinOperator, condition, joinColumns: joinColumns || undefined } satisfies RelationReference;
    refs.push(ref);
    if (isOuter) outerRefs.add(ref);
  }
  return { refs, outerRefs, issues };
}
