function isWordAt(sql: string, index: number, word: string) {
  if (sql.slice(index, index + word.length).toLowerCase() !== word) return false;
  const before = sql[index - 1];
  const after = sql[index + word.length];
  return !/[\w$]/.test(before || '') && !/[\w$]/.test(after || '');
}

function splitProjectionExpressions(value: string) {
  const expressions: string[] = [];
  let depth = 0, quote = '', start = 0;
  for (let index = 0; index <= value.length; index++) {
    const char = value[index] || ',';
    const next = value[index + 1];
    if (quote) {
      if (char === quote && next === quote) { index += 1; continue; }
      if (char === quote && value[index - 1] !== '\\') quote = '';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') depth += 1;
    if (char === ')') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) { expressions.push(value.slice(start, index).trim()); start = index + 1; }
  }
  return expressions.filter(Boolean);
}

function isWildcardProjection(expression: string) {
  return /^(?:(?:distinct|all)\s+)?(?:(?:[\w$-]+|"[^"]+"|`[^`]+`)\.)?\*(?:\s+(?:except|exclude|replace|rename|ilike)\b[\s\S]*)?$/i.test(expression);
}

function projectionEnd(sql: string, start: number, initialDepth: number) {
  let depth = initialDepth;
  let quote = '', lineComment = false, blockComment = false;
  for (let index = start; index < sql.length; index++) {
    const char = sql[index], next = sql[index + 1];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index += 1; } continue; }
    if (quote) { if (char === quote && next === quote) { index += 1; continue; } if (char === quote && sql[index - 1] !== '\\') quote = ''; continue; }
    if (char === '-' && next === '-') { lineComment = true; index += 1; continue; }
    if (char === '/' && next === '*') { blockComment = true; index += 1; continue; }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') { depth += 1; continue; }
    if (char === ')') { depth -= 1; continue; }
    if (depth === initialDepth && isWordAt(sql, index, 'from')) return index;
  }
  return -1;
}

export function findSelectStarWarnings(sql: string) {
  const warnings: string[] = [];
  let depth = 0, quote = '', lineComment = false, blockComment = false;
  for (let index = 0; index < sql.length; index++) {
    const char = sql[index], next = sql[index + 1];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index += 1; } continue; }
    if (quote) { if (char === quote && next === quote) { index += 1; continue; } if (char === quote && sql[index - 1] !== '\\') quote = ''; continue; }
    if (char === '-' && next === '-') { lineComment = true; index += 1; continue; }
    if (char === '/' && next === '*') { blockComment = true; index += 1; continue; }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') { depth += 1; continue; }
    if (char === ')') { depth = Math.max(0, depth - 1); continue; }
    if (!isWordAt(sql, index, 'select')) continue;

    const end = projectionEnd(sql, index + 6, depth);
    if (end < 0) continue;
    const line = sql.slice(0, index).split('\n').length;
    splitProjectionExpressions(sql.slice(index + 6, end)).forEach((expression) => {
      if (!isWildcardProjection(expression)) return;
      warnings.push(`Line ${line}: SELECT ${expression} expands with schema changes. List the needed columns explicitly.`);
    });
  }
  return [...new Set(warnings)];
}
