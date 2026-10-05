type Token = {
  value: string;
  normalized: string;
  line: number;
};

const clauseKeywords = new Set(['from', 'where', 'group', 'order', 'having', 'qualify', 'window', 'limit', 'offset', 'fetch', 'union', 'intersect', 'except']);
const relationBoundaries = new Set([...clauseKeywords, 'join', 'on', 'using', ';']);

function tokenize(sql: string) {
  const tokens: Token[] = [];
  const errors: string[] = [];
  let index = 0, line = 1;
  const push = (value: string, tokenLine = line) => tokens.push({ value, normalized: value.toLowerCase(), line: tokenLine });

  while (index < sql.length) {
    const char = sql[index], next = sql[index + 1];
    if (/\s/.test(char)) { if (char === '\n') line += 1; index += 1; continue; }
    if (char === '-' && next === '-') { while (index < sql.length && sql[index] !== '\n') index += 1; continue; }
    if (char === '/' && next === '*') {
      const startLine = line;
      index += 2;
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) { if (sql[index] === '\n') line += 1; index += 1; }
      if (index >= sql.length) { errors.push(`Line ${startLine}: unterminated block comment.`); break; }
      index += 2;
      continue;
    }
    if (char === '{' && (next === '{' || next === '%')) {
      const closing = next === '{' ? '}}' : '%}';
      const startLine = line;
      index += 2;
      while (index < sql.length && sql.slice(index, index + 2) !== closing) { if (sql[index] === '\n') line += 1; index += 1; }
      if (index >= sql.length) { errors.push(`Line ${startLine}: unterminated dbt template.`); break; }
      index += 2;
      push('__template__', startLine);
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      const quote = char, start = index, startLine = line;
      index += 1;
      while (index < sql.length) {
        if (sql[index] === '\n') line += 1;
        if (sql[index] === quote && sql[index + 1] === quote) { index += 2; continue; }
        if (sql[index] === quote && sql[index - 1] !== '\\') break;
        index += 1;
      }
      if (index >= sql.length) { errors.push(`Line ${startLine}: unterminated ${quote === "'" ? 'string literal' : 'quoted identifier'}.`); break; }
      index += 1;
      push(sql.slice(start, index), startLine);
      continue;
    }
    if (char === '[') {
      const start = index, startLine = line;
      while (index < sql.length && sql[index] !== ']') { if (sql[index] === '\n') line += 1; index += 1; }
      if (index >= sql.length) { errors.push(`Line ${startLine}: unterminated quoted identifier.`); break; }
      index += 1;
      push(sql.slice(start, index), startLine);
      continue;
    }
    if ('(),;*=<>+-/'.includes(char)) { push(char); index += 1; continue; }
    const start = index;
    while (index < sql.length && /[\w$.:@-]/.test(sql[index])) index += 1;
    if (index > start) { push(sql.slice(start, index)); continue; }
    index += 1;
  }
  return { tokens, errors };
}

function depthsFor(tokens: Token[]) {
  let depth = 0;
  const depths: number[] = [];
  tokens.forEach((token) => {
    if (token.value === ')') depth -= 1;
    depths.push(depth);
    if (token.value === '(') depth += 1;
  });
  return depths;
}

function isBoundary(token?: Token) {
  return !token || relationBoundaries.has(token.normalized) || token.value === ')';
}

function matchingClose(tokens: Token[], start: number) {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    if (tokens[index].value === '(') depth += 1;
    if (tokens[index].value === ')' && --depth === 0) return index;
  }
  return -1;
}

function addError(errors: string[], line: number, message: string) {
  errors.push(`Line ${line}: ${message}`);
}

function validateCtes(tokens: Token[], depths: number[], errors: string[]) {
  if (tokens[0]?.normalized !== 'with') return;
  const rootDepth = depths[0];
  let cursor = tokens[1]?.normalized === 'recursive' ? 2 : 1;
  const names = new Set<string>();

  while (cursor < tokens.length && depths[cursor] === rootDepth) {
    const name = tokens[cursor];
    if (!name || isBoundary(name) || name.value === '(') { addError(errors, tokens[cursor - 1]?.line || 1, 'a CTE after WITH needs a name.'); return; }
    if (names.has(name.normalized)) addError(errors, name.line, `CTE \`${name.value}\` is declared more than once.`);
    names.add(name.normalized);
    cursor += 1;

    if (tokens[cursor]?.value === '(') {
      const close = matchingClose(tokens, cursor);
      if (close < 0) return;
      cursor = close + 1;
    }
    if (tokens[cursor]?.normalized !== 'as') { addError(errors, name.line, `CTE \`${name.value}\` must use AS (...).`); return; }
    cursor += 1;
    if (tokens[cursor]?.normalized === 'not') cursor += tokens[cursor + 1]?.normalized === 'materialized' ? 2 : 1;
    else if (tokens[cursor]?.normalized === 'materialized') cursor += 1;
    if (tokens[cursor]?.value !== '(') { addError(errors, tokens[cursor]?.line || name.line, `CTE \`${name.value}\` needs a query in parentheses.`); return; }
    const close = matchingClose(tokens, cursor);
    if (close < 0) return;
    cursor = close + 1;
    if (tokens[cursor]?.value !== ',' || depths[cursor] !== rootDepth) break;
    cursor += 1;
  }
  if (tokens[cursor] && tokens[cursor].normalized !== 'select') addError(errors, tokens[cursor].line, 'WITH must be followed by a SELECT query.');
}

function validateSelectLists(tokens: Token[], depths: number[], errors: string[]) {
  tokens.forEach((token, index) => {
    if (token.normalized !== 'select') return;
    const depth = depths[index];
    let cursor = index + 1;
    while (cursor < tokens.length && depths[cursor] === depth && !clauseKeywords.has(tokens[cursor].normalized) && tokens[cursor].value !== ';' && tokens[cursor].value !== ')') cursor += 1;
    const projection = tokens.slice(index + 1, cursor).filter((candidate, candidateIndex) => depths[index + 1 + candidateIndex] === depth && !['distinct', 'all'].includes(candidate.normalized));
    if (!projection.length) addError(errors, token.line, 'SELECT needs at least one expression.');
    for (let position = index + 1; position < cursor; position++) {
      if (depths[position] !== depth || tokens[position].value !== ',') continue;
      const previous = tokens[position - 1], next = tokens[position + 1];
      if (!previous || previous.normalized === 'select' || previous.value === ',' || !next || next.normalized === 'from' || next.value === ',' || next.value === ';') addError(errors, tokens[position].line, 'dangling comma in the SELECT list.');
    }
  });
}

function validateClauses(tokens: Token[], depths: number[], errors: string[]) {
  const requiresExpression = new Set(['where', 'having', 'qualify', 'limit', 'offset', 'fetch']);
  tokens.forEach((token, index) => {
    const depth = depths[index], next = tokens[index + 1];
    if (token.normalized === 'from' && (isBoundary(next) || next?.value === ',')) addError(errors, token.line, 'FROM needs a relation or subquery.');
    if (token.normalized === 'join') {
      if (isBoundary(next) || next?.value === ',') { addError(errors, token.line, 'JOIN needs a relation or subquery.'); return; }
      const modifiers = tokens.slice(Math.max(0, index - 3), index).filter((candidate, candidateIndex) => depths[Math.max(0, index - 3) + candidateIndex] === depth).map((candidate) => candidate.normalized);
      if (modifiers.includes('cross') || modifiers.includes('natural')) return;
      let cursor = index + 2;
      let condition = -1;
      while (cursor < tokens.length && depths[cursor] === depth) {
        if (tokens[cursor].normalized === 'on' || tokens[cursor].normalized === 'using') { condition = cursor; break; }
        if (relationBoundaries.has(tokens[cursor].normalized)) break;
        cursor += 1;
      }
      if (condition < 0) { addError(errors, token.line, 'JOIN requires an ON or USING clause.'); return; }
      const conditionToken = tokens[condition];
      if (conditionToken.normalized === 'on' && isBoundary(tokens[condition + 1])) addError(errors, conditionToken.line, 'ON needs a join condition.');
      if (conditionToken.normalized === 'using') {
        const opening = tokens[condition + 1];
        const closing = opening?.value === '(' ? matchingClose(tokens, condition + 1) : -1;
        if (closing <= condition + 2) addError(errors, conditionToken.line, 'USING needs one or more column names in parentheses.');
      }
    }
    if (token.normalized === 'group' || token.normalized === 'order') {
      if (next?.normalized !== 'by') { addError(errors, token.line, `${token.normalized.toUpperCase()} must be followed by BY.`); return; }
      if (isBoundary(tokens[index + 2]) || tokens[index + 2]?.value === ',') addError(errors, next.line, `${token.normalized.toUpperCase()} BY needs an expression.`);
    }
    if (requiresExpression.has(token.normalized) && (isBoundary(next) || next?.value === ',')) addError(errors, token.line, `${token.normalized.toUpperCase()} needs an expression.`);
    if (['union', 'intersect', 'except'].includes(token.normalized)) {
      const nextQuery = tokens[index + 1]?.normalized === 'all' || tokens[index + 1]?.normalized === 'distinct' ? tokens[index + 2] : tokens[index + 1];
      if (!nextQuery || (nextQuery.normalized !== 'select' && nextQuery.value !== '(')) addError(errors, token.line, `${token.normalized.toUpperCase()} must be followed by SELECT.`);
    }
  });
}

export function validateSql(sql: string) {
  if (!sql.trim()) return ['SQL cannot be empty.'];
  const { tokens, errors } = tokenize(sql);
  if (!tokens.length) return [...errors, 'SQL cannot be empty.'];
  const depths = depthsFor(tokens);
  const openings: Token[] = [];
  tokens.forEach((token) => {
    if (token.value === '(') openings.push(token);
    if (token.value === ')') {
      if (!openings.length) addError(errors, token.line, "unmatched ')' character.");
      else openings.pop();
    }
  });
  openings.forEach((token) => addError(errors, token.line, "opening '(' character is not closed."));

  const first = tokens[0];
  if (!['select', 'with'].includes(first.normalized)) addError(errors, first.line, 'only SELECT queries and WITH queries can be visualized.');
  if (!tokens.some((token) => token.normalized === 'select')) errors.push('No SELECT statement was found.');
  const terminator = tokens.findIndex((token) => token.value === ';');
  if (terminator >= 0 && tokens.slice(terminator + 1).length) addError(errors, tokens[terminator + 1].line, 'multiple SQL statements are not supported.');

  validateCtes(tokens, depths, errors);
  validateSelectLists(tokens, depths, errors);
  validateClauses(tokens, depths, errors);
  return [...new Set(errors)].slice(0, 8);
}
