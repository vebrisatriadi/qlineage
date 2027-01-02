import { diffArrays } from 'diff';

type Line = { text: string; number: number };
type Row = { before?: Line; after?: Line; changed: boolean };

export function sqlDiff(before: string, after: string, ignoreWhitespace = false) {
  const lines = (sql: string) => sql ? sql.replace(/\r\n/g, '\n').split('\n') : [];
  const left = lines(before);
  const right = lines(after);
  const normalize = (line: string) => line.trim().replace(/\s+/g, ' ');
  const chunks = diffArrays(left, right, {
    comparator: (a, b) => ignoreWhitespace ? normalize(a) === normalize(b) : a === b,
    maxEditLength: 1500, timeout: 250,
  });
  const rows: Row[] = [];
  let a = 0;
  let b = 0;
  let added = 0;
  let removed = 0;
  function block(oldCount: number, newCount: number, changed: boolean) {
    for (let i = 0; i < Math.max(oldCount, newCount); i++) {
      rows.push({
        before: i < oldCount ? { text: left[a], number: ++a } : undefined,
        after: i < newCount ? { text: right[b], number: ++b } : undefined,
        changed,
      });
    }
    if (changed) {
      added += newCount;
      removed += oldCount;
    }
  }
  if (!chunks) block(left.length, right.length, true);
  else for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk.removed && chunks[i + 1]?.added) block(chunk.count, chunks[++i].count, true);
    else block(chunk.added ? 0 : chunk.count, chunk.removed ? 0 : chunk.count, !!(chunk.added || chunk.removed));
  }
  return { rows, added, removed, limited: !chunks };
}
