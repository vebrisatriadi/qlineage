type SqlToken = { text: string; start: number; end: number; kind: 'code' | 'quoted' | 'comment' };

export function* sqlTokens(sql: string, start = 0): Generator<SqlToken> {
  const pattern = /\s+|--[^\r\n]*|\/\*|(\$(?:[a-z_]\w*)?\$)|((?:e|n|b|r|br|rb)?'(?:''|\\[\s\S]|[^'\\])*'|"(?:""|\\[\s\S]|[^"\\])*"|`(?:``|\\[\s\S]|[^`\\])*`)|[a-z_$\u0080-\uffff][\w$\u0080-\uffff]*|(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?|<=>|<>|!=|<=|>=|::|->>|->|=>|\|\||&&|[^\s]/giy;
  pattern.lastIndex = start;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sql))) {
    const text = match[0];
    if (!text.trim()) continue;
    let end = pattern.lastIndex;
    let kind: SqlToken['kind'] = 'code';
    if (text === '/*') {
      let depth = 1;
      while (depth && end < sql.length) {
        const pair = sql.slice(end, end + 2);
        if (pair === '/*' || pair === '*/') {
          depth += pair === '/*' ? 1 : -1;
          end += 2;
        } else {
          end++;
        }
      }
      kind = 'comment';
    } else if (text.startsWith('--')) {
      kind = 'comment';
    } else if (match[1]) {
      const closing = sql.indexOf(text, end);
      if (closing >= 0) {
        end = closing + text.length;
        kind = 'quoted';
      }
    } else if (match[2]) {
      kind = 'quoted';
    }
    yield { text: sql.slice(match.index, end), start: match.index, end, kind };
    pattern.lastIndex = end;
  }
}

export function normalizeSql(sql = '') {
  const tokens = [...sqlTokens(sql)].flatMap(({ text, kind }) => {
    if (kind === 'comment') return [];
    if (kind === 'code') return [text.toLowerCase()];
    // Literal prefixes are case-insensitive. The quoted payload is significant.
    return [text.replace(/^[a-z]+(?=')/i, (prefix) => prefix.toLowerCase())];
  });
  while (tokens.at(-1) === ';') tokens.pop();
  return JSON.stringify(tokens);
}

export function identifierName(identifier: string) {
  return /^(?:"|`)/.test(identifier) ? identifier.slice(1, -1).replace(/(["`])\1/g, '$1') : identifier;
}

export function sameIdentifier(left: string, right: string) {
  const leftName = identifierName(left);
  const rightName = identifierName(right);
  return left === leftName && right === rightName
    ? leftName.toLowerCase() === rightName.toLowerCase()
    : leftName === rightName;
}

export function identifierParts(qualifier: string) {
  return qualifier.match(/"(?:[^"]|"")+"|`(?:[^`]|``)+`|[^.]+/g) ?? [];
}

export function qualifiedMatch(qualifier: string, requested: string[]) {
  const parts = identifierParts(qualifier);
  return parts.length === requested.length && parts.every((part, index) => sameIdentifier(part, requested[index]));
}

function* topLevelTokens(sql: string, start = 0): Generator<SqlToken> {
  let depth = 0;
  for (const token of sqlTokens(sql, start)) {
    if (token.kind === 'comment') continue;
    if (token.text === ')' || token.text === ']') {
      if (!depth) {
        yield token;
        return;
      }
      depth--;
      continue;
    }
    if (!depth) yield token;
    if (token.text === '(' || token.text === '[') depth++;
  }
}

function clauseBoundary(word: string, next: string) {
  return /^(?:where|having|qualify|window|limit|offset|fetch|union|intersect|except|;|\)|\])$/.test(word)
    || ((word === 'order' || word === 'group') && next === 'by');
}

export type SelectClause = {
  clause: 'WHERE' | 'HAVING' | 'QUALIFY' | 'GROUP BY' | 'ORDER BY' | 'LIMIT' | 'OFFSET' | 'FETCH'
    | 'DISTINCT' | 'SET' | 'WINDOW';
  branch: number;
  sql: string;
};

export function selectClauses(sql: string) {
  const tokens = [...topLevelTokens(sql)];
  const clauses: SelectClause[] = [];
  let branch = 1;
  let pending: { clause: SelectClause['clause']; start: number } | undefined;
  const save = (end: number) => {
    if (!pending) return;
    const { clause, start } = pending;
    clauses.push({ clause, branch, sql: sql.slice(start, end).trim() });
    pending = undefined;
  };

  tokens.forEach((token, index) => {
    if (token.kind !== 'code' || tokens[index - 1]?.text === '.') return;
    const word = token.text.toLowerCase();
    const next = tokens[index + 1]?.text.toLowerCase();
    if (word === 'except' && tokens[index - 1]?.text === '*') return;
    if (word === 'distinct' && tokens[index - 1]?.text.toLowerCase() === 'select') {
      // topLevelTokens yields the opening parenthesis and skips its contents.
      const end = next === 'on' && tokens[index + 2]?.text === '('
        ? tokens[index + 3]?.start ?? sql.length : token.end;
      clauses.push({ clause: 'DISTINCT', branch, sql: sql.slice(token.start, end).trim() });
    }
    if (!clauseBoundary(word, next)) return;
    save(token.start);
    if (/^(?:union|intersect|except)$/.test(word)) {
      const end = next === 'all' || next === 'distinct' ? tokens[index + 1].end : token.end;
      clauses.push({ clause: 'SET', branch, sql: sql.slice(token.start, end) });
      branch++;
    } else if (word === 'group' || word === 'order') {
      pending = { clause: word === 'group' ? 'GROUP BY' : 'ORDER BY', start: token.start };
    } else if (/^(?:where|having|qualify|limit|offset|fetch|window)$/.test(word)) {
      pending = { clause: word.toUpperCase() as SelectClause['clause'], start: token.start };
    }
  });
  save(sql.length);
  return clauses;
}

// Keep a named window attached only to projections that reference it.
export function namedWindows(clauses: SelectClause[]) {
  const definitions = new Map<string, string>();
  for (const { clause, sql, branch } of clauses) {
    if (clause !== 'WINDOW' || branch !== 1) continue;
    const tokens = [...topLevelTokens(sql)];
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i + 1]?.text.toLowerCase() !== 'as' || tokens[i + 2]?.text !== '(') continue;
      definitions.set(normalizeSql(tokens[i].text), sql.slice(tokens[i].start, tokens[i + 3]?.start).trim());
    }
  }
  return definitions;
}

export function windowExpression(expression: string, definitions: Map<string, string>) {
  if (!/\bover\b/i.test(expression)) return;
  const tokens = [...sqlTokens(expression)].filter(({ kind }) => kind !== 'comment');
  const windows: string[] = [];
  const referenced = new Set<string>();
  tokens.forEach((token, i) => {
    if (token.text.toLowerCase() !== 'over' || tokens[i - 1]?.text !== ')' || !tokens[i + 1]) return;
    const inline = tokens[i + 1].text === '(';
    const name = tokens[i + (inline ? 2 : 1)]?.text;
    const definition = name && definitions.get(normalizeSql(name));
    if (definition) referenced.add(definition);
    let end = i + 1;
    if (inline) {
      let depth = 1;
      while (depth && end + 1 < tokens.length) {
        const text = tokens[++end].text;
        if (text === '(') depth++;
        if (text === ')') depth--;
      }
    }
    windows.push(normalizeSql(expression.slice(token.start, tokens[end].end)));
  });
  if (!windows.length) return;
  const suffix = referenced.size ? '\nWINDOW ' + [...referenced].join(', ') : '';
  return { expression: expression + suffix, signature: JSON.stringify([...windows, normalizeSql(suffix)]) };
}

export function joinPredicate(sql: string, start: number) {
  let clause: 'ON' | 'USING' | undefined;
  let contentStart = start;
  let end = sql.length;
  let previous = '';
  for (const token of topLevelTokens(sql, start)) {
    const word = token.text.toLowerCase();
    const qualified = previous === '.';
    if (token.kind === 'code' && !qualified && clauseBoundary(word, '')) {
      end = token.start;
      break;
    }
    if ((word === 'join' || word === ',') && !qualified) {
      end = token.start;
      break;
    }
    if (token.kind === 'code' && !qualified) {
      // GROUP BY and JOIN modifiers can begin immediately after a predicate.
      const boundary = /^(?:(?:group|order)\s+by\b|(?:(?:natural|left|right|full|inner|cross|outer|semi|anti)\s+)+join\b)/i;
      if (boundary.test(sql.slice(token.start))) {
        end = token.start;
        break;
      }
      if (!clause && (word === 'on' || word === 'using')) {
        clause = word === 'on' ? 'ON' : 'USING';
        contentStart = token.end;
      }
    }
    previous = word;
  }
  const value = sql.slice(contentStart, end).trim();
  return clause && value ? { clause, value } : undefined;
}

export function cleanName(value: string) { return value.replace(/["'`]/g, '').trim(); }

export function isQuotedIdentifier(value: string) {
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

export function maskSqlQuotes(sql: string) {
  return maskSqlTokens(sql, 'quoted', '~');
}

export function maskDbtTemplate(sql: string) {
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

// The input has already had comments, literals and template blocks masked.
export function hasMultipleStatements(syntax: string) {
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

export function stripSqlComments(sql: string) {
  return maskSqlTokens(sql, 'comment', ' ');
}
