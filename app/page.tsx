'use client';

import { ChangeEvent, MouseEvent as ReactMouseEvent, WheelEvent as ReactWheelEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { sql as sqlLanguage } from '@codemirror/lang-sql';
import { foldService, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { EditorView } from '@codemirror/view';

type NodeKind = 'source' | 'model' | 'cte' | 'subquery' | 'output';
type JoinKind = 'from' | 'filter' | 'left' | 'inner' | 'cross' | 'right' | 'full' | 'recursive';
type ColumnInfo = { name: string; type: string; inferred: boolean };
type FlowNode = { id: string; label: string; kind: NodeKind; isRecursive: boolean; sql: string; columns: number; fields: ColumnInfo[]; joinFields: string[]; row: number; x: number; y: number };
type FlowEdge = { id: string; from: string; to: string; kind: JoinKind; condition?: string; joinColumns?: string[]; sourceAlias?: string };
type ParseResult = { nodes: FlowNode[]; edges: FlowEdge[]; cteCount: number; joinCount: number; recursiveCount: number };

// Parser regression fixture; it is intentionally not loaded into the workspace.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const SAMPLE_SQL = `WITH RECURSIVE 
-------------------------------------------------------------------
-- LAYER 1: RECURSIVE GRAPH LINEAGE (BOM Breakdown)
-------------------------------------------------------------------
bom_lineage AS (
  -- Anchor Member: Komponen Utama (Level 1)
  SELECT 
    parent_assembly_id, child_component_id, quantity_required,
    1 AS bom_level,
    CAST(parent_assembly_id AS STRING) || ' -> ' || CAST(child_component_id AS STRING) AS lineage_path
  FROM manufacturing.bill_of_materials
  WHERE parent_assembly_id = 'ASMB-EXECUTOR-9000'

  UNION ALL

  -- Recursive Member: Membuka Komponen di dalam Komponen (Sub-Assemblies)
  SELECT 
    child.parent_assembly_id, child.child_component_id,
    parent.quantity_required * child.quantity_required,
    parent.bom_level + 1,
    parent.lineage_path || ' -> ' || CAST(child.child_component_id AS STRING)
  FROM manufacturing.bill_of_materials child
  INNER JOIN bom_lineage parent ON child.parent_assembly_id = parent.child_component_id
  WHERE parent.bom_level < 6
),

-------------------------------------------------------------------
-- LAYER 2: MASTER DATA & TRANSACTIONAL STAGING
-------------------------------------------------------------------
stg_components AS (SELECT component_id, component_name, category_id, vendor_id FROM catalog.components),
stg_categories AS (SELECT category_id, category_name FROM catalog.categories),
stg_vendors AS (SELECT vendor_id, vendor_name, country_id, credit_score FROM vendors.profiles),
stg_countries AS (SELECT country_id, country_name, region_id FROM geography.countries),
stg_regions AS (SELECT region_id, region_name FROM geography.regions),

stg_po_headers AS (SELECT po_id, vendor_id, po_date, status_id FROM procurement.po_headers),
stg_po_items AS (SELECT po_item_id, po_id, component_id, unit_price, qty_ordered FROM procurement.po_items),
stg_po_status AS (SELECT status_id, status_name FROM procurement.po_statuses),

stg_inventory AS (SELECT warehouse_id, component_id, stock_on_hand, stock_reserved FROM inventory.stocks),
stg_warehouses AS (SELECT warehouse_id, warehouse_name, facility_id FROM inventory.warehouses),
stg_facilities AS (SELECT facility_id, facility_name, zone_id FROM inventory.facilities),
stg_zones AS (SELECT zone_id, zone_name FROM inventory.zones),

-------------------------------------------------------------------
-- LAYER 3: DEEP NESTED JOINS ACROSS DOMAINS
-------------------------------------------------------------------
flattened_component_lineage AS (
  -- Join Komponen dengan Struktur BOM Rekursif + Vendor + Geografi
  SELECT 
    b.lineage_path, b.bom_level, b.quantity_required,
    c.component_id, c.component_name,
    cat.category_name,
    v.vendor_name, v.credit_score,
    cnt.country_name, reg.region_name
  FROM bom_lineage b
  INNER JOIN stg_components c ON b.child_component_id = c.component_id
  INNER JOIN stg_categories cat ON c.category_id = cat.category_id
  INNER JOIN stg_vendors v ON c.vendor_id = v.vendor_id
  INNER JOIN stg_countries cnt ON v.country_id = cnt.country_id
  INNER JOIN stg_regions reg ON cnt.region_id = reg.region_id
),

flattened_procurement AS (
  -- Join Pengadaan & PO: Header -> Items -> Status
  SELECT 
    poi.component_id, poi.unit_price, poi.qty_ordered,
    poh.po_date, pos.status_name
  FROM stg_po_items poi
  INNER JOIN stg_po_headers poh ON poi.po_id = poh.po_id
  INNER JOIN stg_po_status pos ON poh.status_id = pos.status_id
  WHERE pos.status_name IN ('APPROVED', 'RECEIVED')
),

flattened_inventory AS (
  -- Join Gudang & Stok: Stock -> Warehouse -> Facility -> Zone
  SELECT 
    inv.component_id, inv.stock_on_hand, inv.stock_reserved,
    wh.warehouse_name, fac.facility_name, zn.zone_name
  FROM stg_inventory inv
  INNER JOIN stg_warehouses wh ON inv.warehouse_id = wh.warehouse_id
  INNER JOIN stg_facilities fac ON wh.facility_id = fac.facility_id
  INNER JOIN stg_zones zn ON fac.zone_id = zn.zone_id
),

-------------------------------------------------------------------
-- LAYER 4: CROSS-CHAIN CONSOLIDATION (Fact Integration)
-------------------------------------------------------------------
consolidated_supply_chain AS (
  SELECT 
    comp.lineage_path, comp.bom_level, comp.component_id, comp.component_name,
    comp.category_name, comp.vendor_name, comp.region_name,
    
    -- Invetory Metrics
    COALESCE(inv.stock_on_hand, 0) AS stock_on_hand,
    COALESCE(inv.stock_reserved, 0) AS stock_reserved,
    inv.facility_name, inv.zone_name,
    
    -- Procurement Metrics
    proc.unit_price AS last_po_unit_price,
    proc.qty_ordered AS last_po_qty,
    proc.po_date,
    
    -- Risk Score Calculation
    (comp.bom_level * 10) + (100 - comp.credit_score) AS risk_index
  FROM flattened_component_lineage comp
  LEFT JOIN flattened_inventory inv ON comp.component_id = inv.component_id
  LEFT JOIN flattened_procurement proc ON comp.component_id = proc.component_id
)

-------------------------------------------------------------------
-- FINAL EXPOSURE
-------------------------------------------------------------------
SELECT 
  lineage_path, bom_level, component_name, category_name, vendor_name,
  stock_on_hand, stock_reserved, last_po_unit_price,
  risk_index,
  DENSE_RANK() OVER (PARTITION BY bom_level ORDER BY risk_index DESC) AS highest_risk_rank
FROM consolidated_supply_chain
WHERE stock_on_hand < (stock_reserved * 1.5)
ORDER BY bom_level ASC, risk_index DESC;`;

const sqlEditorTheme = EditorView.theme({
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

const sqlEditorDarkTheme = EditorView.theme({
  '&': {
    backgroundColor: '#111813',
    color: '#d7e4da',
  },
  '.cm-content': {
    caretColor: '#d7f1df',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: '#d7f1df',
  },
  '.cm-gutters': {
    backgroundColor: '#151e18',
    color: '#829087',
    borderRightColor: '#29362e',
  },
  '.cm-activeLine, .cm-activeLineGutter': {
    backgroundColor: '#1d2921',
  },
  '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: '#42664f !important',
  },
  '.cm-matchingBracket': {
    backgroundColor: '#31543e',
    outlineColor: '#71a283',
  },
}, { dark: true });

const sqlEditorDarkHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#d7a8ef' },
  { tag: [tags.name, tags.propertyName], color: '#f29b9c' },
  { tag: [tags.function(tags.variableName), tags.labelName], color: '#8ac8f1' },
  { tag: [tags.typeName, tags.number, tags.className, tags.namespace], color: '#e4c77c' },
  { tag: [tags.operator, tags.operatorKeyword], color: '#9ed2c0' },
  { tag: [tags.string, tags.special(tags.string)], color: '#a9ce84' },
  { tag: [tags.comment, tags.meta], color: '#809087' },
  { tag: tags.invalid, color: '#f6c7c2' },
]);

function matchingSqlParen(sql: string, open: number) {
  let depth = 1, quote = '', lineComment = false, blockComment = false;
  for (let index = open + 1; index < sql.length; index++) {
    const char = sql[index], next = sql[index + 1];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index++; } continue; }
    if (quote) {
      if (char === quote && next === quote) { index++; continue; }
      if (char === quote && sql[index - 1] !== '\\') quote = '';
      continue;
    }
    if (char === '-' && next === '-') { lineComment = true; index++; continue; }
    if (char === '/' && next === '*') { blockComment = true; index++; continue; }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') depth++;
    if (char === ')' && --depth === 0) return index;
  }
  return -1;
}

function selectFoldEnd(sql: string, start: number) {
  let depth = 0, quote = '', lineComment = false, blockComment = false;
  for (let index = start; index < sql.length; index++) {
    const char = sql[index], next = sql[index + 1];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index++; } continue; }
    if (quote) {
      if (char === quote && next === quote) { index++; continue; }
      if (char === quote && sql[index - 1] !== '\\') quote = '';
      continue;
    }
    if (char === '-' && next === '-') { lineComment = true; index++; continue; }
    if (char === '/' && next === '*') { blockComment = true; index++; continue; }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') depth++;
    if (char === ')') { if (depth === 0) return index; depth--; }
    if (char === ';' && depth === 0) return index;
  }
  return sql.length;
}

const sqlFoldCache = new WeakMap<object, Map<number, { from: number; to: number }>>();
const sqlFoldExtension = foldService.of((state, lineStart, lineEnd) => {
  let ranges = sqlFoldCache.get(state.doc);
  if (!ranges) {
    ranges = new Map();
    const sql = state.doc.toString();
    for (let lineNumber = 1; lineNumber <= state.doc.lines; lineNumber++) {
      const line = state.doc.line(lineNumber);
      const code = line.text.replace(/--.*$/, '');
      const cte = /\b[\w"`-]+\s+as\s*\(/i.exec(code);
      if (cte) {
        const relativeOpen = cte.index + cte[0].lastIndexOf('(');
        const close = matchingSqlParen(sql, line.from + relativeOpen);
        if (close > line.to + 1) ranges.set(line.from, { from: line.to, to: close });
        continue;
      }
      const select = /\bselect\b/i.exec(code);
      if (select) {
        const end = selectFoldEnd(sql, line.from + select.index + select[0].length);
        if (end > line.to + 1) ranges.set(line.from, { from: line.to, to: end });
      }
    }
    sqlFoldCache.set(state.doc, ranges);
  }
  return ranges.get(lineStart) || (lineEnd !== lineStart ? ranges.get(state.doc.lineAt(lineStart).from) : null) || null;
});

const sqlEditorExtensions = [
  sqlLanguage(),
  sqlFoldExtension,
  sqlEditorTheme,
  EditorView.contentAttributes.of({ 'aria-label': 'SQL editor' }),
];

function cleanName(value: string) { return value.replace(/["'`]/g, '').trim(); }

function breakableIdentifier(value: string) { return value.replace(/_/g, '_\u200b'); }

function lineNumberAt(sql: string, index: number) { return sql.slice(0, index).split('\n').length; }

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
    output += sql.slice(index, cursor).replace(/[^\n]/g, ' ');
    index = cursor;
  }
  return output;
}

function validateSql(sql: string) {
  const errors: string[] = [];
  const cleaned = stripSqlComments(maskDbtTemplate(sql));
  if (!cleaned.trim()) return ['SQL cannot be empty.'];
  if (!/\bselect\b/i.test(cleaned)) errors.push('No SELECT statement was found.');

  let depth = 0, quote = '';
  for (let index = 0; index < cleaned.length; index++) {
    const char = cleaned[index];
    if ((char === "'" || char === '"') && cleaned[index - 1] !== '\\') quote = quote === char ? '' : quote || char;
    if (quote) continue;
    if (char === '(') depth++;
    if (char === ')') { depth--; if (depth < 0) { errors.push(`Line ${lineNumberAt(cleaned, index)}: unmatched ')' character.`); depth = 0; } }
  }
  if (quote) errors.push('Unterminated string literal.');
  if (depth > 0) errors.push(`${depth} opening parenthesis${depth > 1 ? 'es are' : ' is'} not closed.`);

  const danglingComma = cleaned.match(/\bselect\s*,|,\s*\bfrom\b/i);
  if (danglingComma && danglingComma.index !== undefined) errors.push(`Line ${lineNumberAt(cleaned, danglingComma.index)}: dangling comma in the SELECT list.`);

  const joinRegex = /\b(?:(natural)\s+)?(?:(left|right|full|inner|cross)\s+)?join\s+[^\s(,]+/gi;
  let join: RegExpExecArray | null;
  while ((join = joinRegex.exec(cleaned))) {
    const tail = cleaned.slice(joinRegex.lastIndex, joinRegex.lastIndex + 420);
    const clause = tail.split(/\b(?:natural\s+)?(?:left|right|full|inner|cross)?\s*join\b|\bwhere\b|\bgroup\b|\border\b|\bhaving\b|\bqualify\b|\bwindow\b|\bunion\b/i)[0];
    if (!join[1] && join[2]?.toLowerCase() !== 'cross' && !/\b(on|using)\b/i.test(clause)) errors.push(`Line ${lineNumberAt(cleaned, join.index)}: JOIN requires an ON or USING clause.`);
  }

  if (/\bwith\b/i.test(cleaned) && !/\bwith\s+(?:recursive\s+)?(?:[\w$.-]+|"[^"]+"|`[^`]+`)(?:\s*\([^)]*\))?\s+as\s+(?:(?:not\s+)?materialized\s+)?\(/i.test(cleaned)) errors.push('A CTE after WITH must use the name AS (...) pattern.');
  return [...new Set(errors)].slice(0, 5);
}

function stripSqlComments(sql: string) {
  let output = '';
  let quote = '';
  let lineComment = false;
  let blockComment = false;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];

    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
        output += '\n';
      } else {
        output += ' ';
      }
      continue;
    }

    if (blockComment) {
      if (char === '*' && next === '/') {
        output += '  ';
        index += 1;
        blockComment = false;
      } else {
        output += char === '\n' ? '\n' : ' ';
      }
      continue;
    }

    if (quote) {
      output += char;
      if (char === quote && next === quote) {
        output += next;
        index += 1;
      } else if (char === quote && sql[index - 1] !== '\\') {
        quote = '';
      }
      continue;
    }

    if (char === '-' && next === '-') {
      output += '  ';
      index += 1;
      lineComment = true;
      continue;
    }
    if (char === '/' && next === '*') {
      output += '  ';
      index += 1;
      blockComment = true;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') quote = char;
    output += char;
  }

  return output;
}

function topLevelSelectList(sql: string) {
  const statement = stripSqlComments(sql);
  let depth = 0;
  let quote = '';
  let selectEnd = -1;

  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index];
    const next = statement[index + 1];
    if (quote) {
      if (char === quote && next === quote) index += 1;
      else if (char === quote && statement[index - 1] !== '\\') quote = '';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') { depth += 1; continue; }
    if (char === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;

    if (selectEnd < 0 && statement.slice(index).match(/^select\b/i)) {
      selectEnd = index + 6;
      index += 5;
      continue;
    }
    if (selectEnd >= 0 && statement.slice(index).match(/^from\b/i)) return statement.slice(selectEnd, index);
  }
  return selectEnd >= 0 ? statement.slice(selectEnd).replace(/;\s*$/, '') : '';
}

function topLevelSetBranches(sql: string) {
  const statement = stripSqlComments(sql);
  const branches: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;

  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index];
    const next = statement[index + 1];
    if (quote) {
      if (char === quote && next === quote) index += 1;
      else if (char === quote && statement[index - 1] !== '\\') quote = '';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') { depth += 1; continue; }
    if (char === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;

    const operator = statement.slice(index).match(/^(union|intersect|except)\b(?:\s+(?:all|distinct)\b)?/i);
    if (!operator) continue;
    const branch = statement.slice(start, index).trim();
    if (branch) branches.push(branch);
    index += operator[0].length - 1;
    start = index + 1;
  }

  const lastBranch = statement.slice(start).trim();
  if (lastBranch) branches.push(lastBranch);
  return branches.length ? branches : [statement];
}

function splitSelectExpressions(selectList: string) {
  const expressions: string[] = [];
  let depth = 0, quote = '', start = 0;
  for (let i = 0; i <= selectList.length; i++) {
    const char = selectList[i] || ',';
    if ((char === "'" || char === '"' || char === '`') && selectList[i - 1] !== '\\') quote = quote === char ? '' : quote || char;
    if (quote) continue;
    if (char === '(') depth++;
    if (char === ')') depth--;
    if (char === ',' && depth === 0) { expressions.push(selectList.slice(start, i).trim()); start = i + 1; }
  }
  return expressions.filter(Boolean);
}

function unqualifiedProjectionColumns(selectList: string) {
  const keywords = new Set(['all', 'as', 'asc', 'case', 'current_date', 'current_timestamp', 'date', 'decimal', 'desc', 'distinct', 'else', 'end', 'false', 'float', 'following', 'int', 'integer', 'interval', 'null', 'numeric', 'over', 'partition', 'preceding', 'rows', 'string', 'struct', 'then', 'timestamp', 'true', 'unbounded', 'when']);
  const names = new Set<string>();
  splitSelectExpressions(selectList).forEach((expression) => {
    if (/^(?:(?:distinct|all)\s+)?\*(?:\s+(?:exclude|except|replace|rename|ilike)\b|\s*$)/i.test(expression)) { names.add('*'); return; }
    const withoutAlias = expression.replace(/\s+as\s+(?:[\w$-]+|"[^"]+"|`[^`]+`)\s*$/i, '');
    const sanitized = withoutAlias.replace(/'(?:''|[^'])*'/g, ' ');
    const token = /"(?:[^"]|"")+"|`[^`]+`|\b[A-Za-z_][\w$]*\b/g;
    let match: RegExpExecArray | null;
    while ((match = token.exec(sanitized))) {
      const name = cleanName(match[0]);
      if (/^\s*\(/.test(sanitized.slice(token.lastIndex)) || keywords.has(name.toLowerCase())) continue;
      names.add(name);
    }
  });
  return [...names];
}

function selectFields(sql: string): ColumnInfo[] {
  const selectList = topLevelSelectList(sql);
  if (!selectList.trim()) return [];
  return splitSelectExpressions(selectList).map((expression, index) => {
    const alias = expression.match(/\s+as\s+([\w"`-]+)\s*$/i)?.[1];
    const wildcard = /^(?:(?:distinct|all)\s+)?(?:[\w"`-]+\.)?\*(?:\s+(?:exclude|except|replace|rename|ilike)\b|\s*$)/i.test(expression);
    const normalizedExpression = expression.replace(/^(?:distinct|all)\s+/i, '').replace(/^top\s*(?:\(\s*\d+\s*\)|\d+)\s+(?:percent\s+)?(?:with\s+ties\s+)?/i, '');
    const fallback = normalizedExpression.replace(/\s+/g, ' ').split('.').pop()?.replace(/["`]/g, '').trim() || `column_${index + 1}`;
    const name = wildcard ? '*' : cleanName(alias || fallback).replace(/\)$/, '');
    const cast = expression.match(/::\s*([\w\s]+?)(?:\s|$|\)|,)/i)?.[1]?.trim() || expression.match(/\bcast\s*\([\s\S]*?\s+as\s+([\w\s]+?)\)/i)?.[1]?.trim();
    let type = cast?.toUpperCase();
    if (!type && /\bcount\s*\(/i.test(expression)) type = 'BIGINT';
    if (!type && /\b(sum|avg)\s*\(/i.test(expression)) type = 'DECIMAL';
    if (!type && /\bdate_trunc\s*\(/i.test(expression)) type = 'TIMESTAMP';
    if (!type && /\b(case|coalesce)\b/i.test(expression) && /'[^']*'/.test(expression)) type = 'VARCHAR';
    if (!type && /^\d+$/.test(expression)) type = 'INTEGER';
    if (!type && /^\d+\.\d+$/.test(expression)) type = 'DECIMAL';
    if (!type && /^'[^']*'$/.test(expression)) type = 'VARCHAR';
    return { name, type: type || 'UNKNOWN', inferred: Boolean(type) };
  });
}

function extractCtes(sql: string) {
  const cleaned = stripSqlComments(sql.replace(/\{%-?[\s\S]*?-?%\}/g, ' ').replace(/\{\{\s*config[\s\S]*?\}\}/gi, ' '));
  const withIndex = cleaned.search(/\bwith\b/i);
  if (withIndex < 0) return { ctes: [] as { name: string; body: string }[], finalSql: cleaned };
  const ctes: { name: string; body: string }[] = [];
  let cursor = withIndex + 4;
  const recursive = cleaned.slice(cursor).match(/^\s*recursive\b/i);
  if (recursive) cursor += recursive[0].length;
  while (cursor < cleaned.length) {
    while (/[\s,]/.test(cleaned[cursor] ?? '')) cursor++;
    const match = cleaned.slice(cursor).match(/^((?:[\w$.-]+|"[^"]+"|`[^`]+`))(?:\s*\([^)]*\))?\s+as\s+(?:(?:not\s+)?materialized\s+)?\(/i);
    if (!match) break;
    const name = cleanName(match[1]);
    const open = cursor + match[0].lastIndexOf('(');
    let depth = 1, quote = '', i = open + 1;
    for (; i < cleaned.length && depth > 0; i++) {
      const char = cleaned[i];
      if ((char === "'" || char === '"') && cleaned[i - 1] !== '\\') quote = quote === char ? '' : quote || char;
      if (quote) continue;
      if (char === '(') depth++;
      if (char === ')') depth--;
    }
    ctes.push({ name, body: cleaned.slice(open + 1, i - 1).trim() });
    cursor = i;
    if (!cleaned.slice(cursor).match(/^\s*,/)) break;
  }
  return { ctes, finalSql: cleaned.slice(cursor).replace(/^\s*,/, '').trim() };
}

function maskSubqueries(sql: string, createId: () => string) {
  const definitions: { id: string; label: string; sql: string; type: 'relation' | 'filter'; operator: string }[] = [];
  const relation = /\b(from|(?:(left|right|full|inner|cross)\s+)?join|in|exists)\s*\(/gi;
  let match: RegExpExecArray | null, cursor = 0, masked = '';
  while ((match = relation.exec(sql))) {
    const open = relation.lastIndex - 1;
    let depth = 1, quote = '', index = open + 1;
    for (; index < sql.length && depth > 0; index++) {
      const char = sql[index];
      if ((char === "'" || char === '"') && sql[index - 1] !== '\\') quote = quote === char ? '' : quote || char;
      if (quote) continue;
      if (char === '(') depth++;
      if (char === ')') depth--;
    }
    const body = sql.slice(open + 1, index - 1).trim();
    if (!/^\s*(select|with)\b/i.test(body)) continue;
    const id = createId();
    const operator = match[1].toLowerCase();
    const type = /^(in|exists)$/.test(operator) ? 'filter' : 'relation';
    const alias = sql.slice(index).match(/^\s+(?:as\s+)?([\w"`-]+)/i)?.[1];
    const number = id.match(/(\d+)$/)?.[1] || String(definitions.length + 1);
    definitions.push({ id, label: type === 'filter' ? `${operator.toUpperCase()} subquery ${number}` : alias ? `${cleanName(alias)} (subquery)` : `Subquery ${number}`, sql: body, type, operator });
    masked += sql.slice(cursor, open) + id;
    cursor = index;
    relation.lastIndex = index;
  }
  return { masked: masked + sql.slice(cursor), definitions };
}

function referencedColumns(sql: string, ref: { name: string; alias?: string }, scopeRefs: { name: string }[]) {
  const names = new Set<string>();
  const targetName = ref.name.toLowerCase();
  const branches = topLevelSetBranches(sql);

  branches.forEach((branch) => {
    const branchRefs = references(branch);
    const matchingRefs = branchRefs.filter((branchRef) => branchRef.name.toLowerCase() === targetName);
    if (!matchingRefs.length) return;
    const selectList = topLevelSelectList(branch);
    const fieldsBeforeBranch = names.size;
    const aliases = new Set(matchingRefs.map((branchRef) => cleanName(branchRef.alias || branchRef.name.split('.').pop() || branchRef.name)));
    aliases.add(cleanName(ref.alias || ref.name.split('.').pop() || ref.name));
    aliases.forEach((alias) => {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const qualified = new RegExp(`\\b${escaped}\\.([\\w"\`-]+|\\*)`, 'gi');
      let match: RegExpExecArray | null;
      while ((match = qualified.exec(selectList))) names.add(cleanName(match[1]));
    });
    if (/(?:^|,)\s*(?:distinct\s+)?\*(?=\s*(?:,|$))/i.test(selectList)) names.add('*');
    if (branchRefs.length === 1 && names.size === fieldsBeforeBranch) unqualifiedProjectionColumns(selectList).forEach((name) => names.add(name));
  });

  if (!names.size && scopeRefs.length === 1) unqualifiedProjectionColumns(topLevelSelectList(sql)).forEach((name) => names.add(name));
  return [...names].map((name) => ({ name, type: 'UNKNOWN', inferred: false }));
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

function references(sql: string, subqueries = new Map<string, { label: string; sql: string }>()) {
  const refs: { name: string; alias?: string; kind: NodeKind; join: JoinKind; condition?: string; joinColumns?: string[] }[] = [];
  const dbt = new Map<string, { name: string; kind: NodeKind }>();
  let normalized = sql.replace(/--.*$/gm, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  normalized = normalized.replace(/\{\{\s*ref\s*\(\s*([^)]*?)\s*\)\s*\}\}/gi, (_, argumentsText: string) => {
    const names = [...argumentsText.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1]);
    const name = names.at(-1);
    if (!name) return 'dbt_unknown_ref';
    const token = `dbt_ref_${dbt.size}`;
    dbt.set(token, { name, kind: 'model' });
    return token;
  });
  normalized = normalized.replace(/\{\{\s*source\s*\(\s*([^)]*?)\s*\)\s*\}\}/gi, (_, argumentsText: string) => {
    const names = [...argumentsText.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1]);
    if (names.length < 2) return 'dbt_unknown_source';
    const token = `dbt_source_${dbt.size}`;
    dbt.set(token, { name: `${names[0]}.${names[1]}`, kind: 'source' });
    return token;
  });
  const regex = /\b(from|(?:(?:left|right|full|inner|cross)(?:\s+(?:outer|semi|anti))?\s+)?join)\s+(@[^\s,;)]+|(?:`[^`]+`|"(?:[^"]|"")+"|[\w$-]+)(?:\.(?:`[^`]+`|"(?:[^"]|"")+"|[\w$-]+))*)(?:\s+(?:as\s+)?(?!(?:at|before|changes|for|tablesample|on|using|left|right|full|inner|outer|semi|anti|cross|join|where|group|order|having|qualify|window|limit|union)\b)([\w"`-]+))?/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(normalized))) {
    const rawToken = match[2];
    const raw = cleanName(rawToken);
    if (/^(select|unnest|lateral|flatten|table|values|generator|generate_series|generate_array|sequence|range|explode|posexplode|inline|json_table|xmltable|openrowset|openquery|changetable|containstable|freetexttable|predict)$/i.test(raw)) continue;
    // Skip function calls: identifier immediately followed by '(' is a TVF/function, not a table
    if (normalized[match.index + match[0].length] === '(') continue;
    const token = dbt.get(raw);
    const isFileBackedSource = /^(?:delta|parquet|orc|avro|json|csv|text|binaryfile)\.`/i.test(rawToken);
    const operator = match[1].toLowerCase();
    const joinWord = operator.match(/\b(left|right|full|inner|cross)\b/)?.[1];
    const join = operator === 'from' ? 'from' : ((joinWord || 'inner') as JoinKind);
    const tail = normalized.slice(regex.lastIndex, regex.lastIndex + 1200);
    const usingMatch = join === 'from' || join === 'cross' ? undefined : tail.match(/\busing\s*\(([^)]*)\)/i);
    const condition = join === 'from' || join === 'cross' ? undefined : tail.match(/\bon\s+([\s\S]*?)(?=\b(?:natural\s+)?(?:left|right|full|inner|cross)?(?:\s+(?:outer|semi|anti))?\s*join\b|\bwhere\b|\bgroup\b|\border\b|\bhaving\b|\bqualify\b|\bwindow\b|\bunion\b|\blimit\b|;|$)/i)?.[1]?.trim() || (usingMatch ? `USING (${usingMatch[1].trim()})` : undefined);
    const joinColumns = usingMatch?.[1].split(',').map(cleanName).filter(Boolean);
    refs.push({ name: token?.name || raw, alias: match[3] ? cleanName(match[3]) : undefined, kind: token?.kind || (isFileBackedSource ? 'source' : subqueries.has(raw) ? 'subquery' : 'cte'), join, condition, joinColumns });
  }
  return refs;
}

function parseSql(sql: string): ParseResult {
  if (!sql.trim()) return { nodes: [], edges: [], cteCount: 0, joinCount: 0, recursiveCount: 0 };
  const { ctes, finalSql } = extractCtes(sql);
  const cteNames = new Set(ctes.map((cte) => cte.name.toLowerCase()));
  const rawEdges: Omit<FlowEdge, 'id'>[] = [];
  const joinConditionsByTarget = new Map<string, { condition: string; joinColumns?: string[] }[]>();
  const external = new Map<string, NodeKind>();
  const externalFields = new Map<string, ColumnInfo[]>();
  const aliasesByNode = new Map<string, Set<string>>();
  const subqueries = new Map<string, { label: string; sql: string }>();
  const recursiveCtes = new Set<string>();
  let subquerySequence = 0;
  const collect = (body: string, target: string) => {
    const { masked, definitions } = maskSubqueries(body, () => `__subquery_${subquerySequence++}`);
    definitions.forEach((definition) => {
      subqueries.set(definition.id, { label: definition.label, sql: definition.sql });
      if (definition.type === 'filter') rawEdges.push({ from: definition.id, to: target, kind: 'filter', condition: `${definition.operator.toUpperCase()} (subquery)` });
      collect(definition.sql, definition.id);
    });
    const scopeRefs = references(masked, subqueries);
    scopeRefs.forEach((ref) => {
    if (ref.condition) {
      const conditions = joinConditionsByTarget.get(target) || [];
      conditions.push({ condition: ref.condition, joinColumns: ref.joinColumns?.length ? ref.joinColumns : joinColumns(ref.condition) });
      joinConditionsByTarget.set(target, conditions);
    }
    if (ref.name.toLowerCase() === target.toLowerCase()) {
      recursiveCtes.add(target.toLowerCase());
      rawEdges.push({ from: ref.name, to: target, kind: 'recursive', condition: ref.condition, sourceAlias: ref.alias || ref.name.split('.').pop() });
      return;
    }
    const aliases = aliasesByNode.get(ref.name) || new Set<string>();
    aliases.add(cleanName(ref.alias || ref.name.split('.').pop() || ref.name).toLowerCase());
    aliasesByNode.set(ref.name, aliases);
    if (!cteNames.has(ref.name.toLowerCase()) && !subqueries.has(ref.name)) {
      external.set(ref.name, ref.kind === 'cte' ? 'source' : ref.kind);
      const fields = referencedColumns(masked, ref, scopeRefs);
      externalFields.set(ref.name, [...new Map([...(externalFields.get(ref.name) || []), ...fields].map((field) => [field.name, field])).values()]);
    }
    rawEdges.push({ from: ref.name, to: target, kind: ref.join, condition: ref.condition, joinColumns: ref.joinColumns?.length ? ref.joinColumns : joinColumns(ref.condition), sourceAlias: ref.alias || ref.name.split('.').pop() });
    });
  };
  ctes.forEach((cte) => collect(cte.body, cte.name)); collect(finalSql, 'FINAL OUTPUT');
  const parentsByTarget = new Map<string, string[]>();
  rawEdges.forEach((edge) => {
    if (edge.from.toLowerCase() === edge.to.toLowerCase()) return;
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
    ...[...external].map(([id, kind]) => { const fields = externalFields.get(id) || []; return { id, label: id, kind, isRecursive: false, sql: '', columns: fields.length, fields, joinFields: [] as string[] }; }),
    ...[...subqueries].map(([id, subquery]) => { const fields = selectFields(subquery.sql); return { id, label: subquery.label, kind: 'subquery' as NodeKind, isRecursive: false, sql: subquery.sql, columns: fields.length, fields, joinFields: [] as string[] }; }),
    ...ctes.map((cte) => { const fields = selectFields(cte.body); return { id: cte.name, label: cte.name, kind: 'cte' as NodeKind, isRecursive: recursiveCtes.has(cte.name.toLowerCase()), sql: cte.body, columns: fields.length, fields, joinFields: [] as string[] }; }),
    (() => { const fields = selectFields(finalSql); return { id: 'FINAL OUTPUT', label: 'FINAL OUTPUT', kind: 'output' as NodeKind, isRecursive: false, sql: finalSql, columns: fields.length, fields, joinFields: [] as string[] }; })(),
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
    uniqueEdges.set(key, {
      ...existing,
      kind: existing.kind === 'from' && edge.kind !== 'from' ? edge.kind : existing.kind,
      condition: conditions.length ? conditions.join(' AND ') : undefined,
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
  return { nodes, edges, cteCount: ctes.length, joinCount: edges.filter((edge) => !['from', 'filter', 'recursive'].includes(edge.kind)).length, recursiveCount: recursiveCtes.size };
}

const kindLabel: Record<NodeKind, string> = { source: 'SOURCE', model: 'DBT MODEL', cte: 'CTE', subquery: 'SUBQUERY', output: 'OUTPUT' };

function escapeXml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character] || character);
}

function createLineageSvg(nodes: FlowNode[], edges: FlowEdge[], width: number, height: number) {
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const nodeColor: Record<NodeKind, string> = { source: '#ba7c39', model: '#4c7195', cte: '#4c7b63', subquery: '#9a70ad', output: '#254c38' };
  const edgeColor: Record<JoinKind, string> = { from: '#9fb0a6', filter: '#9a70ad', left: '#6d8d79', inner: '#768b9c', cross: '#b17a45', right: '#6d8d79', full: '#6d8d79', recursive: '#cf7b3a' };
  const edgeSvg = edges.map((edge) => {
    const from = nodeMap.get(edge.from), to = nodeMap.get(edge.to);
    if (!from || !to) return '';
    if (edge.kind === 'recursive') {
      const cy = from.y;
      return `<path d="M ${from.x + 180} ${cy} C ${from.x + 200} ${cy - 52}, ${from.x + 26} ${cy - 52}, ${from.x + 46} ${cy}" fill="none" stroke="${edgeColor.recursive}" stroke-width="2" stroke-dasharray="4 3" marker-end="url(#arrow-recursive)"/>`;
    }
    const x1 = from.x + 226, y1 = from.y + 54, x2 = to.x, y2 = to.y + 54;
    const bend = Math.max(60, (x2 - x1) * .5);
    const dash = edge.kind === 'left' || edge.kind === 'right' || edge.kind === 'full' ? ' stroke-dasharray="5 4"' : edge.kind === 'cross' || edge.kind === 'filter' ? ' stroke-dasharray="2 4"' : '';
    return `<path d="M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}" fill="none" stroke="${edgeColor[edge.kind]}" stroke-width="2"${dash} marker-end="url(#arrow)"/>`;
  }).join('');
  const nodeSvg = nodes.map((node) => {
    const label = node.label.length > 29 ? `${node.label.slice(0, 28)}…` : node.label;
    const meta = node.columns ? `${node.columns} columns` : node.kind === 'source' ? 'Source relation' : 'Referenced relation';
    const joins = node.joinFields.length ? `⋈ ${node.joinFields.slice(0, 2).join(' · ')}${node.joinFields.length > 2 ? ` +${node.joinFields.length - 2}` : ''}` : '';
    const iconColor = node.isRecursive ? '#cf7b3a' : nodeColor[node.kind];
    return `<g transform="translate(${node.x} ${node.y})"><rect width="226" height="110" rx="8" fill="#ffffff" stroke="${node.isRecursive ? '#d49250' : '#d7ddd8'}"/><rect x="13" y="12" width="17" height="17" rx="4" fill="${iconColor}"/><text x="21.5" y="24.5" fill="#ffffff" font-family="ui-monospace,monospace" font-size="10" font-weight="700" text-anchor="middle">${node.isRecursive ? '↻' : ''}</text><text x="37" y="24" fill="#87918b" font-family="Arial,sans-serif" font-size="8" font-weight="700" letter-spacing="1">${escapeXml(kindLabel[node.kind])}</text><text x="13" y="51" fill="#18221d" font-family="ui-monospace,monospace" font-size="13" font-weight="700">${escapeXml(label)}</text><text x="13" y="72" fill="#929a95" font-family="Arial,sans-serif" font-size="9">${escapeXml(meta)}</text>${joins ? `<rect x="13" y="82" width="196" height="18" rx="4" fill="#f2f7f3"/><text x="18" y="94" fill="#587263" font-family="ui-monospace,monospace" font-size="7" font-weight="700">${escapeXml(joins)}</text>` : ''}</g>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><pattern id="grid" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="0.8" fill="#cfd5d0"/></pattern><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" fill="#899b90"/></marker><marker id="arrow-recursive" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" fill="#cf7b3a"/></marker></defs><rect width="100%" height="100%" fill="#f7f8f5"/><rect width="100%" height="100%" fill="url(#grid)"/>${edgeSvg}${nodeSvg}<text x="18" y="${height - 18}" fill="#7d8781" font-family="Arial,sans-serif" font-size="10">Exported from QLineage</text></svg>`;
  return svg;
}

function downloadBlob(blob: Blob, extension: 'svg' | 'png' | 'jpg') {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `qlineage-${new Date().toISOString().slice(0, 10)}.${extension}`;
  link.click();
  URL.revokeObjectURL(url);
}

async function exportLineage(nodes: FlowNode[], edges: FlowEdge[], width: number, height: number, format: 'svg' | 'png' | 'jpg') {
  const svgBlob = new Blob([createLineageSvg(nodes, edges, width, height)], { type: 'image/svg+xml;charset=utf-8' });
  if (format === 'svg') { downloadBlob(svgBlob, format); return; }

  const svgUrl = URL.createObjectURL(svgBlob);
  const image = new Image();
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('Could not render lineage export.'));
    image.src = svgUrl;
  });
  const scale = Math.min(2, 8192 / width, 8192 / height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext('2d');
  if (!context) { URL.revokeObjectURL(svgUrl); return; }
  context.fillStyle = '#f7f8f5';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  URL.revokeObjectURL(svgUrl);
  const type = format === 'png' ? 'image/png' : 'image/jpeg';
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, .92));
  if (blob) downloadBlob(blob, format);
}

const Canvas = memo(function Canvas({ result, selected, onSelect, multiSelected, setMultiSelected, visualizeCount, query }: { result: ParseResult; selected: string; onSelect: (id: string) => void; multiSelected: Set<string>; setMultiSelected: React.Dispatch<React.SetStateAction<Set<string>>>; visualizeCount: number; query: string }) {
  const defaultZoom = typeof window !== 'undefined' ? (window.innerWidth <= 480 ? 0.55 : window.innerWidth <= 860 ? 0.65 : window.innerWidth <= 1024 ? 0.72 : 0.78) : 0.78;
  const [viewport, setViewport] = useState({ zoom: defaultZoom, offset: { x: 18, y: 6 } });
  const [showLegend, setShowLegend] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [hoveredEdge, setHoveredEdge] = useState<string | null>(null);
  const [nodePositions, setNodePositions] = useState<Record<string, { x: number; y: number }>>({});
  const nodePositionsRef = useRef(nodePositions);
  useEffect(() => {
    nodePositionsRef.current = nodePositions;
  }, [nodePositions]);

  const [undoStack, setUndoStack] = useState<Record<string, { x: number; y: number }>[]>([]);
  const [redoStack, setRedoStack] = useState<Record<string, { x: number; y: number }>[]>([]);
  const dragStartPositions = useRef<Record<string, { x: number; y: number }> | null>(null);

  useEffect(() => {
    setNodePositions({});
    setUndoStack([]);
    setRedoStack([]);
    dragStartPositions.current = null;
  }, [result, visualizeCount]);

  const drag = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);
  const nodeDrag = useRef<{ id: string; x: number; y: number; pointerX: number; pointerY: number } | null>(null);
  const justDraggedNode = useRef(false);
  const viewportRef = useRef(viewport);
  const viewportFrame = useRef<number | null>(null);
  const nodeFrame = useRef<number | null>(null);
  const pendingNodeMove = useRef<{ id: string; x: number; y: number } | null>(null);

  const handleUndo = useCallback(() => {
    setUndoStack((prevUndo) => {
      if (prevUndo.length === 0) return prevUndo;
      const targetState = prevUndo[prevUndo.length - 1];
      const nextUndo = prevUndo.slice(0, -1);
      setRedoStack((prevRedo) => [...prevRedo.slice(-30), { ...nodePositionsRef.current }]);
      if (nodeFrame.current !== null) {
        cancelAnimationFrame(nodeFrame.current);
        nodeFrame.current = null;
      }
      pendingNodeMove.current = null;
      pendingGroupMove.current = null;
      setNodePositions(targetState);
      return nextUndo;
    });
  }, []);

  const handleRedo = useCallback(() => {
    setRedoStack((prevRedo) => {
      if (prevRedo.length === 0) return prevRedo;
      const targetState = prevRedo[prevRedo.length - 1];
      const nextRedo = prevRedo.slice(0, -1);
      setUndoStack((prevUndo) => [...prevUndo.slice(-30), { ...nodePositionsRef.current }]);
      if (nodeFrame.current !== null) {
        cancelAnimationFrame(nodeFrame.current);
        nodeFrame.current = null;
      }
      pendingNodeMove.current = null;
      pendingGroupMove.current = null;
      setNodePositions(targetState);
      return nextRedo;
    });
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const active = document.activeElement;
      if (active) {
        const tag = active.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || (active as HTMLElement).isContentEditable || active.closest('.cm-editor')) {
          return;
        }
      }
      const isCmdOrCtrl = event.metaKey || event.ctrlKey;
      if (!isCmdOrCtrl) return;

      if (event.key.toLowerCase() === 'z') {
        if (event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          handleRedo();
        } else {
          event.preventDefault();
          event.stopPropagation();
          handleUndo();
        }
      } else if (event.key.toLowerCase() === 'y' && !event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        handleRedo();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [handleUndo, handleRedo]);
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const marqueeRef = useRef<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const groupDragOrigins = useRef<Map<string, { x: number; y: number }> | null>(null);
  const pendingGroupMove = useRef<Record<string, { x: number; y: number }> | null>(null);
  const positionedNodes = useMemo(() => result.nodes.map((node) => ({ ...node, ...(nodePositions[node.id] || {}) })), [result.nodes, nodePositions]);
  const map = useMemo(() => new Map(positionedNodes.map((node) => [node.id, node])), [positionedNodes]);
  const { maxX, maxY } = useMemo(() => positionedNodes.reduce((bounds, node) => ({ maxX: Math.max(bounds.maxX, node.x + 260), maxY: Math.max(bounds.maxY, node.y + 140) }), { maxX: 1100, maxY: 680 }), [positionedNodes]);
  const incomingByNode = useMemo(() => {
    const incoming = new Map<string, FlowEdge[]>();
    result.edges.forEach((edge) => {
      const list = incoming.get(edge.to);
      if (list) list.push(edge);
      else incoming.set(edge.to, [edge]);
    });
    return incoming;
  }, [result.edges]);
  const normalizedQuery = query.trim().toLowerCase();
  const matches = (id: string) => !normalizedQuery || id.toLowerCase().includes(normalizedQuery);
  const scheduleViewport = (next: typeof viewport) => {
    viewportRef.current = next;
    if (viewportFrame.current !== null) return;
    viewportFrame.current = requestAnimationFrame(() => {
      viewportFrame.current = null;
      setViewport(viewportRef.current);
    });
  };
  useEffect(() => () => {
    if (viewportFrame.current !== null) cancelAnimationFrame(viewportFrame.current);
    if (nodeFrame.current !== null) cancelAnimationFrame(nodeFrame.current);
  }, []);
  const startDrag = (event: ReactMouseEvent<HTMLDivElement>) => {
    justDraggedNode.current = false;
    if ((event.target as HTMLElement).closest('.flow-node,button')) return;
    if (event.metaKey || event.ctrlKey) {
      const rect = event.currentTarget.getBoundingClientRect();
      const gx = (event.clientX - rect.left - viewportRef.current.offset.x) / viewportRef.current.zoom;
      const gy = (event.clientY - rect.top - viewportRef.current.offset.y) / viewportRef.current.zoom;
      marqueeRef.current = { x1: gx, y1: gy, x2: gx, y2: gy };
      setMarquee(marqueeRef.current);
      if (selected) {
        onSelect('');
        setMultiSelected(new Set());
      }
    } else {
      drag.current = { x: event.clientX, y: event.clientY, ox: viewportRef.current.offset.x, oy: viewportRef.current.offset.y, moved: false };
    }
  };
  const startNodeDrag = (event: ReactMouseEvent<HTMLButtonElement>, node: FlowNode) => {
    event.preventDefault(); event.stopPropagation();
    nodeDrag.current = { id: node.id, x: node.x, y: node.y, pointerX: event.clientX, pointerY: event.clientY };
    justDraggedNode.current = false;
    dragStartPositions.current = { ...nodePositionsRef.current };
    if (multiSelected.has(node.id) && multiSelected.size > 1) {
      const origins = new Map<string, { x: number; y: number }>();
      positionedNodes.forEach((n) => { if (multiSelected.has(n.id)) origins.set(n.id, { x: n.x, y: n.y }); });
      groupDragOrigins.current = origins;
      if (selected) onSelect('');
    } else {
      groupDragOrigins.current = null;
      if (!multiSelected.has(node.id)) {
        setMultiSelected(new Set([node.id]));
        onSelect(node.id);
      }
    }
  };
  const moveDrag = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (marqueeRef.current) {
      const rect = event.currentTarget.getBoundingClientRect();
      const gx = (event.clientX - rect.left - viewportRef.current.offset.x) / viewportRef.current.zoom;
      const gy = (event.clientY - rect.top - viewportRef.current.offset.y) / viewportRef.current.zoom;
      marqueeRef.current = { ...marqueeRef.current, x2: gx, y2: gy };
      setMarquee({ ...marqueeRef.current });
      return;
    }
    if (nodeDrag.current) {
      const active = nodeDrag.current, zoom = viewportRef.current.zoom;
      const dx = (event.clientX - active.pointerX) / zoom;
      const dy = (event.clientY - active.pointerY) / zoom;
      if (!justDraggedNode.current && Math.hypot(event.clientX - active.pointerX, event.clientY - active.pointerY) > 3) {
        justDraggedNode.current = true;
      }
      if (groupDragOrigins.current) {
        const updates: Record<string, { x: number; y: number }> = {};
        groupDragOrigins.current.forEach((origin, id) => {
          updates[id] = { x: Math.max(12, origin.x + dx), y: Math.max(12, origin.y + dy) };
        });
        pendingGroupMove.current = updates;
        if (nodeFrame.current === null) nodeFrame.current = requestAnimationFrame(() => {
          nodeFrame.current = null;
          const next = pendingGroupMove.current;
          if (next) setNodePositions((positions) => ({ ...positions, ...next }));
        });
      } else {
        pendingNodeMove.current = { id: active.id, x: Math.max(12, active.x + dx), y: Math.max(12, active.y + dy) };
        if (nodeFrame.current === null) nodeFrame.current = requestAnimationFrame(() => {
          nodeFrame.current = null;
          const next = pendingNodeMove.current;
          if (next) setNodePositions((positions) => ({ ...positions, [next.id]: { x: next.x, y: next.y } }));
        });
      }
      return;
    }
    if (drag.current) {
      if (!drag.current.moved && Math.hypot(event.clientX - drag.current.x, event.clientY - drag.current.y) > 3) {
        drag.current.moved = true;
      }
      scheduleViewport({ ...viewportRef.current, offset: { x: drag.current.ox + event.clientX - drag.current.x, y: drag.current.oy + event.clientY - drag.current.y } });
    }
  };
  const zoomWithWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const pointerX = event.clientX - rect.left, pointerY = event.clientY - rect.top;
    const current = viewportRef.current;
    const nextZoom = Math.max(.4, Math.min(1.6, current.zoom * Math.exp(-event.deltaY * .0015)));
    const graphX = (pointerX - current.offset.x) / current.zoom, graphY = (pointerY - current.offset.y) / current.zoom;
    scheduleViewport({ zoom: nextZoom, offset: { x: pointerX - graphX * nextZoom, y: pointerY - graphY * nextZoom } });
  };
  const endDrag = () => {
    if (drag.current) {
      if (!drag.current.moved) {
        setMultiSelected(new Set());
        if (selected) onSelect('');
      }
      drag.current = null;
    }
    if (nodeDrag.current) {
      if (justDraggedNode.current) {
        if (dragStartPositions.current !== null) {
          const snapshot = dragStartPositions.current;
          setUndoStack((prev) => [...prev.slice(-30), snapshot]);
          setRedoStack([]);
          dragStartPositions.current = null;
        }
        setTimeout(() => { justDraggedNode.current = false; }, 100);
      } else {
        dragStartPositions.current = null;
      }
      nodeDrag.current = null;
    }
    groupDragOrigins.current = null;
    pendingGroupMove.current = null;
    if (marqueeRef.current) {
      const { x1, y1, x2, y2 } = marqueeRef.current;
      const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
      const minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
      setMultiSelected((prev) => {
        const next = new Set(prev);
        positionedNodes.forEach((node) => {
          if (node.x < maxX && node.x + 226 > minX && node.y < maxY && node.y + 96 > minY) {
            next.add(node.id);
          }
        });
        return next;
      });
      marqueeRef.current = null;
      setMarquee(null);
    }
  };
  return <section className="canvas-shell">
    <div className="canvas-toolbar">
      <div className="canvas-history-actions">
        <button className="history-button" onClick={handleUndo} disabled={undoStack.length === 0} title="Undo node move (Ctrl+Z / Cmd+Z)" aria-label="Undo node move"><span aria-hidden="true">↺</span> Undo</button>
        <button className="history-button" onClick={handleRedo} disabled={redoStack.length === 0} title="Redo node move (Ctrl+Y / Cmd+Shift+Z)" aria-label="Redo node move"><span aria-hidden="true">↻</span> Redo</button>
      </div>
      <div className="export-actions"><button className="export-button" onClick={() => setShowExportMenu((open) => !open)} aria-expanded={showExportMenu}>Export <b aria-hidden="true">⌄</b></button>{showExportMenu && <div className="export-menu" role="menu"><button role="menuitem" onClick={() => { setShowExportMenu(false); void exportLineage(positionedNodes, result.edges, maxX, maxY, 'svg'); }}>SVG</button><button role="menuitem" onClick={() => { setShowExportMenu(false); void exportLineage(positionedNodes, result.edges, maxX, maxY, 'png'); }}>PNG</button><button role="menuitem" onClick={() => { setShowExportMenu(false); void exportLineage(positionedNodes, result.edges, maxX, maxY, 'jpg'); }}>JPG</button></div>}</div>
    </div>
    <div className="canvas" onWheel={zoomWithWheel} onMouseDown={startDrag} onMouseMove={moveDrag} onMouseUp={endDrag} onMouseLeave={endDrag} onTouchStart={(event) => { const touch = event.touches[0]; if (touch && !(event.target as HTMLElement).closest('.flow-node,button')) { drag.current = { x: touch.clientX, y: touch.clientY, ox: viewportRef.current.offset.x, oy: viewportRef.current.offset.y, moved: false }; } }} onTouchMove={(event) => { const touch = event.touches[0]; if (touch && drag.current) { if (!drag.current.moved && Math.hypot(touch.clientX - drag.current.x, touch.clientY - drag.current.y) > 3) drag.current.moved = true; scheduleViewport({ ...viewportRef.current, offset: { x: drag.current.ox + touch.clientX - drag.current.x, y: drag.current.oy + touch.clientY - drag.current.y } }); } }} onTouchEnd={endDrag}>
      <div className="canvas-grid" />
      {showLegend && <aside className="legend-popover">
        <div className="legend-popover-head"><strong>Graph legend</strong><button onClick={() => setShowLegend(false)} aria-label="Close legend">×</button></div>
         <div className="legend-section"><span className="legend-label">NODES</span><div><span><i className="dot source" />Source</span><span><i className="dot model" />dbt model</span><span><i className="dot cte" />CTE</span><span><i className="dot recursive" />Recursive CTE</span><span><i className="dot subquery" />Subquery</span></div></div>
         <div className="legend-section"><span className="legend-label">RELATIONSHIPS</span><div><span><i className="line-sample line-from" />FROM</span><span><i className="line-sample line-filter" />FILTER SUBQUERY</span><span><i className="line-sample line-left" />LEFT JOIN</span><span><i className="line-sample line-inner" />INNER JOIN</span><span><i className="line-sample line-cross" />CROSS JOIN</span><span><i className="line-sample line-recursive" />RECURSIVE</span></div></div>
       </aside>}
       <div className="graph" style={{ width: maxX, height: maxY, transform: `translate(${viewport.offset.x}px, ${viewport.offset.y}px) scale(${viewport.zoom})` }}>
         <svg className="edges" width={maxX} height={maxY} aria-hidden="true"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker><marker id="arrow-recursive" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#cf7b3a" /></marker></defs>
           {result.edges.map((edge) => { const from = map.get(edge.from), to = map.get(edge.to); if (!from || !to) return null; const isActive = selected === edge.from || selected === edge.to || hoveredEdge === edge.id || multiSelected.has(edge.from) || multiSelected.has(edge.to); if (edge.kind === 'recursive') { const cy = from.y; return <path key={edge.id} onMouseEnter={() => setHoveredEdge(edge.id)} onMouseLeave={() => setHoveredEdge((current) => current === edge.id ? null : current)} className={`edge edge-recursive ${isActive ? 'is-active' : ''} ${matches(edge.from) ? '' : 'edge-muted'}`} d={`M ${from.x + 180} ${cy} C ${from.x + 200} ${cy - 52}, ${from.x + 26} ${cy - 52}, ${from.x + 46} ${cy}`} markerEnd="url(#arrow-recursive)" />; } const x1 = from.x + 226, y1 = from.y + 54, x2 = to.x, y2 = to.y + 54, bend = Math.max(60, (x2 - x1) * .5); return <path key={edge.id} onMouseEnter={() => setHoveredEdge(edge.id)} onMouseLeave={() => setHoveredEdge((current) => current === edge.id ? null : current)} className={`edge edge-${edge.kind} ${isActive ? 'is-active' : ''} ${matches(edge.from) && matches(edge.to) ? '' : 'edge-muted'}`} d={`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`} markerEnd="url(#arrow)" />; })}
         </svg>
        {marquee && <div className="marquee-selection" style={{ left: Math.min(marquee.x1, marquee.x2), top: Math.min(marquee.y1, marquee.y2), width: Math.abs(marquee.x2 - marquee.x1), height: Math.abs(marquee.y2 - marquee.y1) }} />}
        {positionedNodes.map((node) => { const incoming = incomingByNode.get(node.id) || [], joinCount = incoming.reduce((count, edge) => count + Number(!['from', 'filter', 'recursive'].includes(edge.kind)), 0), columnHint = node.columns ? `${node.columns} columns` : node.kind === 'source' ? 'Source relation' : node.kind === 'subquery' ? 'Nested SELECT' : 'Referenced model'; return <button key={node.id} className={`flow-node kind-${node.kind} ${node.isRecursive ? 'is-recursive' : ''} ${selected === node.id ? 'is-selected' : ''} ${multiSelected.has(node.id) ? 'is-multi-selected' : ''} ${matches(node.id) ? '' : 'is-muted'}`} style={{ left: node.x, top: node.y }} onMouseDown={(event) => startNodeDrag(event, node)} onClick={(event) => { if (justDraggedNode.current) { justDraggedNode.current = false; return; } if (event.metaKey || event.ctrlKey) { if (selected) onSelect(''); setMultiSelected((prev) => { const next = new Set(prev); if (next.has(node.id)) next.delete(node.id); else next.add(node.id); return next; }); } else { setMultiSelected(new Set([node.id])); onSelect(node.id); } }}><span className="node-top"><i className={`node-icon ${node.isRecursive ? 'recursive' : node.kind}`}>{node.isRecursive ? '↻' : node.kind === 'output' ? '✓' : node.kind === 'cte' ? 'C' : node.kind === 'subquery' ? 'S' : '▦'}</i><span>{kindLabel[node.kind]}</span></span><strong title={node.label}>{node.label}</strong><span className="node-meta">{columnHint}{joinCount > 0 && <em>{joinCount} joins</em>}</span>{node.joinFields.length > 0 && <span className="node-join-fields" title={node.joinFields.join(' · ')}>⋈ {node.joinFields.slice(0, 2).join(' · ')}{node.joinFields.length > 2 ? ` +${node.joinFields.length - 2}` : ''}</span>}<i className="port port-in" /><i className="port port-out" /></button>; })}
      </div>
      <div className="zoom-controls"><button onClick={() => scheduleViewport({ ...viewportRef.current, zoom: Math.min(1.3, viewportRef.current.zoom + .1) })} aria-label="Zoom in">+</button><span>{Math.round(viewport.zoom * 100)}%</span><button onClick={() => scheduleViewport({ ...viewportRef.current, zoom: Math.max(.45, viewportRef.current.zoom - .1) })} aria-label="Zoom out">−</button><button onClick={() => { if (Object.keys(nodePositionsRef.current).length > 0) { setUndoStack((prev) => [...prev.slice(-30), { ...nodePositionsRef.current }]); setRedoStack([]); } setNodePositions({}); scheduleViewport({ zoom: defaultZoom, offset: { x: 18, y: 6 } }); }} aria-label="Reset view">⌖</button></div>
      <button className={`legend-corner-button ${showLegend ? 'active' : ''}`} onClick={() => setShowLegend((open) => !open)} aria-expanded={showLegend} aria-label="Toggle graph legend">Legend <span>{showLegend ? '×' : '?'}</span></button>
    </div>
  </section>;
});

const UpstreamDependencies = memo(function UpstreamDependencies({ edges, nodes, onSelect }: { edges: FlowEdge[]; nodes: FlowNode[]; onSelect: (id: string) => void }) {
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const nonRecursiveEdges = useMemo(() => edges.filter((e) => e.kind !== 'recursive'), [edges]);
  return <section className="inspect-section upstream-section">
    <div className="section-title"><h3>UPSTREAM COLUMNS</h3><span>{nonRecursiveEdges.length}</span></div>
    <div className="dependency-list">
      {nonRecursiveEdges.length ? nonRecursiveEdges.map((edge) => {
        const node = nodeById.get(edge.from);
        if (!node) return null;
        return <div className="dependency-card" key={edge.id}>
          <button onClick={() => onSelect(edge.from)}><i className={`mini-icon ${node.isRecursive ? 'recursive' : node.kind}`}>↳</i><span><strong>{node.label}</strong><small>{edge.kind === 'from' ? 'Direct source' : edge.kind === 'filter' ? 'Filter subquery' : `${edge.kind.toUpperCase()} JOIN`}</small>{edge.joinColumns?.length ? <em className="dependency-join-fields">⋈ {edge.joinColumns.join(' · ')}</em> : null}</span><b>›</b></button>
          {node.fields.length ? <div className="field-list">{node.fields.slice(0, 8).map((field) => <div key={`${node.id}-${field.name}`}><code>{field.name}</code><span className={field.inferred ? '' : 'unknown'}>{field.type}</span></div>)}{node.fields.length > 8 && <small>+{node.fields.length - 8} more columns</small>}</div> : <p className="field-empty">Schema information is not available in this SQL.</p>}
        </div>;
      }) : <p className="empty-state">This is an origin node.</p>}
    </div>
    <p className="type-note">Types are inferred from SQL expressions; <b>UNKNOWN</b> requires a schema or dbt manifest.</p>
  </section>;
});

const SelectedOutputColumns = memo(function SelectedOutputColumns({ node }: { node: FlowNode }) {
  if (!node.fields.length) return null;
  const isRoot = node.kind === 'source' || node.kind === 'model';
  const isOutput = node.kind === 'output';
  return <section className="inspect-section selected-fields-section">
    <div className="section-title"><h3>{isRoot ? 'REFERENCED COLUMNS' : isOutput ? 'FINAL OUTPUT COLUMNS' : `${node.kind === 'cte' ? 'CTE' : 'SUBQUERY'} OUTPUT COLUMNS`}</h3><span>{node.fields.length}</span></div>
    <div className="field-list selected-field-list">{node.fields.map((field) => <div key={field.name}><code>{field.name}</code><span className={field.inferred ? '' : 'unknown'}>{field.type}</span></div>)}</div>
    <p className="type-note">{isRoot ? 'Columns referenced from this relation in the SQL.' : isOutput ? 'Columns returned by the final SELECT statement.' : `Columns produced by this ${node.kind === 'cte' ? 'CTE' : 'subquery'} SELECT statement.`}</p>
  </section>;
});

function ProductGuide({ activeSection, onClose }: { activeSection: string | null; onClose: () => void }) {
  const [activeTab, setActiveTab] = useState('overview');
  
  useEffect(() => {
    if (activeSection) {
      if (activeSection === 'overview') setActiveTab('overview');
      else if (activeSection === 'features') setActiveTab('features');
      else if (activeSection === 'workflow') setActiveTab('workflow');
    }
  }, [activeSection]);

  const open = activeSection !== null;

  return <>
    {open && <button className="guide-backdrop" onClick={onClose} aria-label="Close QLineage guide" />}
    <aside className={`product-guide ${open ? 'is-open' : ''}`} aria-hidden={!open} aria-labelledby="guide-title">
      <div className="guide-header">
        <div>
          <span className="eyebrow">
            {activeSection === 'overview' ? 'QLINEAGE GUIDE' : activeSection === 'features' ? 'CORE FEATURES' : 'HOW IT WORKS'}
          </span>
          <h2 id="guide-title">
            {activeSection === 'overview' ? 'Understand complex SQL with visual lineage' : 
             activeSection === 'features' ? 'Explore queries, tables, and dependencies' : 
             'Turn nested queries into readable graphs'}
          </h2>
        </div>
        <button className="sidebar-icon-button" onClick={onClose} aria-label="Close QLineage guide"><span aria-hidden="true">×</span></button>
      </div>
      <nav className="guide-nav" aria-label="QLineage guide sections">
        {activeSection === 'overview' && (
          <button className={activeTab === 'overview' ? 'is-active' : ''} onClick={() => setActiveTab('overview')}>Product introduction</button>
        )}
        {activeSection === 'features' && (
          <>
            <button className={activeTab === 'features' ? 'is-active' : ''} onClick={() => setActiveTab('features')}>Lineage capabilities</button>
            <button className={activeTab === 'use-cases' ? 'is-active' : ''} onClick={() => setActiveTab('use-cases')}>Practical use cases</button>
            <button className={activeTab === 'sql-support' ? 'is-active' : ''} onClick={() => setActiveTab('sql-support')}>Supported SQL patterns</button>
          </>
        )}
        {activeSection === 'workflow' && (
          <>
            <button className={activeTab === 'workflow' ? 'is-active' : ''} onClick={() => setActiveTab('workflow')}>Visualization workflow</button>
            <button className={activeTab === 'privacy' ? 'is-active' : ''} onClick={() => setActiveTab('privacy')}>Privacy & Limitations</button>
            <button className={activeTab === 'faq' ? 'is-active' : ''} onClick={() => setActiveTab('faq')}>Common questions</button>
            <button className={activeTab === 'resources' ? 'is-active' : ''} onClick={() => setActiveTab('resources')}>Learning resources</button>
          </>
        )}
      </nav>
      <div className="guide-content">
        {activeTab === 'overview' && (
          <section id="overview">
            <h3>SQL lineage workspace</h3>
            <p>QLineage is a visual workspace designed for data teams to understand complex SQL queries before modifying them. Instead of reading thousands of lines of SQL, you can:</p>
            <ul className="guide-features-list">
              <li><strong>Visualize logic:</strong> Turn nested queries, CTEs, and joins into an interactive graph.</li>
              <li><strong>Trace dependencies:</strong> See exactly where a column comes from and where it goes.</li>
              <li><strong>Debug faster:</strong> Quickly spot unexpected joins, missing filters, or circular dependencies.</li>
            </ul>
            <p>Perfect for code reviews, incident investigations, and onboarding new team members.</p>
          </section>
        )}
        {activeTab === 'features' && (
          <section id="features">
            <h3>Explore dependencies and columns</h3>
            <p>QLineage maps out every stage of your query into interactive nodes:</p>
            <div className="feature-grid">
              <div className="feature-card">
                <span className="feature-icon">🔍</span>
                <strong>Deep Inspection</strong>
                <span>Select any node to view its referenced columns, upstream inputs, and downstream consumers.</span>
              </div>
              <div className="feature-card">
                <span className="feature-icon">🔗</span>
                <strong>Join Analysis</strong>
                <span>Review exact join conditions and connected keys between datasets.</span>
              </div>
              <div className="feature-card">
                <span className="feature-icon">🧩</span>
                <strong>Dialect Support</strong>
                <span>Recognizes CTEs, subqueries, and dbt models across Snowflake, BigQuery, Redshift, and PostgreSQL.</span>
              </div>
            </div>
          </section>
        )}
        {activeTab === 'use-cases' && (
          <section id="use-cases">
            <h3>Use lineage during everyday data work</h3>
            <p>Lineage is useful whenever a small SQL change might affect a larger reporting chain. Before renaming a field, review its downstream consumers and the joins that carry it into the final output. During an incident, begin with the incorrect metric and work upstream to identify the source or transformation most likely to explain the result. Migration teams can compare the visible dependency chain with their warehouse inventory before moving models between platforms. Reviewers can also use an exported graph beside a pull request, giving everyone a shared picture of the proposed logic instead of asking each person to reconstruct the query mentally.</p>
          </section>
        )}
        {activeTab === 'sql-support' && (
          <section id="sql-support">
            <h3>Understand supported SQL patterns</h3>
            <p>QLineage focuses on structural analysis rather than executing statements. It recognizes common SELECT queries, table references, aliases, nested subqueries, common table expressions, recursive CTEs, joins, filters, projections, and dbt-style model or source references. The visualizer is designed to be helpful across popular analytics dialects, although exact vendor syntax can vary. A parsed graph describes relationships found in the submitted text; it does not contact Snowflake, BigQuery, Redshift, Databricks, PostgreSQL, or another warehouse to retrieve metadata. When column types depend on a database schema, the inspector reports that uncertainty rather than presenting a guessed type as authoritative.</p>
          </section>
        )}
        {activeTab === 'workflow' && (
          <section id="workflow">
            <h3>From SQL text to a readable graph</h3>
            <ol className="workflow-steps">
              <li>
                <strong>1. Input your SQL</strong>
                <span>Paste your query or upload a .sql file into the left editor panel.</span>
              </li>
              <li>
                <strong>2. Visualize</strong>
                <span>Click the "Visualize" button or press <code>Cmd/Ctrl + Enter</code> to generate the dependency graph.</span>
              </li>
              <li>
                <strong>3. Explore & Organize</strong>
                <span>Pan and zoom around the canvas. Drag nodes (or <code>Ctrl+Click</code> multiple nodes) to organize the layout.</span>
              </li>
              <li>
                <strong>4. Export & Share</strong>
                <span>Export the graph as an SVG, PNG, or JPG for documentation and code reviews.</span>
              </li>
            </ol>
          </section>
        )}
        {activeTab === 'privacy' && (
          <>
            <section id="privacy">
              <h3>Review queries without a database connection</h3>
              <p>The workspace analyzes pasted and imported SQL directly in the browser. It does not require database credentials, open a connection to a production warehouse, or execute the query against live data. Importing a file reads its text so the visualizer can build the graph; the original file remains under the control of the browser session. This makes QLineage suitable for exploring query structure when direct warehouse access is unnecessary or inappropriate. Teams should still follow their own security policies: remove secrets, personal data, and sensitive literal values before sharing screenshots or exported diagrams with people who should not see the original logic.</p>
            </section>
            <section id="limitations">
              <h3>Know when to verify the result</h3>
              <p>A lineage graph is an aid for understanding code, not a replacement for a warehouse compiler, query plan, schema catalog, or production test. Dynamically generated SQL, stored procedures, macros with runtime branches, temporary objects, unusual vendor extensions, and references resolved outside the submitted text may not be fully represented. Inferred columns can also be incomplete when a query uses a wildcard or depends on metadata that is not present. Use the graph to locate important relationships, then confirm high-risk changes with the database engine, dbt manifest, catalog, automated tests, and code owners responsible for the affected models.</p>
            </section>
          </>
        )}
        {activeTab === 'faq' && (
          <section id="faq">
            <h3>Common questions about QLineage</h3>
            <p>You do not need an account or database connection to inspect a query in the workspace. Start with a complete SELECT statement for the clearest graph, although individual CTE chains and partial analytical queries can still be useful. If the result is empty, check the validation message and confirm that the input contains a recognizable source and projection. If a node appears incomplete, inspect its SQL preview and remember that schema-dependent fields may require external metadata. Use the search box to locate a relation in a large graph, the inspector to review its inputs, and the export menu when you need a durable visual for documentation or discussion.</p>
          </section>
        )}
        {activeTab === 'resources' && (
          <section id="resources">
            <h3>Learn the SQL patterns behind the graph</h3>
            <p>For deeper context, read the official <a href="https://docs.getdbt.com/docs/build/sql-models" target="_blank" rel="noreferrer">dbt guide to SQL models</a> or the <a href="https://www.postgresql.org/docs/current/queries-with.html" target="_blank" rel="noreferrer">PostgreSQL guide to WITH queries</a>. These references explain two of the core patterns represented in a lineage graph. QLineage complements those resources by showing how the pieces of a specific query connect, helping reviewers identify unexpected dependencies, risky joins, and transformation stages that deserve closer testing.</p>
          </section>
        )}
      </div>
    </aside>
  </>;
}

export default function Home() {
  const [sql, setSql] = useState(''), [parsedSql, setParsedSql] = useState(''), [selected, setSelected] = useState('');
  const [visualizeCount, setVisualizeCount] = useState(0);
  const [multiSelected, setMultiSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [showEditor, setShowEditor] = useState(true);
  const [showInspector, setShowInspector] = useState(false);
  const [guideTab, setGuideTab] = useState<string | null>(null);
  const [darkMode, setDarkMode] = useState(false);
  const [leftWidth, setLeftWidth] = useState(388);
  const [rightWidth, setRightWidth] = useState(306);
  const [resizing, setResizing] = useState<'left' | 'right' | null>(null);
  const editorExtensions = useMemo(
    () => darkMode
      ? [...sqlEditorExtensions, sqlEditorDarkTheme, syntaxHighlighting(sqlEditorDarkHighlight)]
      : sqlEditorExtensions,
    [darkMode],
  );
  const result = useMemo(() => parseSql(parsedSql), [parsedSql]);
  const selectedNode = useMemo(() => result.nodes.find((node) => node.id === selected), [result.nodes, selected]);
  const groupNodes = useMemo(() => Array.from(multiSelected).map(id => result.nodes.find(n => n.id === id)).filter(Boolean) as FlowNode[], [multiSelected, result.nodes]);
  const { incoming, outgoing } = useMemo(() => ({ incoming: result.edges.filter((edge) => edge.to === selectedNode?.id), outgoing: result.edges.filter((edge) => edge.from === selectedNode?.id) }), [result.edges, selectedNode?.id]);
  const handleSelectNode = useCallback((id: string) => {
    setSelected(id);
  }, []);
  useEffect(() => {
    if (selected || multiSelected.size > 0) setShowInspector(true);
    else setShowInspector(false);
  }, [selected, multiSelected.size]);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const savedTheme = window.localStorage.getItem('qlineage-theme');
      setDarkMode(savedTheme ? savedTheme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches);
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    const compactLayout = window.matchMedia('(max-width: 860px)');
    const tabletLayout = window.matchMedia('(max-width: 1024px)');
    const closePanelsOnCompactLayout = () => {
      if (compactLayout.matches) {
        setShowEditor(false);
        setShowInspector(false);
      }
      if (tabletLayout.matches) {
        setLeftWidth(Math.min(320, window.innerWidth * 0.38));
        setRightWidth(Math.min(280, window.innerWidth * 0.32));
      }
    };
    closePanelsOnCompactLayout();
    compactLayout.addEventListener('change', closePanelsOnCompactLayout);
    tabletLayout.addEventListener('change', closePanelsOnCompactLayout);
    return () => {
      compactLayout.removeEventListener('change', closePanelsOnCompactLayout);
      tabletLayout.removeEventListener('change', closePanelsOnCompactLayout);
    };
  }, []);
  const toggleDarkMode = () => setDarkMode((current) => {
    window.localStorage.setItem('qlineage-theme', current ? 'light' : 'dark');
    return !current;
  });
  const openGuide = (tab: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    setGuideTab(tab);
  };
  const shareWorkspace = async () => {
    const shareData = { title: 'QLineage SQL Lineage Visualizer', text: 'Map SQL, CTE, dbt, join, and column dependencies with QLineage.', url: window.location.href };
    try {
      if (navigator.share) await navigator.share(shareData);
      else {
        await navigator.clipboard.writeText(window.location.href);
        setNotice('Share link copied');
        setTimeout(() => setNotice(''), 2400);
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setNotice('Unable to share this page');
      setTimeout(() => setNotice(''), 2400);
    }
  };
  const visualize = useCallback(() => { const errors = validateSql(sql); setValidationErrors(errors); if (errors.length) { setNotice('Fix the SQL errors before visualizing'); return; } setParsedSql(sql); setVisualizeCount((c) => c + 1); setSelected('FINAL OUTPUT'); if (window.matchMedia('(max-width: 860px)').matches) setShowEditor(false); setShowInspector(true); setNotice('Lineage rebuilt'); }, [sql]);
  useEffect(() => {
  const handleShortcut = (event: KeyboardEvent) => {
    if (event.isComposing || (!event.metaKey && !event.ctrlKey) || event.key !== 'Enter') return;
    event.preventDefault();
    event.stopPropagation();
    visualize();
  };
    window.addEventListener('keydown', handleShortcut, true);
    return () => window.removeEventListener('keydown', handleShortcut, true);
  }, [visualize]);
  const upload = async (event: ChangeEvent<HTMLInputElement>) => { const file = event.target.files?.[0]; if (!file) return; const text = await file.text(); setSql(text); const errors = validateSql(text); setValidationErrors(errors); if (!errors.length) { setParsedSql(text); setVisualizeCount((c) => c + 1); setSelected('FINAL OUTPUT'); setShowInspector(true); } setNotice(errors.length ? `${file.name}: SQL needs attention` : `${file.name} loaded`); setTimeout(() => setNotice(''), 2400); };
  const resizeSidebar = (event: ReactMouseEvent<HTMLDivElement>) => { if (!resizing) return; if (resizing === 'left') setLeftWidth(Math.max(260, Math.min(620, event.clientX))); else setRightWidth(Math.max(260, Math.min(520, window.innerWidth - event.clientX))); };
  return <main id="workspace" className={`app-shell ${darkMode ? 'theme-dark' : ''}`}>
    <header className="topbar"><a className="brand" href="#workspace" aria-label="Return to the QLineage workspace"><span className="brand-mark"><i /><i /><i /></span><strong>QLineage</strong></a><nav className="main-nav" aria-label="Product information"><a href="#overview" onClick={openGuide('overview')}>Overview</a><a href="#features" onClick={openGuide('features')}>Features</a><a href="#workflow" onClick={openGuide('workflow')}>How it works</a></nav><div className="header-actions"><label className="search"><span>⌕</span><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a node…" aria-label="Find a lineage node" /></label><button className="theme-toggle" onClick={shareWorkspace} aria-label="Share QLineage" title="Share QLineage"><span aria-hidden="true">↗</span></button><button className="theme-toggle" onClick={toggleDarkMode} aria-label={darkMode ? 'Use light mode' : 'Use dark mode'} title={darkMode ? 'Light mode' : 'Dark mode'} aria-pressed={darkMode}><span aria-hidden="true">{darkMode ? '☀' : '☾'}</span></button></div></header>
    <div className={`workspace ${showEditor ? '' : 'editor-hidden'} ${showInspector ? '' : 'inspector-hidden'} ${resizing ? 'is-resizing' : ''}`} style={{ gridTemplateColumns: `${showEditor ? leftWidth : 0}px minmax(0, 1fr) ${showInspector ? rightWidth : 0}px` }} onMouseMove={resizeSidebar} onMouseUp={() => setResizing(null)} onMouseLeave={() => setResizing(null)}>
      <aside className="editor-panel"><div className="panel-head"><div><span className="eyebrow">QUERY INPUT</span><h1>SQL Lineage Workspace</h1></div><button className="sidebar-icon-button" onClick={() => setShowEditor(false)} aria-label="Hide SQL editor" title="Hide SQL editor"><span aria-hidden="true">⇤</span></button></div><div className="code-wrap"><CodeMirror value={sql} width="100%" height="100%" extensions={editorExtensions} basicSetup={{ lineNumbers: true, highlightActiveLine: true, bracketMatching: true, closeBrackets: true, autocompletion: true, foldGutter: true }} onChange={(value) => { setSql(value); if (validationErrors.length) setValidationErrors([]); }} /></div>{validationErrors.length > 0 && <div className="validation-errors" role="alert"><strong>Invalid SQL</strong>{validationErrors.map((error) => <p key={error}>• {error}</p>)}</div>}<div className="editor-footer"><label className="upload-button">Import Query<input type="file" accept=".sql" onChange={upload} /></label><button className={`run-button ${validationErrors.length ? 'has-errors' : ''}`} onClick={visualize} title="Visualize (Cmd/Ctrl + Enter)" aria-keyshortcuts="Meta+Enter Control+Enter">Visualize</button></div></aside>
      {showEditor && <div className="sidebar-resizer left" style={{ left: leftWidth - 3 }} onMouseDown={() => setResizing('left')} role="separator" aria-label="Resize SQL editor" />}
      {!showEditor && <button className="open-editor sidebar-edge-icon" onClick={() => { setShowEditor(true); if (window.matchMedia('(max-width: 860px)').matches) setShowInspector(false); }} aria-label="Show SQL editor" title="Show SQL editor"><span aria-hidden="true">⇥</span></button>}
      <Canvas result={result} selected={selectedNode?.id || ''} onSelect={handleSelectNode} multiSelected={multiSelected} setMultiSelected={setMultiSelected} visualizeCount={visualizeCount} query={query} />
      {showInspector && <div className="sidebar-resizer right" style={{ right: rightWidth - 3 }} onMouseDown={() => setResizing('right')} role="separator" aria-label="Resize inspector" />}
      {!showInspector && <button className="open-inspector sidebar-edge-icon" onClick={() => { setShowInspector(true); if (window.matchMedia('(max-width: 860px)').matches) setShowEditor(false); }} aria-label="Show inspector" title="Show inspector"><span aria-hidden="true">⇤</span></button>}
      {showInspector && <aside className="inspector-panel">
        {selectedNode ? (
          <>
            <div className="inspector-head"><div><span className={`type-chip ${selectedNode.isRecursive ? 'recursive' : selectedNode.kind}`}>{selectedNode.isRecursive ? '↻ RECURSIVE CTE' : kindLabel[selectedNode.kind]}</span><h2>{breakableIdentifier(selectedNode.label)}</h2></div><div className="inspector-actions"><button className="sidebar-icon-button" onClick={() => { handleSelectNode(''); setMultiSelected(new Set()); }} aria-label="Hide inspector" title="Hide inspector"><span aria-hidden="true">⇥</span></button></div></div>
            <div className={`health-card ${selectedNode.isRecursive ? 'health-recursive' : ''}`}><span className="health-icon">{selectedNode.isRecursive ? '↻' : '✓'}</span><div><strong>{selectedNode.isRecursive ? 'Recursive CTE detected' : 'Parsed successfully'}</strong><small>{selectedNode.isRecursive ? 'This CTE references itself via UNION ALL' : 'No circular dependencies found'}</small></div></div><SelectedOutputColumns node={selectedNode} />
            <section className="inspect-section"><div className="section-title"><h3>OVERVIEW</h3></div><dl><div><dt>Type</dt><dd className={selectedNode.isRecursive ? 'recursive-type-value' : ''}>{selectedNode.isRecursive ? 'Recursive CTE' : kindLabel[selectedNode.kind]}</dd></div><div><dt>Columns</dt><dd>{selectedNode.columns || '—'}</dd></div><div><dt>Upstream</dt><dd>{incoming.filter(e => e.kind !== 'recursive').length}</dd></div><div><dt>Downstream</dt><dd>{outgoing.length}</dd></div>{selectedNode.isRecursive && <div><dt>Pattern</dt><dd className="recursive-type-value">Anchor + Recursive</dd></div>}</dl></section>
            <UpstreamDependencies edges={incoming} nodes={result.nodes} onSelect={(id) => { handleSelectNode(id); setMultiSelected(new Set([id])); }} />
            {incoming.some((edge) => edge.condition) && <section className="inspect-section join-section"><div className="section-title"><h3>JOIN CONDITIONS</h3><span>{incoming.filter((edge) => edge.condition).length}</span></div>{incoming.filter((edge) => edge.condition).slice(0, 3).map((edge) => <div className="join-code" key={edge.id}><span>{edge.kind} join</span>{edge.joinColumns?.length ? <div className="join-columns">{edge.joinColumns.map((column) => <b key={column}>⋈ {column}</b>)}</div> : null}<code>{edge.condition}</code></div>)}</section>}
            {selectedNode.sql && <section className="inspect-section sql-preview"><div className="section-title"><h3>SQL PREVIEW</h3><button onClick={() => navigator.clipboard?.writeText(selectedNode.sql)}>Copy</button></div><pre tabIndex={0}>{selectedNode.sql}</pre></section>}
          </>
        ) : multiSelected.size > 0 ? (
          <>
            <div className="inspector-head">
              <div><span className="type-chip group">GROUP SELECTION</span><h2>{multiSelected.size} nodes selected</h2></div>
              <div className="inspector-actions"><button className="sidebar-icon-button" onClick={() => setMultiSelected(new Set())} aria-label="Hide inspector" title="Hide inspector"><span aria-hidden="true">⇥</span></button></div>
            </div>
            <section className="inspect-section upstream-section">
              <div className="dependency-list" style={{ marginTop: '16px' }}>
                {groupNodes.map((node) => (
                  <div className="dependency-card" key={node.id}>
                    <button onClick={() => { setMultiSelected(new Set([node.id])); handleSelectNode(node.id); }}>
                      <i className={`mini-icon ${node.kind}`}>↳</i>
                      <span><strong>{node.label}</strong><small>{kindLabel[node.kind]}</small></span>
                      <b>›</b>
                    </button>
                    {node.fields.length ? (
                      <div className="field-list">
                        {node.fields.slice(0, 8).map((field) => (
                          <div key={`${node.id}-${field.name}`}><code>{field.name}</code><span className={field.inferred ? '' : 'unknown'}>{field.type}</span></div>
                        ))}
                        {node.fields.length > 8 && <small>+{node.fields.length - 8} more columns</small>}
                      </div>
                    ) : <p className="field-empty">Schema information is not available.</p>}
                  </div>
                ))}
              </div>
            </section>
          </>
        ) : (
          <div className="inspector-head"><div><span className="type-chip">NODE</span><h2>No node</h2></div><div className="inspector-actions"><button className="sidebar-icon-button" onClick={() => setShowInspector(false)}><span aria-hidden="true">⇥</span></button></div></div>
        )}
        <footer className="inspector-footer"><span><i />{result.cteCount} CTEs</span>{result.recursiveCount > 0 && <span><i className="recursive" />{result.recursiveCount} recursive</span>}<span><i />{result.joinCount} joins</span><span><i />{result.nodes.filter((n) => n.kind === 'source' || n.kind === 'model').length} sources</span></footer>
      </aside>}
    </div><ProductGuide activeSection={guideTab} onClose={() => setGuideTab(null)} />{notice && <div className="toast"><span>✓</span>{notice}</div>}
  </main>;
}
