'use client';

import { useEffect, useRef } from 'react';
import type { ChangeEvent } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { sql as sqlLanguage } from '@codemirror/lang-sql';
import { foldService, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { EditorView } from '@codemirror/view';
import type { FlowNode } from '../lib/lineage-types';

type SqlEditorProps = {
  value: string;
  darkMode: boolean;
  validationErrors: string[];
  sqlWarnings: string[];
  onChange: (value: string) => void;
  onUpload: (event: ChangeEvent<HTMLInputElement>) => void;
  onVisualize: () => void;
  onCompare: () => void;
  onHide: () => void;
  jumpTo: { node: Pick<FlowNode, 'kind' | 'label' | 'sql'>; requestId: number } | null;
};

const lightTheme = EditorView.theme({
  '&': { height: '100%', backgroundColor: '#fbfcfa', color: '#35423a' },
  '.cm-content': { padding: '13px 12px 80px 18px', caretColor: '#244c38', fontFamily: 'var(--font-geist-mono), SFMono-Regular, Consolas, monospace', fontSize: '12px', lineHeight: '21px' },
  '.cm-gutters': { backgroundColor: '#f5f7f4', color: '#9aa39d', borderRight: '1px solid #ebeeeb', paddingTop: '0', fontFamily: 'var(--font-geist-mono), SFMono-Regular, Consolas, monospace', fontSize: '12px', lineHeight: '21px' },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '34px', padding: '0 8px 0 6px', lineHeight: '21px', textAlign: 'right' },
  '.cm-line': { lineHeight: '21px' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: '#eff5f0' },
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
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: '#1d2921' },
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

const extensions = [sqlLanguage(), sqlFoldExtension, lightTheme, EditorView.contentAttributes.of({ 'aria-label': 'SQL editor' })];

function findNodeRange(sql: string, node: Pick<FlowNode, 'kind' | 'label' | 'sql'>) {
  if (node.kind === 'output') {
    const selects = [...sql.matchAll(/\bselect\b/gi)];
    const match = selects.at(-1);
    return match?.index === undefined ? null : { from: match.index, to: selectEnd(sql, match.index) };
  }

  if (node.kind === 'subquery' && node.sql) {
    const index = sql.indexOf(node.sql);
    if (index >= 0) return { from: index, to: index + node.sql.length };
  }

  if (node.kind === 'cte' && node.sql) {
    const bodyIndex = sql.indexOf(node.sql);
    if (bodyIndex >= 0) {
      const definitions = [...sql.slice(0, bodyIndex).matchAll(/(?:[\w$.-]+|"[^"]+"|`[^`]+`)\s+as\s*\(/gi)];
      const definition = definitions.at(-1);
      if (definition?.index !== undefined) {
        const open = definition.index + definition[0].lastIndexOf('(');
        const close = matchingParen(sql, open);
        return { from: definition.index, to: close > open ? close + 1 : definition.index + definition[0].length };
      }
    }
  }

  const escapedLabel = node.label.replace(/\s+\(\d+\)$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const definition = node.kind === 'cte'
    ? new RegExp('(?:["`])?' + escapedLabel + '(?:["`])?\\s+as\\s*\\(', 'i').exec(sql)
    : new RegExp(escapedLabel, 'i').exec(sql);
  if (!definition || definition.index === undefined) return null;
  if (node.kind !== 'cte') return { from: definition.index, to: definition.index + definition[0].length };

  const open = definition.index + definition[0].lastIndexOf('(');
  const close = matchingParen(sql, open);
  return { from: definition.index, to: close > open ? close + 1 : definition.index + definition[0].length };
}

export function SqlEditor({ value, darkMode, validationErrors, sqlWarnings, onChange, onUpload, onVisualize, onCompare, onHide, jumpTo }: SqlEditorProps) {
  const editorView = useRef<EditorView | null>(null);
  const editorExtensions = darkMode ? [...extensions, darkTheme, syntaxHighlighting(darkHighlight)] : extensions;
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
      view.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [jumpTo]);
  return <aside className="editor-panel">
    <div className="panel-head"><div><span className="eyebrow">QUERY INPUT</span><h1>SQL Lineage Workspace</h1></div><div className="editor-head-actions"><button className="compare-button" onClick={onCompare}>Compare</button><button className="sidebar-icon-button" onClick={onHide} aria-label="Hide SQL editor" title="Hide SQL editor"><span aria-hidden="true">⇤</span></button></div></div>
    <div className="code-wrap"><CodeMirror value={value} width="100%" height="100%" extensions={editorExtensions} basicSetup={{ lineNumbers: true, highlightActiveLine: true, bracketMatching: true, closeBrackets: true, autocompletion: true, foldGutter: true }} onCreateEditor={(view) => { editorView.current = view; }} onChange={onChange} /></div>
    {validationErrors.length > 0 && <div className="validation-errors" role="alert"><strong>Invalid SQL</strong>{validationErrors.map((error) => <p key={error}>• {error}</p>)}</div>}
    {sqlWarnings.length > 0 && <div className="sql-warnings" role="status"><strong>Review wildcard selection</strong>{sqlWarnings.map((warning) => <p key={warning}>• {warning}</p>)}</div>}
    <div className="editor-footer"><label className="upload-button">Import file<input type="file" accept=".sql,.json,application/json" onChange={onUpload} /></label><button className={`run-button ${validationErrors.length ? 'has-errors' : ''}`} onClick={onVisualize} title="Visualize (Cmd/Ctrl + Enter)" aria-keyshortcuts="Meta+Enter Control+Enter">Visualize</button></div>
  </aside>;
}
