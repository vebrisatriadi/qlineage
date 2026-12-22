'use client';

import { useEffect, useMemo, useRef } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { PostgreSQL, SQLDialect, StandardSQL, sql as sqlLanguage } from '@codemirror/lang-sql';
import { foldService, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { EditorView } from '@codemirror/view';
import type { FlowNode } from '../lib/lineage-types';
import { isSqlDialect, sqlDialectLabels } from '../lib/sql-dialect';
import type { SqlDialect } from '../lib/sql-dialect';
import { findSqlRelationRange } from '../lib/sql-parser';

type SqlNode = Pick<FlowNode, 'kind' | 'label' | 'sql' | 'sqlIdentifier'>;
export type SqlJumpRequest = {
  node: SqlNode;
  focusEditor: boolean;
};

type SqlEditorProps = {
  value: string;
  darkMode: boolean;
  ready: boolean;
  dialect: SqlDialect;
  workspaceTools: ReactNode;
  validationErrors: string[];
  sqlWarnings: string[];
  onChange: (value: string) => void;
  onDialectChange: (dialect: SqlDialect) => void;
  onUpload: (event: ChangeEvent<HTMLInputElement>) => void;
  onVisualize: () => void;
  onCompare: () => void;
  onHide: () => void;
  jumpTo: SqlJumpRequest | null;
};

const lightTheme = EditorView.theme({
  '&': { height: '100%', backgroundColor: '#fbfcfa', color: '#35423a' },
  '.cm-content': { padding: '13px 12px 80px 18px', caretColor: '#244c38', fontFamily: 'var(--font-geist-mono), SFMono-Regular, Consolas, monospace', fontSize: '12px', lineHeight: '21px' },
  '.cm-gutters': { backgroundColor: '#f5f7f4', color: '#9aa39d', borderRight: '1px solid #ebeeeb', paddingTop: '0', fontFamily: 'var(--font-geist-mono), SFMono-Regular, Consolas, monospace', fontSize: '12px', lineHeight: '21px' },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '34px', padding: '0 8px 0 6px', lineHeight: '21px', textAlign: 'right' },
  '.cm-line': { lineHeight: '21px' },
  '.cm-activeLine': { backgroundColor: 'rgba(165, 192, 173, .14)' },
  '.cm-activeLineGutter': { backgroundColor: '#eff5f0' },
  '.cm-selectionBackground': { backgroundColor: '#cde2d4 !important' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { backgroundColor: '#cde2d4 !important' },
  '.cm-content ::selection': { backgroundColor: '#cde2d4 !important' },
  '.cm-matchingBracket': { backgroundColor: '#dfeee4', outline: '1px solid #9ab8a3' },
  '.cm-tooltip': { border: '1px solid #d9e1dc', borderRadius: '6px', boxShadow: '0 8px 20px rgba(31, 48, 38, .12)' },
});

const darkTheme = EditorView.theme({
  '&': { backgroundColor: '#111813', color: '#d7e4da' },
  '.cm-content': { caretColor: '#d7f1df' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#d7f1df' },
  '.cm-gutters': { backgroundColor: '#151e18', color: '#829087', borderRightColor: '#29362e' },
  '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { backgroundColor: '#42664f !important' },
  '.cm-matchingBracket': { backgroundColor: '#31543e', outlineColor: '#71a283' },
}, { dark: true });

const darkHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#d7a8ef' },
  { tag: [tags.name, tags.propertyName], color: '#f29b9c' },
  { tag: [tags.function(tags.variableName), tags.labelName], color: '#8ac8f1' },
  { tag: [tags.typeName, tags.number, tags.className, tags.namespace], color: '#e4c77c' },
  { tag: [tags.operator, tags.operatorKeyword], color: '#9ed2c0' },
  { tag: [tags.string, tags.special(tags.string)], color: '#a9ce84' },
  { tag: [tags.comment, tags.meta], color: '#809087' },
  { tag: tags.invalid, color: '#f6c7c2' },
]);

function matchingParen(sql: string, open: number) {
  let depth = 1, quote = '', lineComment = false, blockComment = false;
  for (let index = open + 1; index < sql.length; index++) {
    const char = sql[index], next = sql[index + 1];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index++; } continue; }
    if (quote) { if (char === quote && next === quote) { index++; continue; } if (char === quote && sql[index - 1] !== '\\') quote = ''; continue; }
    if (char === '-' && next === '-') { lineComment = true; index++; continue; }
    if (char === '/' && next === '*') { blockComment = true; index++; continue; }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') depth++;
    if (char === ')' && --depth === 0) return index;
  }
  return -1;
}

function selectEnd(sql: string, start: number) {
  let depth = 0, quote = '', lineComment = false, blockComment = false;
  for (let index = start; index < sql.length; index++) {
    const char = sql[index], next = sql[index + 1];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index++; } continue; }
    if (quote) { if (char === quote && next === quote) { index++; continue; } if (char === quote && sql[index - 1] !== '\\') quote = ''; continue; }
    if (char === '-' && next === '-') { lineComment = true; index++; continue; }
    if (char === '/' && next === '*') { blockComment = true; index++; continue; }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') depth++;
    if (char === ')') { if (depth === 0) return index; depth--; }
    if (char === ';' && depth === 0) return index;
  }
  return sql.length;
}

const foldCache = new WeakMap<object, Map<number, { from: number; to: number }>>();
const sqlFoldExtension = foldService.of((state, lineStart, lineEnd) => {
  let ranges = foldCache.get(state.doc);
  if (!ranges) {
    ranges = new Map();
    const sql = state.doc.toString();
    for (let lineNumber = 1; lineNumber <= state.doc.lines; lineNumber++) {
      const line = state.doc.line(lineNumber);
      const code = line.text.replace(/--.*$/, '');
      const cte = /\b[\w"`-]+\s+as\s*\(/i.exec(code);
      if (cte) {
        const relativeOpen = cte.index + cte[0].lastIndexOf('(');
        const close = matchingParen(sql, line.from + relativeOpen);
        if (close > line.to + 1) ranges.set(line.from, { from: line.to, to: close });
        continue;
      }
      const select = /\bselect\b/i.exec(code);
      if (select) {
        const end = selectEnd(sql, line.from + select.index + select[0].length);
        if (end > line.to + 1) ranges.set(line.from, { from: line.to, to: end });
      }
    }
    foldCache.set(state.doc, ranges);
  }
  return ranges.get(lineStart) || (lineEnd !== lineStart ? ranges.get(state.doc.lineAt(lineStart).from) : null) || null;
});

const commonKeywords = 'all and as asc between by case cast create cross desc distinct else end except exists fetch from full group having in inner intersect into is join left like limit not null offset on or order outer over partition recursive right select table then union using view when where window with';
const editorDialects: Record<SqlDialect, SQLDialect> = {
  generic: StandardSQL,
  postgresql: PostgreSQL,
  bigquery: SQLDialect.define({
    identifierQuotes: '`',
    doubleQuotedStrings: true,
    backslashEscapes: true,
    hashComments: true,
    specialVar: '@?',
    keywords: commonKeywords + ' array assert qualify safe_cast struct unnest',
    builtin: 'date_trunc datetime_trunc timestamp_trunc time_trunc array_agg countif',
    types: 'bignumeric bool bytes date datetime float64 geography int64 interval json numeric string time timestamp',
  }),
  clickhouse: SQLDialect.define({
    identifierQuotes: '"`',
    backslashEscapes: true,
    keywords: commonKeywords + ' array any final format global prewhere qualify settings',
    builtin: 'countif datetrunc groupuniqarray quantile sumif todatetime tostartofinterval uniqexact',
    types: 'array bool date date32 datetime datetime64 decimal float32 float64 int32 int64 lowcardinality map nullable string tuple uint32 uint64 uuid',
  }),
  databricks: SQLDialect.define({
    identifierQuotes: '`',
    caseInsensitiveIdentifiers: true,
    backslashEscapes: true,
    keywords: commonKeywords + ' lateral merge pivot qualify rlike unpivot',
    builtin: 'array_contains collect_list date_trunc explode timestampadd timestampdiff try_cast',
    types: 'array bigint binary boolean date decimal double float int interval map smallint string struct timestamp timestamp_ntz tinyint variant',
  }),
  redshift: SQLDialect.define({
    ...PostgreSQL.spec,
    keywords: (PostgreSQL.spec.keywords ?? commonKeywords) + ' distkey diststyle encode interleaved qualify sortkey unload',
    builtin: 'date_trunc dateadd datediff getdate json_extract_path_text listagg',
    types: (PostgreSQL.spec.types ?? '') + ' geography geometry hllsketch super varbyte',
  }),
  snowflake: SQLDialect.define({
    doubleDollarQuotedStrings: true,
    operatorChars: '+-*/%<>=!|:&',
    keywords: commonKeywords + ' ilike lateral minus qualify sample tablesample top',
    builtin: 'date_part date_trunc dateadd datediff flatten iff nvl',
    types: 'array binary boolean date float geography number object string time timestamp timestamp_ltz timestamp_ntz timestamp_tz variant varchar',
  }),
};

const extensions = [sqlFoldExtension, lightTheme, EditorView.contentAttributes.of({ 'aria-label': 'SQL editor' })];

function findNodeRange(sql: string, node: SqlNode) {
  if (node.kind === 'cte' || (node.kind === 'source' && node.sqlIdentifier)) {
    return findSqlRelationRange(sql, node.kind, node.sqlIdentifier ?? node.label);
  }

  if (node.kind === 'output') {
    const selects = [...sql.matchAll(/\bselect\b/gi)];
    const match = selects.at(-1);
    return match?.index === undefined ? null : { from: match.index, to: selectEnd(sql, match.index) };
  }

  if (node.kind === 'subquery' && node.sql) {
    const index = sql.indexOf(node.sql);
    if (index >= 0) return { from: index, to: index + node.sql.length };
  }

  const escapedLabel = node.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const definition = new RegExp(escapedLabel, 'i').exec(sql);
  return definition ? { from: definition.index, to: definition.index + definition[0].length } : null;
}

export function SqlEditor({ value, darkMode, ready, dialect, workspaceTools, validationErrors, sqlWarnings,
  onChange, onDialectChange, onUpload, onVisualize, onCompare, onHide, jumpTo,
}: SqlEditorProps) {
  const editorView = useRef<EditorView | null>(null);
  const isInvalid = validationErrors.length > 0;
  const editorExtensions = useMemo(() => [
    sqlLanguage({ dialect: editorDialects[dialect] }),
    ...extensions,
    ...(darkMode ? [darkTheme, syntaxHighlighting(darkHighlight)] : []),
    ...(isInvalid ? [EditorView.contentAttributes.of({
      'aria-invalid': 'true',
      'aria-describedby': 'sql-editor-errors',
    })] : []),
  ], [darkMode, dialect, isInvalid]);
  useEffect(() => {
    if (!jumpTo || !editorView.current) return;
    const frame = window.requestAnimationFrame(() => {
      const view = editorView.current;
      if (!view) return;
      const range = findNodeRange(view.state.doc.toString(), jumpTo.node);
      if (!range) return;
      view.dispatch({
        selection: { anchor: range.from, head: range.to },
        effects: EditorView.scrollIntoView(range.from, { y: 'center' }),
      });
      if (jumpTo.focusEditor) view.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [jumpTo]);
  return <aside className="editor-panel" aria-labelledby="sql-editor-heading">
    <div className="panel-head"><h2 id="sql-editor-heading" tabIndex={-1}>SQL editor</h2><div className="editor-head-actions"><button className="compare-button" onClick={onCompare} disabled={!ready}>Compare</button><button className="sidebar-icon-button" onClick={onHide} aria-label="Hide SQL editor" title="Hide SQL editor"><span aria-hidden="true">⇤</span></button></div></div>
    {workspaceTools}
    <div className="editor-dialect">
      <label htmlFor="sql-dialect">SQL dialect</label>
      <select id="sql-dialect" value={dialect} disabled={!ready} onChange={(event) => {
        const value = event.currentTarget.value;
        if (isSqlDialect(value)) onDialectChange(value);
      }}>
        {Object.entries(sqlDialectLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </div>
    <div className="code-wrap"><CodeMirror value={value} editable={ready} readOnly={!ready} width="100%" height="100%" extensions={editorExtensions} basicSetup={{ lineNumbers: true, highlightActiveLine: true, bracketMatching: true, closeBrackets: true, autocompletion: true, foldGutter: true }} onCreateEditor={(view) => { editorView.current = view; }} onChange={onChange} /></div>
    {isInvalid && <div className="validation-errors" id="sql-editor-errors" role="alert"><strong>Invalid SQL</strong>{validationErrors.map((error) => <p key={error}>• {error}</p>)}</div>}
    {sqlWarnings.length > 0 && <div className="sql-warnings" role="status"><strong>Review wildcard selection</strong>{sqlWarnings.map((warning) => <p key={warning}>• {warning}</p>)}</div>}
    <div className="editor-footer"><label className="upload-button">Import file<input type="file" accept=".sql,.json,application/json" onChange={onUpload} disabled={!ready} /></label><button className={`run-button ${validationErrors.length ? 'has-errors' : ''}`} onClick={onVisualize} disabled={!ready} title="Visualize (Cmd/Ctrl + Enter)" aria-keyshortcuts="Meta+Enter Control+Enter">Visualize</button></div>
  </aside>;
}
