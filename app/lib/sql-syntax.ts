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

export function selectFilters(sql: string) {
  const tokens = [...topLevelTokens(sql)];
  const filters: { clause: string; branch: number; sql: string }[] = [];
  let branch = 1;
  let pending: { clause: string; start: number; branch: number } | undefined;
  const saveFilter = (end: number) => {
    if (!pending) return;
    const { clause, start, branch } = pending;
    filters.push({ clause, branch, sql: sql.slice(start, end).trim() });
    pending = undefined;
  };

  tokens.forEach((token, index) => {
    if (token.kind !== 'code' || tokens[index - 1]?.text === '.') return;
    const word = token.text.toLowerCase();
    const next = tokens[index + 1]?.text.toLowerCase();
    if (word === 'except' && tokens[index - 1]?.text === '*') return;
    if (clauseBoundary(word, next)) saveFilter(token.start);
    if (/^(?:union|intersect|except)$/.test(word)) branch++;
    if (/^(?:where|having|qualify)$/.test(word)) pending = { clause: word.toUpperCase(), start: token.start, branch };
  });
  saveFilter(sql.length);
  return filters;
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
