import { topLevelTokens } from './query-scopes.ts';
import { cleanName, hasMultipleStatements, isQuotedIdentifier, maskDbtTemplate, maskSqlQuotes, namedWindows,
  normalizeSql, selectClauses, sqlTokens, stripSqlComments } from './sql-syntax.ts';
import type { AggregateKind, ColumnProjection } from './lineage-types';
import type { SqlDialect } from './sql-dialect.ts';

function topLevelSelectList(sql: string) {
  const statement = stripSqlComments(sql);
  const syntax = maskSqlQuotes(statement);
  let depth = 0;
  let selectEnd = -1;

  for (let index = 0; index < syntax.length; index += 1) {
    const char = syntax[index];
    if (char === '(' || char === '[') { depth += 1; continue; }
    if (char === ')' || char === ']') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;

    if (/[\w$.]/.test(syntax[index - 1] ?? '')) continue;
    if (selectEnd < 0 && /^select\b/i.test(syntax.slice(index))) {
      selectEnd = index + 6;
      index += 5;
      continue;
    }
    const isComparisonFrom = /^from\b/i.test(syntax.slice(index)) && /\bis\s+(?:not\s+)?distinct\s*$/i.test(syntax.slice(0, index));
    if (selectEnd >= 0 && !isComparisonFrom && /^(?:from\b|where\b|having\b|qualify\b|window\b|limit\b|(?:order|group)\s+by\b)/i.test(syntax.slice(index))) {
      return statement.slice(selectEnd, index);
    }
  }
  return selectEnd >= 0 ? statement.slice(selectEnd).replace(/(?:;\s*)+$/, '') : '';
}

export function splitSetQuery(sql: string) {
  const parts: string[] = [];
  const operators: string[] = [];
  const orderKeys: string[] = [];
  if (!/\b(?:union|intersect|except)\b/i.test(sql)) return { parts: [sql], operators, orderKeys };
  const statement = stripSqlComments(sql);
  const tokens = [...topLevelTokens(statement)];
  let start = 0;
  for (const [i, token] of tokens.entries()) {
    if (token.kind !== 'code' || !/^(union|intersect|except)$/i.test(token.text)) continue;
    if (tokens[i - 1]?.text === '.' || (token.text.toLowerCase() === 'except' && tokens[i - 1]?.text === '*')) continue;
    let end = i;
    if (/^(all|distinct)$/i.test(tokens[end + 1]?.text ?? '')) end++;
    if (tokens[end + 1]?.text.toLowerCase() === 'by' && tokens[end + 2]?.text.toLowerCase() === 'name') end += 2;
    const branch = statement.slice(start, token.start).trim();
    if (branch) parts.push(branch);
    operators.push(statement.slice(token.start, tokens[end].end));
    start = tokens[end].end;
  }
  // Unparenthesized sorting and pagination apply to the combined result.
  const suffix = operators.length ? tokens.find((token, i) => token.start >= start && token.kind === 'code'
    && (/^(limit|offset|fetch)$/i.test(token.text) && token.start > start && !/^(select|as|[.,])$/i.test(tokens[i - 1]?.text) || (/^order$/i.test(token.text) && /^by$/i.test(tokens[i + 1]?.text)))) : undefined;
  const tail = suffix ? statement.slice(suffix.start) : '';
  const order = selectClauses(tail).find(entry => entry.clause === 'ORDER BY');
  if (order) orderKeys.push(...splitSelectExpressions(order.sql.replace(/^order\s+by\s+/i, '')).map(stripSortDirection));
  const last = statement.slice(start, suffix?.start).trim();
  if (last) parts.push(last);
  return { parts: parts.length ? parts : [statement], operators, orderKeys };
}

// DISTINCT ON contains selection keys before the first projected value.
// Skip the entire key list, including nested functions and quoted commas.
export function projectionList(sql: string) {
  const list = topLevelSelectList(sql);
  if (!/^\s*distinct\s+on\s*\(/i.test(list)) return list;
  const tokens = [...topLevelTokens(list)];
  return list.slice(tokens[3]?.end ?? list.length);
}

export function splitSelectExpressions(selectList: string) {
  const expressions: string[] = [];
  const syntax = maskSqlQuotes(selectList);
  let depth = 0, start = 0;
  for (let i = 0; i <= syntax.length; i++) {
    const char = syntax[i] || ',';
    if (char === '(' || char === '[') depth++;
    if (char === ')' || char === ']') depth--;
    if (char === ',' && depth === 0) { expressions.push(selectList.slice(start, i).trim()); start = i + 1; }
  }
  return expressions.filter(Boolean);
}

const projectionKeywords = new Set([
  'all', 'and', 'any', 'as', 'between', 'case', 'current_date', 'current_time', 'current_timestamp',
  'current_user', 'distinct', 'else', 'end', 'escape', 'false', 'from', 'ilike', 'in', 'is', 'like', 'not',
  'null', 'or', 'some', 'then', 'true', 'when',
]);

function projectionTokens(expression: string) {
  return [...expression.matchAll(/'(?:''|\\[\s\S]|[^'\\])*'|"(?:""|\\[\s\S]|[^"\\])*"|`(?:``|\\[\s\S]|[^`\\])*`|\b\d+(?:\.\d*)?(?:e[+-]?\d+)?\b|[A-Za-z_][\w$]*|::|=>|\S/gi)];
}

const datePart = /^(?:microsecond|millisecond|second|minute|hour|day|week|isoweek|month|quarter|year|isoyear)$/i;
const weekday = /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i;
const clickhouseIntervalUnit = /^(?:year|quarter|month|week|day|hour|minute|second|millisecond|microsecond|nanosecond)$/i;

const unitFirstDateFunctions: Partial<Record<SqlDialect, { functions: RegExp; extraUnits: RegExp }>> = {
  databricks: {
    functions: /^timestamp(?:add|diff)$/i,
    extraUnits: /^dayofyear$/i,
  },
  redshift: {
    functions: /^date(?:add|diff)$/i,
    extraUnits: /^(?:(?:microsecond|millisecond|second|minute|hour|day|week|month|quarter|year|decade)s?|millennium|millennia|mil|mils|century|centuries|c|cents?|decs?|y|yrs?|qtrs?|mons?|w|d|h|hrs?|m|mins?|s|secs?|ms|msecs?|us|usecs?)$/i,
  },
  snowflake: {
    functions: /^(?:date_trunc|date_part|(?:date|time|timestamp)(?:add|diff))$/i,
    extraUnits: /^(?:nanosecond|weekiso|yearofweek|yearofweekiso|dayofweek|dayofweekiso|dayofyear|mon|qtr|yr)$/i,
  },
};

function dateSyntaxTokenIndexes(parts: string[], dialect: SqlDialect) {
  const indexes = new Set<number>();
  const unitFirst = unitFirstDateFunctions[dialect];
  const unitSecond = dialect === 'generic' || dialect === 'bigquery';
  if (!unitFirst && !unitSecond && dialect !== 'clickhouse') return indexes;

  for (let index = 0; index < parts.length; index++) {
    if (parts[index - 1] === '.') continue;
    if (dialect === 'clickhouse') {
      if (/^interval$/i.test(parts[index]) && /^\d+$/.test(parts[index + 1] ?? '') && clickhouseIntervalUnit.test(parts[index + 2] ?? '')) {
        indexes.add(index);
        indexes.add(index + 2);
      }
      continue;
    }
    if (parts[index + 1] !== '(') continue;

    if (unitFirst) {
      if (unitFirst.functions.test(parts[index])
        && parts[index + 3] === ','
        && (datePart.test(parts[index + 2]) || unitFirst.extraUnits.test(parts[index + 2]))) {
        indexes.add(index + 2);
      }
      continue;
    }
    if (!/^(?:date|datetime|time|timestamp)_trunc$/i.test(parts[index])) continue;

    // Generic SQL also accepts the unit-first form when the unit is a string.
    if (dialect === 'generic' && parts[index + 2]?.startsWith("'") && parts[index + 3] === ',') continue;
    let depth = 0;
    for (let argument = index + 2; argument < parts.length; argument++) {
      const token = parts[argument];
      if (depth === 0 && token === ')') break;
      if (depth === 0 && token === ',') {
        const part = parts[argument + 1];
        const next = parts[argument + 2];
        if (datePart.test(part ?? '') && (next === ')' || next === ',')) {
          indexes.add(argument + 1);
        } else if (/^week$/i.test(part ?? '') && next === '('
          && weekday.test(parts[argument + 3] ?? '') && parts[argument + 4] === ')'
          && [')', ','].includes(parts[argument + 5])) {
          indexes.add(argument + 1);
          indexes.add(argument + 3);
        }
        break;
      }
      if (token === '(' || token === '[') depth++;
      if (token === ')' || token === ']') depth--;
    }
  }
  return indexes;
}

function isDoubleQuotedString(token: string, dialect: SqlDialect) {
  return dialect === 'bigquery' && token.startsWith('"');
}

export type ControlInput = NonNullable<ColumnProjection['controls']>[number];

// Expressions inside an aggregate's FILTER and ORDER BY belong to that
// aggregate alone. Use token offsets to avoid splitting on nested functions,
// commas in literals or a second aggregate in the same expression.
function projectionModifiers(value: string, dialect: SqlDialect) {
  const tokens = [...sqlTokens(value)].filter(token => token.kind !== 'comment');
  const edits: { start: number; end: number; replacement: string }[] = [];
  const controls: ControlInput[] = [];
  const opens: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i].text.toLowerCase();
    const previous = tokens[i - 1]?.text;
    const next = tokens[i + 1]?.text.toLowerCase();
    if (word === '(') opens.push(i);
    if (word === ')') opens.pop();

    const window = word === 'over' && previous === ')' && next;
    const filter = word === 'filter' && previous === ')' && next === '(' && /^where$/i.test(tokens[i + 2]?.text);
    const within = word === 'within' && previous === ')' && next === 'group' && tokens[i + 2]?.text === '(';
    const ordered = word === 'order' && next === 'by' && opens.length > 0;
    if (!window && !filter && !within && !ordered) continue;

    const open = ordered ? opens.at(-1)! : i + (within ? 2 : 1);
    let end = open;
    if (tokens[open].text === '(') {
      let depth = 1;
      while (depth && end + 1 < tokens.length) {
        const text = tokens[++end].text;
        if (text === '(') depth++;
        if (text === ')') depth--;
      }
      if (depth) continue;
    }
    const start = tokens[i].start;
    let stop = tokens[end].end;
    let replacement = ' ';
    if (window) {
      controls.push(...windowInputs(value.slice(tokens[open].start, stop), dialect));
    } else if (filter) {
      controls.push(...clauseInputs(value.slice(tokens[i + 2].end, tokens[end].start), 'FILTER', dialect));
    } else {
      const order = within ? open + 1 : i;
      if (!/^order$/i.test(tokens[order]?.text) || !/^by$/i.test(tokens[order + 1]?.text)) continue;
      const keys = value.slice(tokens[order + 1].end, tokens[end].start);
      // Ordered-set statistics return the measured expression itself.
      if (within && /\b(?:percentile_cont|percentile_disc|mode)\s*\([^()]*\)\s*$/i.test(value.slice(0, start))) {
        replacement = ' + (' + stripSortDirection(keys) + ')';
      } else {
        controls.push(...clauseInputs(keys, 'Aggregate order', dialect));
      }
      if (ordered) {
        // The closing parenthesis belongs to the enclosing aggregate.
        stop = tokens[end].start;
        opens.pop();
      }
    }
    edits.push({ start, end: stop, replacement });
    i = end;
  }
  let direct = value;
  for (const { start, end, replacement } of edits.reverse()) direct = direct.slice(0, start) + replacement + direct.slice(end);
  return { direct, controls };
}

export function stripSortDirection(text: string) {
  return splitSelectExpressions(text).map(item => {
    const tokens = [...topLevelTokens(item)];
    let end = tokens.length;
    if (/^(?:first|last)$/i.test(tokens[end - 1]?.text) && /^nulls$/i.test(tokens[end - 2]?.text)) end -= 2;
    if (end > 1 && /^(?:asc|desc)$/i.test(tokens[end - 1]?.text) && tokens[end - 2].text !== '.') end--;
    return item.slice(0, tokens[end]?.start).trim();
  }).join(', ');
}

// Identify syntax by position, so year and day still work as column names.
function expressionSyntaxIndexes(parts: string[], dialect: SqlDialect) {
  const indexes = dateSyntaxTokenIndexes(parts, dialect);
  const unit = /^(?:microseconds?|milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|quarters?|years?)$/i;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i - 1] === '.') continue;
    const word = parts[i].toLowerCase();
    if (word === 'extract' && parts[i + 1] === '(') {
      const week = /^week$/i.test(parts[i + 2]) && parts[i + 3] === '(' && weekday.test(parts[i + 4]) && parts[i + 5] === ')';
      const from = week ? i + 6 : i + 3;
      if (/^from$/i.test(parts[from])) {
        for (let pos = i; pos <= from; pos++) indexes.add(pos);
      }
    }
    if (word === 'trim' && parts[i + 1] === '(' && /^(?:leading|trailing|both)$/i.test(parts[i + 2])) indexes.add(i + 2);
    if (word === 'interval' && parts[i + 1]?.startsWith("'")) {
      indexes.add(i);
      if (unit.test(parts[i + 2] ?? '')) {
        indexes.add(i + 2);
        if (/^to$/i.test(parts[i + 3]) && unit.test(parts[i + 4])) {
          indexes.add(i + 3);
          indexes.add(i + 4);
        }
      }
    }
    if (word === 'interval' && (dialect === 'bigquery' || dialect === 'generic') &&
      /^\d+$/.test(parts[i + 1] ?? '') && (unit.test(parts[i + 2] ?? '') || datePart.test(parts[i + 2] ?? ''))) {
      indexes.add(i);
      indexes.add(i + 2);
    }
    if (word === 'at' && /^time$/i.test(parts[i + 1]) && /^zone$/i.test(parts[i + 2])) {
      indexes.add(i);
      indexes.add(i + 1);
      indexes.add(i + 2);
    }
  }
  return indexes;
}


function projectionAlias(expression: string, dialect: SqlDialect) {
  const isColumnIdentifier = (token: string | undefined): token is string => Boolean(token &&
    ((isQuotedIdentifier(token) && !isDoubleQuotedString(token, dialect)) || /^[A-Za-z_][\w$]*$/.test(token)));
  const normalized = expression.replace(/^(?:distinct|all)\s+/i, '')
    .replace(/^top\s*(?:\(\s*\d+\s*\)|\d+)\s+(?:percent\s+)?(?:with\s+ties\s+)?/i, '');
  const tokens = projectionTokens(normalized);
  const last = tokens.at(-1);
  const beforeLast = tokens.at(-2);
  let alias: string | undefined;
  let expressionEnd = normalized.length;
  if (last && isColumnIdentifier(last[0])) {
    const explicitAlias = beforeLast?.[0].toLowerCase() === 'as';
    const gap = beforeLast ? normalized.slice(beforeLast.index + beforeLast[0].length, last.index) : '';
    const canEndExpression = beforeLast && (/^(?:\)|\]|\d|')/.test(beforeLast[0]) || isDoubleQuotedString(beforeLast[0], dialect)
      || (isColumnIdentifier(beforeLast[0]) && (!projectionKeywords.has(beforeLast[0].toLowerCase()) || /^(?:end|null|true|false)$/i.test(beforeLast[0]))));
    const implicitAlias = Boolean(gap && canEndExpression && !projectionKeywords.has(last[0].toLowerCase())
      && !/^(?:precision|varying|with|without|time|zone)$/i.test(last[0]));
    if (explicitAlias || (implicitAlias && !/^\s*(?:[\w$.]+\.)?\*\s+(?:exclude|rename)\b/i.test(normalized))) {
      alias = last[0];
      expressionEnd = explicitAlias ? beforeLast.index : last.index;
      tokens.splice(explicitAlias ? -2 : -1);
    }
  }

  return { alias, tokens, value: normalized.slice(0, expressionEnd).trim(), isColumnIdentifier };
}

export function readProjection(expression: string, index: number, dialect: SqlDialect): ColumnProjection {
  const { alias, tokens, value, isColumnIdentifier } = projectionAlias(expression, dialect);
  const property = /^([\w$.]+)(?:\s*\[\s*(?:\d+|'[^']+'|(?:safe_)?(?:offset|ordinal)\(\d+\))\s*\])+(?:\.[\w$]+)*$/i.exec(value);
  if (property) return { name: cleanName(alias ?? value.split('.').at(-1)!), identifier: alias, expression: value, inputs: [{ parts: property[1].split('.') }] };
  if (dialect === 'snowflake' && value.includes(':')) {
    const path = /^([\w$.]+):[\w$.]+(?:\[\d+\])?(?:::\w+)?$/i.exec(value);
    if (path) return { name: cleanName(alias ?? value), identifier: alias, expression: value, inputs: [{ parts: path[1].split('.') }] };
  }
  const syntax = maskSqlQuotes(value);
  if (/\b(?:over|filter|within\s+group|order\s+by)\b/i.test(syntax)) {
    const { direct, controls } = projectionModifiers(value, dialect);
    if (direct !== value) {
      const base = readProjection(direct.trim(), index, dialect);
      return { name: cleanName(alias ?? value), identifier: alias, expression: value, inputs: base.inputs, aggregates: base.aggregates,
        controls: [...(base.controls ?? []), ...controls], issue: base.issue };
    }
  }
  const parts = tokens.map((token) => token[0]);
  const identifierPath = parts.length % 2 === 1 && parts.every((part, position) =>
    position % 2 === 0 ? isColumnIdentifier(part) : part === '.');
  const wildcard = /^\s*(?:[\w$~]+\s*\.\s*)*\*(?:\s+(?:exclude|except|replace|rename|ilike)\b|\s*$)/i.test(syntax);
  const identifier = alias ?? (identifierPath ? parts.at(-1) : undefined);
  const fallbackName = value.replace(/\s+/g, ' ').split('.').pop()?.replace(/["`]/g, '').trim();
  const name = wildcard ? '*' : cleanName(identifier ?? fallbackName ?? `column_${index + 1}`).replace(/\)$/, '');
  if (wildcard) {
    const modified = value.match(/^([\w$.]*?)\*\s+(?:except|exclude)\s*(?:\(([^()]*)\)|([\w$]+))$/i);
    const change = value.match(/^([\w$.]*?)\*\s+(replace|rename)\s*\(([\s\S]+)\)$/i);
    if (modified || change) {
      const wildcard = (modified ?? change)![1].split('.').filter(Boolean);
      const issue = 'Wildcard modifiers need an explicit column list or schema information.';
      if (modified) return { name, expression: value, inputs: [], wildcard, issue, exclude: splitSelectExpressions(modified[2] ?? modified[3]) };
      const entries = splitSelectExpressions(change![3]);
      if (change![2].toLowerCase() === 'replace') {
        return { name, expression: value, inputs: [], wildcard, issue, replacements: entries.map((item, i) => readProjection(item, i, dialect)) };
      }
      const renames = entries.map(entry => entry.split(/\s+as\s+/i));
      if (renames.every(pair => pair.length === 2)) return { name, expression: value, inputs: [], wildcard, issue, renames: renames as [string, string][] };
    }
    const plain = parts.at(-1) === '*' && parts.slice(0, -1).every((part, position) =>
      position % 2 === 0 ? isColumnIdentifier(part) : part === '.');
    return {
      name, expression: value, inputs: [],
      wildcard: plain ? parts.filter((_, position) => position % 2 === 0).slice(0, -1) : undefined,
      issue: plain ? 'Wildcard projections need an explicit column list or schema information.' : 'Wildcard modifiers need an explicit column list.',
    };
  }
  const dateParts = expressionSyntaxIndexes(parts, dialect);
  const unsupportedDate = parts.some((token, index) => /^(interval|extract)$/i.test(token) && !dateParts.has(index) && parts[index - 1] !== '.');
  if (unsupportedDate || /\b(?:select|over|within\s+group|collate|using|filter)\b/i.test(syntax)
    || /(?:\bas|::)\s*\w+\s*</i.test(syntax)
    || /[{}:@?$]/.test(syntax.replaceAll('::', '').replace(/[\w]+\$[\w$]*/g, ''))) {
    return { name, identifier, expression: value, inputs: [], issue: 'This SQL expression needs syntax beyond the column tracer.' };
  }

  const inputs: ColumnProjection['inputs'] = [];
  const aggregates = new Set<AggregateKind>();
  let issue: string | undefined;
  for (let cursor = 0; cursor < parts.length; cursor++) {
    const token = parts[cursor];
    const word = token.toLowerCase();
    if (parts[cursor + 1] === '(' && parts[cursor - 1] !== '.') {
      const argument = parts[cursor + 2]?.toLowerCase();
      if (word === 'sum') aggregates.add(argument === 'distinct' ? 'distinctSum' : 'sum');
      if (word === 'count') {
        if (argument === '*' && parts[cursor + 3] === ')') {
          aggregates.add('rows');
          cursor += 2;
          continue;
        }
        if (argument === 'distinct') aggregates.add('distinct');
        else if (argument && argument !== ')' && !(parts[cursor + 3] === '.' && parts[cursor + 4] === '*')) aggregates.add('nonNull');
      }
    }
    if (word === 'as' || token === '::') {
      // Consume a qualified type name, optional precision and common multiword types.
      if (isColumnIdentifier(parts[cursor + 1])) cursor++;
      while (parts[cursor + 1] === '.' && isColumnIdentifier(parts[cursor + 2])) cursor += 2;
      if (parts[cursor + 1] === '(' && /^\d/.test(parts[cursor + 2] ?? '')) {
        while (cursor + 1 < parts.length && parts[cursor + 1] !== ')') cursor++;
        if (parts[cursor + 1] === ')') cursor++;
      }
      const suffix = parts.slice(cursor + 1, cursor + 4).join(' ');
      if (/^(?:with|without) time zone$/i.test(suffix)) cursor += 3;
      else if (/^(?:varying|precision)$/i.test(parts[cursor + 1] ?? '')) cursor++;
      continue;
    }
    if (token === '*' && (parts[cursor - 1] === '(' || parts[cursor - 1] === '.')) {
      issue = 'This expression depends on rows without naming an input column.';
    }
    if (!isColumnIdentifier(token) || dateParts.has(cursor) || projectionKeywords.has(word)) continue;
    if (/^(?:date|time|timestamp|n|e|b|x)$/.test(word) && parts[cursor + 1]?.startsWith("'")) continue;

    const path = [token];
    while (parts[cursor + 1] === '.' && isColumnIdentifier(parts[cursor + 2])) {
      cursor += 2;
      path.push(parts[cursor]);
    }
    if (parts[cursor + 1] === '.' && parts[cursor + 2] === '*') continue;
    if (parts[cursor + 1] !== '(' && parts[cursor + 1] !== '=>') inputs.push({ parts: path });
  }
  return { name, identifier, expression: value, inputs, issue,
    ...(aggregates.size ? { aggregates: [...aggregates] } : {}) };
}

export function clauseInputs(text: string, role: string, dialect: SqlDialect): ControlInput[] {
  const value = /order$/i.test(role) || role === 'ORDER BY' ? stripSortDirection(text) : text;
  const expression = value.replace(/\bexists\s+(?=__subquery_)/gi, ' ');
  const projection = readProjection('(' + expression + ')', 0, dialect);
  return [...projection.inputs, ...(projection.controls ?? [])].map(input => ({ ...input, role }));
}

function windowInputs(text: string, dialect: SqlDialect) {
  if (!text.startsWith('(')) return [];
  const spec = text.slice(1, -1);
  const tokens = [...topLevelTokens(spec)];
  return tokens.flatMap((token, index) => {
    if (!/^(partition|order)$/i.test(token.text) || tokens[index + 1]?.text.toLowerCase() !== 'by') return [];
    const boundary = tokens.slice(index + 2).find(item => /^(rows|groups|range|order)$/i.test(item.text));
    return clauseInputs(spec.slice(tokens[index + 1].end, boundary?.start), 'Window ' + token.text.toLowerCase(), dialect);
  });
}

export function selectProjections(sql: string, dialect: SqlDialect, columnAliases: string[] = []) {
  const branches = splitSetQuery(sql).parts;
  const expressions = splitSelectExpressions(projectionList(branches[0]));
  const windows = /\bwindow\b/i.test(sql) ? namedWindows(selectClauses(sql)) : new Map<string, string>();
  const columns = expressions.map((expression, index) => {
    const column = readProjection(expression, index, dialect);
    for (const [key, definition] of windows) {
      const tokens = [...sqlTokens(column.expression)];
      if (tokens.some((token, i) => token.text.toLowerCase() === 'over' && tokens[i + 1] && normalizeSql(tokens[i + 1].text) === key)) {
        column.controls = [...(column.controls ?? []), ...windowInputs(definition.slice(definition.indexOf('(')), dialect)];
      }
    }
    return column;
  });
  const wildcardIndex = columns.findIndex((column) => column.name === '*');
  for (const [index, alias] of columnAliases.entries()) {
    if (wildcardIndex >= 0 && index >= wildcardIndex) break;
    if (columns[index]) columns[index] = { ...columns[index], name: cleanName(alias), identifier: alias };
  }
  const statement = stripSqlComments(sql);
  if (branches.length > 1 || /^\s*(?:\(\s*)?with\b/i.test(statement)
    || (statement.includes(';') && hasMultipleStatements(maskSqlQuotes(maskDbtTemplate(statement))))) {
    for (const column of columns) {
      column.issue ??= 'Set operations, nested WITH clauses, and multiple statements need additional scope analysis.';
      column.inputs = [];
      column.wildcard = undefined;
    }
  }
  return columns;
}
