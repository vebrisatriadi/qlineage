import { splitStatements, statementInfo, setColumns, topLevelTokens } from './query-scopes.ts';
import { namedWindows, normalizeSql, selectClauses } from './sql-syntax.ts';
import type { ColumnInfo, ColumnProjection, FlowEdge, FlowNode, JoinKind, NodeKind, ParseResult, ProjectionScope } from './lineage-types';
import { defaultSqlDialect } from './sql-dialect.ts';
import type { SqlDialect } from './sql-dialect.ts';
import { identifierParts, joinPredicate, qualifiedMatch, sameIdentifier, sqlTokens } from './sql-syntax.ts';

function cleanName(value: string) { return value.replace(/["'`]/g, '').trim(); }

function lineNumberAt(sql: string, index: number) { return sql.slice(0, index).split('\n').length; }

function isQuotedIdentifier(value: string) {
  return value.startsWith('"') || value.startsWith('`');
}

function maskSqlTokens(sql: string, kind: 'quoted' | 'comment', character: string, include?: (token: string) => boolean) {
  let output = '', cursor = 0;
  for (const token of sqlTokens(sql)) {
    if (token.kind !== kind || (include && !include(token.text))) continue;
    output += sql.slice(cursor, token.start) + token.text.replace(/[^\r\n]/g, character);
    cursor = token.end;
  }
  return output + sql.slice(cursor);
}

function maskSqlQuotes(sql: string) {
  return maskSqlTokens(sql, 'quoted', '~');
}

const joinKeyword = /\b(?:natural\s+)?(?:(?:(?:left|right|full|inner|cross)(?:\s+(?:outer|semi|anti))?|semi|anti)\s+)?join\b/gi;

function maskDbtTemplate(sql: string) {
  let output = '';
  let index = 0;
  while (index < sql.length) {
    const opener = sql.slice(index, index + 2);
    if (opener !== '{{' && opener !== '{%') {
      output += sql[index];
      index += 1;
      continue;
    }

    const closers = [opener === '{{' ? '}}' : '%}'];
    let cursor = index + 2;
    while (cursor < sql.length && closers.length) {
      const token = sql.slice(cursor, cursor + 2);
      if (token === '{{' || token === '{%') {
        closers.push(token === '{{' ? '}}' : '%}');
        cursor += 2;
      } else if (token === closers.at(-1)) {
        closers.pop();
        cursor += 2;
      } else {
        cursor += 1;
      }
    }
    const template = sql.slice(index, cursor);
    const mask = template.replace(/[^\r\n]/g, ' ');
    output += /^\{\{\s*(?:ref|source)\s*\(/i.test(template) ? 'x' + mask.slice(1) : mask;
    index = cursor;
  }
  return output;
}

const multipleStatementsError = 'Each script entry must contain one SQL statement that the parser supports.';

// The input has already had comments, literals and template blocks masked.
function hasMultipleStatements(syntax: string) {
  if (!syntax.includes(';')) return false;
  let depth = 0;
  let hasStatement = false;
  let pastSeparator = false;
  for (const char of syntax) {
    if (depth === 0 && char === ';') {
      pastSeparator = hasStatement;
      continue;
    }
    if (/\s/.test(char)) continue;
    if (pastSeparator) return true;
    hasStatement = true;
    if (char === '(' || char === '[') depth++;
    if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
  }
  return false;
}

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

function stripSqlComments(sql: string) {
  return maskSqlTokens(sql, 'comment', ' ');
}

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

function splitSetQuery(sql: string) {
  const parts: string[] = [];
  const operators: string[] = [];
  if (!/\b(?:union|intersect|except)\b/i.test(sql)) return { parts: [sql], operators };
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
  const last = statement.slice(start).trim();
  if (last) parts.push(last);
  return { parts: parts.length ? parts : [statement], operators };
}

// DISTINCT ON contains selection keys before the first projected value.
// Skip the entire key list, including nested functions and quoted commas.
function projectionList(sql: string) {
  const list = topLevelSelectList(sql);
  if (!/^\s*distinct\s+on\s*\(/i.test(list)) return list;
  const tokens = [...topLevelTokens(list)];
  return list.slice(tokens[3]?.end ?? list.length);
}

function splitSelectExpressions(selectList: string) {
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

type ControlInput = NonNullable<ColumnProjection['controls']>[number];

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

function stripSortDirection(text: string) {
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


function readProjection(expression: string, index: number, dialect: SqlDialect): ColumnProjection {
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

  const value = normalized.slice(0, expressionEnd).trim();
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
      return { name: cleanName(alias ?? value), identifier: alias, expression: value, inputs: base.inputs,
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
  let issue: string | undefined;
  for (let cursor = 0; cursor < parts.length; cursor++) {
    const token = parts[cursor];
    const word = token.toLowerCase();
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
  return { name, identifier, expression: value, inputs, issue };
}

function clauseInputs(text: string, role: string, dialect: SqlDialect): ControlInput[] {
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

function selectProjections(sql: string, dialect: SqlDialect, columnAliases: string[] = []) {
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

function extractCtes(sql: string) {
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

function maskSubqueries(sql: string, createId: () => string) {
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

function referencedColumns(ref: RelationReference, columns: ColumnProjection[], singleSource: boolean) {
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

function joinColumns(condition?: string) {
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

function joinFieldLabels(condition?: string, alias?: string) {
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

function references(sql: string, subqueries = new Map<string, { label: string; sql: string }>(), scope?: ProjectionScope) {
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
    const { parts, operators } = splitSetQuery(body);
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
      scope.set = { ids, operators };
      scope.columns = setColumns(ids.map(id => projections.get(id)!.columns), ids, operators, columnAliases);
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
    for (const definition of definitions) {
      const inner = projections.get(definition.id)!;
      for (const relation of scope.relations) {
        const correlated = inner.columns.some(column => [...column.inputs, ...(column.controls ?? [])].some(({ parts }) =>
          parts.length > 1 && relation.qualifiers.some(q => qualifiedMatch(q, parts.slice(0, -1)))
          && !inner.relations.some(local => local.qualifiers.some(q => qualifiedMatch(q, parts.slice(0, -1))))));
        if (correlated) {
          inner.relations.push({ ...relation, outer: true });
          rawEdges.push({ from: relation.nodeId, to: definition.id, kind: 'filter', condition: 'Correlated reference' });
        }
      }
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
