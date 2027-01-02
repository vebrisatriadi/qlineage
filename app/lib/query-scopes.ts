import { identifierName, sameIdentifier, sqlTokens } from './sql-syntax.ts';
import type { ColumnProjection } from './lineage-types';

export function splitStatements(sql: string) {
  const statements: string[] = [];
  let start = 0;
  let depth = 0;
  for (const token of sqlTokens(sql)) {
    if (token.text === '(' || token.text === '[') depth++;
    if (token.text === ')' || token.text === ']') depth--;
    if (!depth && token.text === ';') {
      const body = sql.slice(start, token.start).trim();
      if (body) statements.push(body);
      start = token.end;
    }
  }
  const last = sql.slice(start).trim();
  if (last) statements.push(last);
  return statements;
}

const tableName = /^(?:create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:table|view)\s+(?:if\s+not\s+exists\s+)?|insert\s+(?:into|overwrite)\s+(?:table\s+)?|merge\s+into\s+|update\s+|delete\s+from\s+)((?:[\w$-]+|"[^"]+"|`[^`]+`)(?:\.(?:[\w$-]+|"[^"]+"|`[^`]+`))*)(?:\s*\(([^()]*)\))?\s*/i;

function splitList(sql: string) {
  const fields: string[] = [];
  let start = 0;
  for (const token of topLevelTokens(sql)) {
    if (token.text !== ',') continue;
    fields.push(sql.slice(start, token.start).trim());
    start = token.end;
  }
  fields.push(sql.slice(start).trim());
  return fields;
}

export function statementInfo(sql: string) {
  const match = tableName.exec(sql);
  if (!match) return { body: sql };
  const rest = sql.slice(match[0].length).trim();
  const target = match[1].replace(/["`]/g, '');
  const aliases = match[2]?.split(',').map((name) => name.trim());
  const temporary = /\btemp(?:orary)?\b/i.test(match[0]);
  const view = /\bview\b/i.test(match[0]);
  const kind = (temporary ? 'TEMP ' : 'TARGET ') + (view ? 'VIEW' : 'TABLE');
  const body = rest.replace(/^as\s+/i, '');
  if (/^(?:select|with)\b/i.test(body)) return { body, target, aliases, kind };
  const write = /^(merge|update|delete)\b/i.exec(sql)?.[1].toUpperCase();
  if (!write) return { body: sql, target, issue: 'Expected AS SELECT or a SELECT input.' };
  const source = write === 'UPDATE' ? 'from' : 'using';
  const tokens = [...topLevelTokens(rest)];
  const keyword = (word: string, offset = 0) => tokens.find(token =>
    token.start >= offset && token.text.toLowerCase() === word);
  const sourceStart = keyword(source);
  const sourceEnd = tokens.find(token => sourceStart && token.start > sourceStart.end && /^(on|when|where|returning)$/i.test(token.text));
  const relation = sourceStart && rest.slice(sourceStart.end, sourceEnd?.start).trim();
  const alias = rest.match(/^(?:as\s+)?(?!set\b|from\b|using\b|where\b)([\w$]+)\b/i)?.[1];
  const assignments = new Map<string, Set<string>>();
  function assign(name: string, value: string) {
    if (!name || !value) return;
    if (!assignments.has(name)) assignments.set(name, new Set());
    assignments.get(name)!.add(value);
  }
  const set = keyword('set');
  if (set && write !== 'DELETE') {
    let start = set.end;
    for (const token of tokens) {
      if (token.start < start || !/^(,|from|when|where|returning)$/i.test(token.text)) continue;
      const pair = rest.slice(start, token.start).trim().match(/^(?:\w+\.)?(\w+)\s*=\s*([\s\S]+)$/);
      if (pair) assign(pair[1], pair[2]);
      if (token.text !== ',') { start = rest.length; break; }
      start = token.end;
    }
    const pair = rest.slice(start).trim().match(/^(?:\w+\.)?(\w+)\s*=\s*([\s\S]+)$/);
    if (pair) assign(pair[1], pair[2]);
  }
  const insert = keyword('insert');
  const values = keyword('values');
  if (insert && values) {
    const names = rest.slice(insert.end, values.start).trim().slice(1, -1);
    const items = rest.slice(values.end).trim().slice(1, -1);
    const columns = splitList(names);
    splitList(items).forEach((item, index) => assign(columns[index], item));
  }
  const expressions = [...assignments].map(([name, values]) => {
    const fields = [...values];
    return (fields.length > 1 ? 'COALESCE(' + fields.join(', ') + ')' : fields[0]) + ' AS ' + name;
  });
  const predicate = keyword(write === 'MERGE' ? 'on' : 'where');
  const boundary = predicate && tokens.find(token => token.start > predicate.end && /^(when|returning)$/i.test(token.text));
  const filter = predicate && rest.slice(predicate.end, boundary?.start).trim();
  const input = target + (alias ? ' AS ' + alias : '');
  const fallback = (alias || target) + '.*';
  return {
    body: 'SELECT ' + (expressions.join(', ') || fallback) + ' FROM ' + input + (relation ? ', ' + relation : '') + (filter ? ' WHERE ' + filter : ''),
    target, kind, issue: write + ' combines simple write branches for lineage. Verify conditional assignments and affected rows manually.',
  };
}

export function* topLevelTokens(sql: string) {
  let depth = 0;
  for (const token of sqlTokens(sql)) {
    if (token.kind === 'comment') continue;
    if (token.text === ')' || token.text === ']') depth--;
    if (!depth) yield token;
    if (token.text === '(' || token.text === '[') depth++;
  }
}

export function setColumns(scopes: ColumnProjection[][], ids: string[], operators: string[], aliases?: string[], orderKeys: string[] = []) {
  const first = scopes[0];
  // A branch may be much wider than the result. Index names once per scope.
  const indexes = scopes.map(fields => {
    const byIdentifier = new Map<string, number[]>();
    fields.forEach((field, index) => {
      if (!field.identifier) return;
      const key = identifierName(field.identifier).toLowerCase();
      if (!byIdentifier.has(key)) byIdentifier.set(key, []);
      byIdentifier.get(key)!.push(index);
    });
    return { byIdentifier, wildcard: fields.some(field => field.name === '*') };
  });
  const outputs = first.map((column, index) => {
    const identifier = aliases?.[index] ?? column.identifier;
    const result: ColumnProjection = {
      name: identifier ? identifierName(identifier) : column.name, identifier,
      expression: column.expression, inputs: [],
    };
    // In a chain, the right-hand inputs of EXCEPT and INTERSECT affect membership.
    scopes.forEach((fields, branch) => {
      const operation = operators[branch - 1] ?? '';
      const byName = /by\s+name/i.test(operation);
      const lookup = indexes[branch];
      const name = column.identifier;
      const positions = byName && name ? lookup.byIdentifier.get(identifierName(name).toLowerCase()) ?? [] : [];
      const matches = byName ? positions.filter(i => name && sameIdentifier(fields[i].identifier!, name)) : [index];
      if (fields.length !== first.length || matches.length !== 1 || lookup.wildcard) {
        result.issue = 'Set operation branches need matching, explicit output columns.';
        return;
      }
      const input = { parts: [fields[matches[0]].name], location: { nodeId: ids[branch], index: matches[0] } };
      if (/^(except|intersect)/i.test(operation)) (result.controls ??= []).push({ ...input, role: 'Set membership' });
      else result.inputs.push(input);
    });
    return result;
  });
  const controls = orderKeys.map(key => {
    const positions = outputs.flatMap((column, i) =>
      column.identifier && sameIdentifier(column.identifier, key) ? [i + 1] : []);
    const ordinal = /^[1-9]\d*$/.test(key) ? Number(key) : positions.length === 1 ? positions[0] : 0;
    return { role: 'ORDER BY', parts: [key], ordinal };
  });
  if (controls.length) {
    for (const output of outputs) output.controls = [...(output.controls ?? []), ...controls];
  }
  return outputs;
}
