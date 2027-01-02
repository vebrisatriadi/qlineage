import { getImpactSourceColumns, resolutionSummary, traceColumnImpact } from './column-lineage.ts';
import { applyRelationSchema } from './relation-schema.ts';
import type { RelationSchema } from './relation-schema.ts';
import { effectiveSchema, schemaChanges } from './schema-catalog.ts';
import type { TableChange } from './schema-catalog.ts';
import { parseSql, validateSql } from './sql-parser.ts';
import { identifierName, sameIdentifier, sqlTokens } from './sql-syntax.ts';
import type { CatalogDraft } from './workspace-storage.ts';
import type { ParseResult } from './lineage-types.ts';

export type Rename = { table: string; from: string; to: string };
export type SqlRange = { from: number; to: number };
type Finding = { description: string; range?: SqlRange };
export type ImpactReport = {
  id: string;
  name: string;
  sql: string;
  status: 'Detected' | 'Potential' | 'Review required' | 'Local override' | 'No change detected';
  findings: Finding[];
  overrides: string[];
  warnings: string[];
  outputs: string[];
};

function outputNames(graph: ParseResult) {
  return graph.nodes.filter(n => n.kind === 'output').flatMap(n => n.fields.map(f => f.name));
}

// A set's public names may come from a different branch. Compare each
// participating branch in source order before flattening the output.
function positionalRisks(graph: ParseResult, before: ParseResult, after: ParseResult, sql: string, sourceId: string) {
  const downstream = new Set([sourceId]);
  const risks = new Set<string>();
  const queue = [sourceId];
  const edges = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = edges.get(edge.from) ?? [];
    list.push(edge.to);
    edges.set(edge.from, list);
  }
  for (const id of queue) {
    for (const next of edges.get(id) ?? []) {
      if (downstream.has(next)) continue;
      downstream.add(next);
      queue.push(next);
    }
  }
  const fields = (result: ParseResult, id: string) => result.projections.get(id)?.columns.map(c => c.name) ?? [];
  for (const node of graph.nodes) {
    if (!downstream.has(node.id)) continue;
    const statement = node.statementRange ? sql.slice(node.statementRange.start, node.statementRange.end) : sql;
    const set = graph.projections.get(node.id)?.set;
    if (set && set.operators.some(op => !/BY NAME|CORRESPONDING/i.test(op))) {
      for (const id of set.ids.filter(id => downstream.has(id))) {
        const oldOrder = fields(before, id);
        const newOrder = fields(after, id);
        if (JSON.stringify(oldOrder) === JSON.stringify(newOrder)) continue;
        risks.add('Positional set operation · [' + oldOrder.join(', ') + '] → [' + newOrder.join(', ') + ']');
      }
    }
    if (node.writeKind === 'TARGET TABLE' && /\binsert\s+(?:into|overwrite)\b/i.test(statement)) {
      risks.add('INSERT target mapping may shift column positions');
    }
  }
  return risks;
}

function analyzeDraft({ id, name, snapshot }: CatalogDraft, changes: TableChange[],
  before: RelationSchema, after: RelationSchema, renames: Rename[]): ImpactReport {
  const { sql, dialect, schema } = snapshot;
  const report: ImpactReport = { id, name, sql, findings: [], warnings: [], outputs: [], overrides: [], status: 'No change detected' };
  const errors = validateSql(sql);
  if (errors.length || !sql.trim()) return { ...report, status: 'Review required', warnings: errors.length ? errors : ['Empty draft'] };
  const parsed = parseSql(sql, dialect);
  const previous = applyRelationSchema(parsed, effectiveSchema(schema, before));
  const revised = applyRelationSchema(parsed, effectiveSchema(schema, after));
  const summaries = new Map<ParseResult, ReturnType<typeof resolutionSummary>>();
  function diagnostics(result: ParseResult) {
    if (!summaries.has(result)) summaries.set(result, resolutionSummary(result));
    return summaries.get(result)!;
  }
  const tokens = [...sqlTokens(sql)].filter(t => t.kind !== 'comment' && (t.kind === 'code' || /^["`]/.test(t.text)));
  // Token positions keep jumps out of comments and quoted string literals.
  const positions = new Map<string, number[]>();
  tokens.forEach((token, index) => {
    const key = identifierName(token.text).toLowerCase();
    const list = positions.get(key) ?? [];
    list.push(index);
    positions.set(key, list);
  });
  const known = new Set<string>();
  const outputs = new Set<string>();
  let definite = false;
  let relevant = false;
  const find = (description: string, index: number) => {
    if (known.has(description)) return;
    known.add(description);
    const token = tokens[index];
    report.findings.push({ description, range: token && { from: token.start, to: token.end } });
  };
  for (const change of changes) {
    const { table, added, removed, reordered } = change;
    const sources = parsed.nodes.filter(n => (n.kind === 'source' || n.kind === 'model') && n.label === table);
    if (!sources.length) {
      const leaf = table.split('.').at(-1)!;
      if (parsed.nodes.some(n => (n.kind === 'source' || n.kind === 'model') && n.label.split('.').at(-1)!.toLowerCase() === leaf.toLowerCase())) {
        report.warnings.push('Check the exact relation name for ' + table + '.');
      }
      continue;
    }
    if (Object.hasOwn(schema, table)) {
      report.overrides.push(table);
      continue;
    }
    relevant = true;
    const last = table.split('.').at(-1)!;
    const relationIndex = tokens.findIndex(t => sameIdentifier(t.text, last));
    if (change.dropped || change.created) {
      find(table + (change.dropped ? ' · table removed' : ' · source metadata added'), relationIndex);
      definite ||= change.dropped;
    }
    for (const source of sources) {
      const scopes = [...parsed.projections.values()].filter(s => s.relations.some(r => r.nodeId === source.id));
      const qualifiers = scopes.flatMap(s => s.relations.filter(r => r.nodeId === source.id).flatMap(r => r.qualifiers));
      const wildcard = scopes.some(s => s.columns.some(c => c.wildcard &&
        (!c.wildcard.length || qualifiers.some(q => sameIdentifier(q, c.wildcard!.join('.'))))));
      const exactStar = tokens.findIndex((t, i) => t.text === '*' && tokens[i - 1]?.text === '.' &&
        qualifiers.some(q => sameIdentifier(q, tokens[i - 2]?.text ?? '')));
      const star = exactStar >= 0 ? exactStar : tokens.findIndex((t, i) => t.text === '*'
        && /^(select|distinct|all|,)$/i.test(tokens[i - 1]?.text ?? ''));
      function reference(field: string) {
        const indexes = (positions.get(field.toLowerCase()) ?? []).filter(i => sameIdentifier(tokens[i].text, field));
        const exact = indexes.find(i => tokens[i - 1]?.text === '.' && qualifiers.some(q => sameIdentifier(q, tokens[i - 2]?.text ?? '')));
        const plain = indexes.find(i => tokens[i - 1]?.text !== '.' && tokens[i - 1]?.text.toLowerCase() !== 'as' && tokens[i + 1]?.text !== '.');
        return exact ?? plain ?? (wildcard ? star : relationIndex);
      }
      const inspect = (graph: ParseResult, fields: string[], deleting: boolean) => {
        if (!fields.length) return;
        const columns = new Map(getImpactSourceColumns(graph, source.id).map(c => [c.name, c.key]));
        for (const field of fields) {
          const key = columns.get(field);
          const impact = key === undefined ? null : traceColumnImpact(graph, source.id, key);
          const rename = renames.find(r => r.table === table && (deleting ? r.from : r.to) === field);
          const reason = rename ? 'rename ' + rename.from + ' → ' + rename.to : deleting ? 'removed' : 'added';
          const index = reference(field);
          if (impact?.affected.length) {
            definite = true;
            const steps = new Set<string>();
            for (const item of impact.affected) {
              if (item.isOutput) outputs.add(item.column);
              steps.add(item.relation + '.' + item.column + (item.role ? ' (' + item.role + ')' : ''));
            }
            find(table + '.' + field + ' · ' + reason + ' → ' + [...steps].join(' → '), index);
          } else if (index >= 0 && sameIdentifier(tokens[index].text, field)) {
            find(table + '.' + field + ' · check reference (' + reason + ')', index);
          }
          if (!deleting && scopes.some(s => s.relations.length > 1 && s.columns.some(c =>
            [...c.inputs, ...(c.controls ?? [])].some(input => input.parts.length === 1 && sameIdentifier(input.parts[0], field))))) {
            const summary = diagnostics(revised);
            if (summary.details.some(d => /more than one|ambiguous/i.test(d.reason))) {
              find(table + '.' + field + ' · possible ambiguous reference', index);
            }
          }
        }
      };
      inspect(previous, removed, true);
      inspect(revised, added, false);
      if (wildcard && (reordered || added.length || removed.length)) {
        // Isolate this table when multiple relations in a SELECT * change at once.
        const single = effectiveSchema(schema, before);
        if (change.dropped) delete single[table];
        else single[table] = after[table];
        const isolated = changes.length === 1 ? revised : applyRelationSchema(parsed, single);
        const oldOrder = outputNames(previous);
        const newOrder = outputNames(isolated);
        if (JSON.stringify(oldOrder) !== JSON.stringify(newOrder)) {
          definite = true;
          find(table + ' · wildcard output [' + oldOrder.join(', ') + '] → [' + newOrder.join(', ') + ']', star);
          newOrder.forEach((field, index) => { if (oldOrder[index] !== field) outputs.add(field); });
        }
        for (const risk of positionalRisks(parsed, previous, isolated, sql, source.id)) {
          find(table + ' · ' + risk, star);
        }
      }
    }
  }
  if (relevant || parsed.relationIssues.length) {
    for (const [label, result] of [['Before', previous], ['After', revised]] as const) {
      const summary = diagnostics(result);
      for (const issue of summary.details) report.warnings.push(label + ' · ' + issue.column + ' · ' + issue.reason);
      for (const issue of result.relationIssues) report.warnings.push(label + ' · ' + issue.reason);
    }
  }
  if (!parsed.projections.size) report.warnings.push('No projection could be analyzed.');
  report.outputs = [...outputs];
  report.warnings = [...new Set(report.warnings)];
  if (report.findings.length) report.status = definite ? 'Detected' : 'Potential';
  else if (report.warnings.length) report.status = 'Review required';
  else if (!relevant && report.overrides.length) report.status = 'Local override';
  return report;
}

export function prepareImpact(before: RelationSchema, after: RelationSchema, renames: Rename[] = []) {
  const changes = schemaChanges(before, after);
  const valid = renames.every((r, index) => changes.some(c => c.table === r.table && c.removed.includes(r.from) && c.added.includes(r.to))
    && !renames.slice(0, index).some(prior => prior.table === r.table && (prior.from === r.from || prior.to === r.to)));
  if (!valid) throw new Error('Confirm each rename with one removed column and one unique new name.');
  return (draft: CatalogDraft) => {
    try {
      return analyzeDraft(draft, changes, before, after, renames);
    } catch {
      return { id: draft.id, name: draft.name, sql: draft.snapshot.sql, status: 'Review required' as const,
        findings: [], overrides: [], outputs: [], warnings: ['Unable to resolve this SQL. Check the dialect and source names.'] };
    }
  };
}

export function analyzeCatalog(drafts: CatalogDraft[], before: RelationSchema, after: RelationSchema, renames: Rename[] = []) {
  return drafts.map(prepareImpact(before, after, renames));
}
