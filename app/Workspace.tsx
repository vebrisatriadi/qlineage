'use client';

import { ChangeEvent, MouseEvent as ReactMouseEvent, WheelEvent as ReactWheelEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SqlEditor } from './components/SqlEditor';
import type { SqlJumpRequest } from './components/SqlEditor';
import { CatalogDialog } from './components/CatalogDialog';
import { catalogSchema, effectiveSchema } from './lib/schema-catalog';
import type { SqlRange } from './lib/schema-impact';
import { VersionHistory } from './components/VersionHistory';
import type { ComparisonPair } from './components/VersionHistory';
import { SqlComparison } from './components/SqlComparison';
import { NodeSearch } from './components/NodeSearch';
import { ColumnInspector } from './components/ColumnInspector';
import { QueryDialog, SchemaDialog } from './components/WorkspaceTools';
import { getImpactSourceColumns, resolutionSummary, traceColumn, traceColumnImpact } from './lib/column-lineage';
import { exampleSql } from './lib/example-sql';
import type { ColumnImpact, ColumnLineage } from './lib/column-lineage';
import { frameGraph, traceDependencies } from './lib/graph';
import type { GraphBounds } from './lib/graph';
import { applyRelationSchema } from './lib/relation-schema';
import type { RelationSchema } from './lib/relation-schema';
import { defaultSqlDialect, isSqlDialect, sqlDialectLabels } from './lib/sql-dialect';
import type { SqlDialect } from './lib/sql-dialect';
import { findSelectStarWarnings } from './lib/sql-lint';
import { parseSql, validateSql } from './lib/sql-parser';
import { breakableIdentifier, kindLabel } from './lib/lineage-types';
import { downloadWorkspaceBackup, loadWorkspaceLibrary, manageWorkspaceQuery, parseCatalogBackup, parseHistoryBackup, queryHistory, parseWorkspaceSnapshot, saveWorkspace } from './lib/workspace-storage';
import type { FlowEdge, FlowNode, JoinKind, NodeKind, ParseResult } from './lib/lineage-types';
import type { GraphViewport, WorkspaceAction, WorkspaceLayout, WorkspaceLibrary, WorkspaceSnapshot } from './lib/workspace-storage';

const defaultZoom = 0.78;
const normalMinZoom = 0.4;
const maxZoom = 1.6;

function defaultViewport(width = Infinity): GraphViewport {
  const zoom = width <= 480 ? 0.55 : width <= 860 ? 0.65 : width <= 1024 ? 0.72 : defaultZoom;
  return { zoom, offset: { x: 18, y: 6 } };
}

function nodeBounds(node: HTMLElement): GraphBounds {
  return {
    left: node.offsetLeft,
    top: node.offsetTop,
    right: node.offsetLeft + node.offsetWidth,
    bottom: node.offsetTop + node.offsetHeight,
  };
}

function focusWorkspaceControl(id: string) {
  window.requestAnimationFrame(() => document.getElementById(id)?.focus({ preventScroll: true }));
}

type ViewportRequest = { kind: 'fit' } | { kind: 'center'; nodeId: string };
type WorkspaceDraft = Omit<WorkspaceSnapshot, 'savedAt'>;

function sameDraft(left: WorkspaceDraft | null, right: WorkspaceDraft) {
  return Boolean(left && left.sql === right.sql && left.parsedSql === right.parsedSql &&
    left.dialect === right.dialect && left.layout === right.layout && left.schema === right.schema && left.catalogId === right.catalogId);
}

type CanvasProps = {
  result: ParseResult;
  selected: string;
  onSelect: (id: string) => void;
  onInspect: (node: FlowNode, moveFocus: boolean) => void;
  multiSelected: Set<string>;
  setMultiSelected: React.Dispatch<React.SetStateAction<Set<string>>>;
  matchingIds: ReadonlySet<string> | null;
  initialLayout: WorkspaceLayout | null;
  viewportRequest: ViewportRequest | null;
  onLayoutChange: (layout: WorkspaceLayout) => void;
  onExportWorkspace: () => void;
  onShare: () => void;
  graphTools: React.ReactNode;
  darkMode: boolean;
  onToggleTheme: () => void;
  hasDraft: boolean;
  graphIsStale: boolean;
  onTryExample?: () => void;
  columnTrace: ColumnLineage | ColumnImpact | null;
  relationTrace: boolean;
  onClearTrace: () => void;
};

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
    return `<g transform="translate(${node.x} ${node.y})"><rect width="226" height="110" rx="8" fill="#ffffff" stroke="${node.isRecursive ? '#d49250' : '#d7ddd8'}"/><rect x="13" y="12" width="17" height="17" rx="4" fill="${iconColor}"/><text x="21.5" y="24.5" fill="#ffffff" font-family="ui-monospace,monospace" font-size="10" font-weight="700" text-anchor="middle">${node.isRecursive ? '↻' : ''}</text><text x="37" y="24" fill="#87918b" font-family="Arial,sans-serif" font-size="8" font-weight="700" letter-spacing="1">${escapeXml((node.writeKind ?? kindLabel[node.kind]))}</text><text x="13" y="51" fill="#18221d" font-family="ui-monospace,monospace" font-size="13" font-weight="700">${escapeXml(label)}</text><text x="13" y="72" fill="#929a95" font-family="Arial,sans-serif" font-size="9">${escapeXml(meta)}</text>${joins ? `<rect x="13" y="82" width="196" height="18" rx="4" fill="#f2f7f3"/><text x="18" y="94" fill="#587263" font-family="ui-monospace,monospace" font-size="7" font-weight="700">${escapeXml(joins)}</text>` : ''}</g>`;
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

const Canvas = memo(function Canvas({
  result, selected, onSelect, onInspect, multiSelected, setMultiSelected, matchingIds,
  initialLayout, viewportRequest, onLayoutChange, onExportWorkspace, onShare, graphTools, darkMode, onToggleTheme, hasDraft, onTryExample,
  columnTrace, relationTrace, onClearTrace, graphIsStale,
}: CanvasProps) {
  const [viewport, setViewport] = useState(() =>
    initialLayout && initialLayout.viewport.zoom > 0 ? initialLayout.viewport : defaultViewport());
  const minimumZoom = useRef(Math.min(normalMinZoom, viewport.zoom));
  const canvasRef = useRef<HTMLDivElement>(null);
  const activeFraming = useRef<ViewportRequest | null>(null);
  const [showResolution, setShowResolution] = useState(false);
  const resolution = useMemo(() => showResolution ? resolutionSummary(result) : null, [showResolution, result]);
  const [showLegend, setShowLegend] = useState(false);
  const [showActions, setShowActions] = useState(false);
  const actionsButton = useRef<HTMLButtonElement>(null);
  const closeActions = () => {
    setShowActions(false);
    actionsButton.current?.focus();
  };
  const closeLegend = () => {
    setShowLegend(false);
    actionsButton.current?.focus();
  };
  const [hoveredEdge, setHoveredEdge] = useState<string | null>(null);
  const [nodePositions, setNodePositions] = useState<Record<string, { x: number; y: number }>>(() => initialLayout?.nodePositions || {});
  const nodePositionsRef = useRef(nodePositions);
  useEffect(() => {
    nodePositionsRef.current = nodePositions;
  }, [nodePositions]);
  useEffect(() => {
    if (initialLayout || viewportRequest) return;
    const frame = window.requestAnimationFrame(() => setViewport(defaultViewport(window.innerWidth)));
    return () => window.cancelAnimationFrame(frame);
  }, [initialLayout, viewportRequest]);

  const [undoStack, setUndoStack] = useState<Record<string, { x: number; y: number }>[]>([]);
  const [redoStack, setRedoStack] = useState<Record<string, { x: number; y: number }>[]>([]);
  const dragStartPositions = useRef<Record<string, { x: number; y: number }> | null>(null);

  const drag = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);
  const nodeDrag = useRef<{ id: string; x: number; y: number; pointerX: number; pointerY: number } | null>(null);
  const justDraggedNode = useRef(false);
  const viewportRef = useRef(viewport);
  const viewportFrame = useRef<number | null>(null);
  const nodeFrame = useRef<number | null>(null);
  const pendingNodeMove = useRef<{ id: string; x: number; y: number } | null>(null);
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const marqueeRef = useRef<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const groupDragOrigins = useRef<Map<string, { x: number; y: number }> | null>(null);
  const pendingGroupMove = useRef<Record<string, { x: number; y: number }> | null>(null);
  useEffect(() => {
    viewportRef.current = viewport;
    onLayoutChange({ viewport, nodePositions });
  }, [nodePositions, onLayoutChange, viewport]);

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
  const positionedNodes = useMemo(() => result.nodes.map((node) => ({ ...node, ...(nodePositions[node.id] || {}) })), [result.nodes, nodePositions]);
  const map = useMemo(() => new Map(positionedNodes.map((node) => [node.id, node])), [positionedNodes]);
  const { maxX, maxY } = useMemo(() => positionedNodes.reduce((bounds, node) => ({ maxX: Math.max(bounds.maxX, node.x + 260), maxY: Math.max(bounds.maxY, node.y + 140) }), { maxX: 1100, maxY: 680 }), [positionedNodes]);
  const traceActive = !columnTrace && relationTrace && Boolean(selected);
  const tracingDownstream = Boolean(columnTrace && 'affected' in columnTrace);
  const { upstreamTrace, downstreamTrace, tracedNodes } = useMemo(() => {
    if (!traceActive) return { upstreamTrace: new Set<string>(), downstreamTrace: new Set<string>(), tracedNodes: new Set<string>() };
    const upstreamTrace = traceDependencies(result.edges, selected, 'upstream');
    const downstreamTrace = traceDependencies(result.edges, selected, 'downstream');
    return { upstreamTrace, downstreamTrace, tracedNodes: new Set([...upstreamTrace, ...downstreamTrace]) };
  }, [result.edges, selected, traceActive]);
  const matches = (id: string) => Boolean(columnTrace) || !matchingIds || matchingIds.has(id);
  const scheduleViewport = useCallback((next: GraphViewport) => {
    viewportRef.current = next;
    if (viewportFrame.current !== null) return;
    viewportFrame.current = requestAnimationFrame(() => {
      viewportFrame.current = null;
      setViewport(viewportRef.current);
    });
  }, []);
  const fitToView = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas?.clientWidth || !canvas.clientHeight) return;
    const nodes = canvas.querySelectorAll<HTMLElement>('.flow-node');
    if (!nodes.length) return;

    const bounds = nodeBounds(nodes[0]);
    nodes.forEach((element) => {
      const node = nodeBounds(element);
      bounds.left = Math.min(bounds.left, node.left);
      bounds.top = Math.min(bounds.top, node.top);
      bounds.right = Math.max(bounds.right, node.right);
      bounds.bottom = Math.max(bounds.bottom, node.bottom);
    });
    const edges = canvas.querySelector<SVGGElement>('.graph-edge-paths');
    if (edges?.childElementCount) {
      const { x, y, width, height } = edges.getBBox();
      bounds.left = Math.min(bounds.left, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.right = Math.max(bounds.right, x + width);
      bounds.bottom = Math.max(bounds.bottom, y + height);
    }

    const bottomInset = Math.min(48, canvas.clientHeight / 8);
    const next = frameGraph(bounds, canvas.clientWidth, canvas.clientHeight, 1, bottomInset);
    activeFraming.current = { kind: 'fit' };
    minimumZoom.current = Math.min(normalMinZoom, next.zoom);
    scheduleViewport(next);
  }, [scheduleViewport]);
  const centerNode = useCallback((nodeId: string) => {
    const canvas = canvasRef.current;
    if (!canvas?.clientWidth || !canvas.clientHeight) return;
    const node = canvas.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`);
    if (!node) return;

    const zoom = Math.min(maxZoom, Math.max(defaultZoom, viewportRef.current.zoom));
    activeFraming.current = { kind: 'center', nodeId };
    scheduleViewport(frameGraph(nodeBounds(node), canvas.clientWidth, canvas.clientHeight, zoom));
  }, [scheduleViewport]);
  useEffect(() => {
    if (viewportRequest?.kind === 'fit') fitToView();
    if (viewportRequest?.kind === 'center') centerNode(viewportRequest.nodeId);
  }, [viewportRequest, fitToView, centerNode]);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Side panel transitions also change the available canvas width.
    const observer = new ResizeObserver(() => {
      const request = activeFraming.current;
      if (request?.kind === 'fit') fitToView();
      if (request?.kind === 'center') centerNode(request.nodeId);
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [fitToView, centerNode]);

  const zoomAround = (multiplier: number, x: number, y: number) => {
    activeFraming.current = null;
    const current = viewportRef.current;
    const zoom = Math.max(minimumZoom.current, Math.min(maxZoom, current.zoom * multiplier));
    const scale = zoom / current.zoom;
    scheduleViewport({ zoom, offset: { x: x - (x - current.offset.x) * scale, y: y - (y - current.offset.y) * scale } });
  };
  const zoomAroundCenter = (multiplier: number) => {
    const canvas = canvasRef.current;
    if (canvas) zoomAround(multiplier, canvas.clientWidth / 2, canvas.clientHeight / 2);
  };
  useEffect(() => () => {
    if (viewportFrame.current !== null) cancelAnimationFrame(viewportFrame.current);
    if (nodeFrame.current !== null) cancelAnimationFrame(nodeFrame.current);
  }, []);
  const startDrag = (event: ReactMouseEvent<HTMLDivElement>) => {
    justDraggedNode.current = false;
    if ((event.target as HTMLElement).closest('.flow-node,button')) return;
    activeFraming.current = null;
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
    if (event.metaKey || event.ctrlKey) return;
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
        activeFraming.current = null;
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
    zoomAround(Math.exp(-event.deltaY * .0015), event.clientX - rect.left, event.clientY - rect.top);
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
  return <section className="canvas-shell" id="lineage-graph" tabIndex={-1} aria-label="SQL lineage graph">
    <div className="canvas-toolbar">
      <div className="canvas-tools">{graphTools}</div>
      <div className="canvas-toolbar-actions">
        <button type="button" className="history-button fit-button" onClick={fitToView} aria-label="Fit to view" disabled={!positionedNodes.length}>Fit</button>
        <div
          className="workspace-actions"
          onKeyDown={(event) => {
            if (showActions && event.key === 'Escape') closeActions();
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setShowActions(false);
          }}
        >
          <button ref={actionsButton} type="button" className="sidebar-icon-button" aria-label="More workspace actions" title="More workspace actions"
            onClick={() => setShowActions((open) => !open)} aria-expanded={showActions} aria-controls="workspace-actions">⋯</button>
          <div className="workspace-actions-panel" id="workspace-actions" hidden={!showActions}>
            {(undoStack.length > 0 || redoStack.length > 0) && <div className="workspace-action-group">
              <button type="button" onClick={() => { handleUndo(); closeActions(); }} disabled={!undoStack.length}>Undo node move</button>
              <button type="button" onClick={() => { handleRedo(); closeActions(); }} disabled={!redoStack.length}>Redo node move</button>
            </div>}
            <div className="workspace-action-group">
              {(['svg', 'png', 'jpg'] as const).map((format) => (
                <button key={format} type="button" disabled={!positionedNodes.length} onClick={() => {
                  closeActions();
                  void exportLineage(positionedNodes, result.edges, maxX, maxY, format);
                }}>Export {format.toUpperCase()}</button>
              ))}
              <button type="button" onClick={() => { onExportWorkspace(); closeActions(); }}>Download workspace backup</button>
            </div>
            <div className="workspace-action-group">
              <button type="button" onClick={() => { onToggleTheme(); closeActions(); }}>{darkMode ? 'Switch to light mode' : 'Switch to dark mode'}</button>
              <button type="button" onClick={() => { closeActions(); setShowLegend(true); focusWorkspaceControl('close-graph-legend'); }}>Graph legend</button>
              <button type="button" onClick={() => { closeActions(); onShare(); }}>Share QLineage</button>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div role="status">
      {graphIsStale && <p className="graph-status"><strong>Graph out of date.</strong> Choose Visualize to apply your SQL edits.</p>}
    </div>
    {result.projections.size > 0 && <details className={result.relationIssues.length ? 'lineage-warning' : 'lineage-warning lineage-summary'} onToggle={event => setShowResolution(event.currentTarget.open)}>
      <summary><strong>{result.relationIssues.length ? 'Partial lineage' : 'Lineage analysis'}</strong>
        <span>{resolution ? resolution.resolved + ' of ' + resolution.total + ' projections resolved · ' + resolution.partial + ' partial · ' + resolution.unknown + ' unresolved' :
          result.relationIssues.length ? 'Some SQL dependencies could not be mapped.' : 'Check column resolution'}</span>
      </summary>
      <ul>{resolution?.details.map(({ nodeId, column, reason }, index) =>
        <li key={index}><button type="button" className="history-button" onClick={() => {
          const node = map.get(nodeId);
          if (node) onInspect(node, true);
        }}>{column}</button> {reason}</li>)}
      {result.relationIssues.map(({ nodeId, reason }, index) => (
        <li key={'relation-' + index}><button className="history-button" type="button" onClick={() => {
          const node = map.get(nodeId);
          if (node) onInspect(node, true);
        }}>{map.get(nodeId)?.label ?? nodeId}</button> {reason}</li>
      ))}</ul>
    </details>}
    <div className="canvas" ref={canvasRef} onWheel={zoomWithWheel} onMouseDown={startDrag} onMouseMove={moveDrag} onMouseUp={endDrag} onMouseLeave={endDrag} onTouchStart={(event) => { const touch = event.touches[0]; if (touch && !(event.target as HTMLElement).closest('.flow-node,button')) { activeFraming.current = null; drag.current = { x: touch.clientX, y: touch.clientY, ox: viewportRef.current.offset.x, oy: viewportRef.current.offset.y, moved: false }; } }} onTouchMove={(event) => { const touch = event.touches[0]; if (touch && drag.current) { if (!drag.current.moved && Math.hypot(touch.clientX - drag.current.x, touch.clientY - drag.current.y) > 3) drag.current.moved = true; scheduleViewport({ ...viewportRef.current, offset: { x: drag.current.ox + touch.clientX - drag.current.x, y: drag.current.oy + touch.clientY - drag.current.y } }); } }} onTouchEnd={endDrag}>
      <div className="canvas-grid" aria-hidden="true" />
      {(columnTrace || traceActive) && (
        <div className="column-trace-control">
          <span>{columnTrace ? (tracingDownstream ? 'Downstream impact of ' : 'Tracing ') : 'Tracing dependencies of '}
            <code>{columnTrace?.name ?? map.get(selected)?.label}</code></span>
          <button type="button" onClick={() => { onClearTrace(); focusWorkspaceControl('lineage-graph'); }}>Clear</button>
        </div>
      )}
      {!positionedNodes.length && (
        <div className="canvas-empty">
          <div>
            <h2>{hasDraft ? 'SQL ready to visualize' : 'Explore SQL lineage'}</h2>
            <p>{hasDraft
              ? 'Choose Visualize in the SQL editor to build the graph.'
              : 'Map SQL tables, dbt models, CTEs, and column dependencies. Paste a query or try an example.'}</p>
            {onTryExample && <button className="run-button" onClick={onTryExample}>Try an example</button>}
          </div>
        </div>
      )}
      {showLegend && <aside className="legend-popover" aria-label="Graph legend" onKeyDown={(event) => { if (event.key === 'Escape') closeLegend(); }}>
        <div className="legend-popover-head"><strong>Graph legend</strong><button id="close-graph-legend" onClick={closeLegend} aria-label="Close legend">×</button></div>
         <div className="legend-section"><span className="legend-label">NODES</span><div><span><i className="dot source" />Source</span><span><i className="dot model" />dbt model</span><span><i className="dot cte" />CTE</span><span><i className="dot recursive" />Recursive CTE</span><span><i className="dot subquery" />Subquery</span></div></div>
         <div className="legend-section"><span className="legend-label">RELATIONSHIPS</span><div><span><i className="line-sample line-from" />FROM</span><span><i className="line-sample line-filter" />FILTER SUBQUERY</span><span><i className="line-sample line-left" />LEFT JOIN</span><span><i className="line-sample line-inner" />INNER JOIN</span><span><i className="line-sample line-cross" />CROSS JOIN</span><span><i className="line-sample line-recursive" />RECURSIVE</span></div></div>
       </aside>}
       <div className="graph" style={{ width: maxX, height: maxY, transform: `translate(${viewport.offset.x}px, ${viewport.offset.y}px) scale(${viewport.zoom})` }}>
         <svg className="edges" width={maxX} height={maxY} aria-hidden="true"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker><marker id="arrow-recursive" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#cf7b3a" /></marker></defs>
           <g className="graph-edge-paths">
             {result.edges.map((edge) => {
               const from = map.get(edge.from);
               const to = map.get(edge.to);
               if (!from || !to) return null;

               const isActive = selected === edge.from || selected === edge.to || hoveredEdge === edge.id
                 || multiSelected.has(edge.from) || multiSelected.has(edge.to);
               const columnPath = columnTrace?.edgeIds.has(edge.id);
               const relationPath = traceActive && tracedNodes.has(edge.from) && tracedNodes.has(edge.to);
               const muted = (columnTrace && !columnPath) || (traceActive && !relationPath);
               const recursive = edge.kind === 'recursive';
               const x1 = from.x + 226, y1 = from.y + 54, x2 = to.x, y2 = to.y + 54;
               const bend = Math.max(60, (x2 - x1) * .5);
               const path = recursive
                 ? `M ${from.x + 180} ${from.y} C ${from.x + 200} ${from.y - 52}, ${from.x + 26} ${from.y - 52}, ${from.x + 46} ${from.y}`
                 : `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
               return (
                 <path
                   key={edge.id}
                   onMouseEnter={() => setHoveredEdge(edge.id)}
                   onMouseLeave={() => setHoveredEdge((current) => current === edge.id ? null : current)}
                   className={`edge edge-${edge.kind} ${isActive ? 'is-active' : ''} ${columnPath || relationPath ? 'is-traced' : ''} ${matches(edge.from) && (recursive || matches(edge.to)) ? '' : 'edge-muted'} ${muted ? 'trace-muted' : ''}`}
                   d={path}
                   markerEnd={recursive ? 'url(#arrow-recursive)' : 'url(#arrow)'}
                 />
               );
             })}
           </g>
         </svg>
        {marquee && <div className="marquee-selection" style={{ left: Math.min(marquee.x1, marquee.x2), top: Math.min(marquee.y1, marquee.y2), width: Math.abs(marquee.x2 - marquee.x1), height: Math.abs(marquee.y2 - marquee.y1) }} />}
        {positionedNodes.map((node) => {
          const tracedColumns = [...(columnTrace?.columnsByNode.get(node.id) ?? [])].join(' · ');
          const muted = (columnTrace && !tracedColumns) || (traceActive && !tracedNodes.has(node.id));
          let traceDirection = '';
          if (node.id === selected) traceDirection = 'is-impact-focus';
          else if (upstreamTrace.has(node.id) && downstreamTrace.has(node.id)) traceDirection = 'is-impact-both';
          else if (tracedColumns) traceDirection = tracingDownstream ? 'is-impact-downstream' : 'is-impact-upstream';
          else if (upstreamTrace.has(node.id)) traceDirection = 'is-impact-upstream';
          else if (downstreamTrace.has(node.id)) traceDirection = 'is-impact-downstream';

          return (
            <button
              key={node.id}
              data-node-id={node.id}
              aria-pressed={selected === node.id || multiSelected.has(node.id)}
              className={`flow-node kind-${node.kind} ${node.isRecursive ? 'is-recursive' : ''} ${selected === node.id ? 'is-selected' : ''} ${multiSelected.has(node.id) ? 'is-multi-selected' : ''} ${matches(node.id) ? '' : 'is-muted'} ${traceDirection} ${muted ? 'trace-muted' : ''}`}
              style={{ left: node.x, top: node.y }}
              onMouseDown={(event) => startNodeDrag(event, node)}
              onFocus={(event) => {
                if (event.currentTarget.matches(':focus-visible')) centerNode(node.id);
              }}
              onClick={(event) => {
                if (event.detail && justDraggedNode.current) {
                  justDraggedNode.current = false;
                  return;
                }
                if (event.metaKey || event.ctrlKey) {
                  if (selected) onSelect('');
                  setMultiSelected((previous) => {
                    const next = new Set(previous);
                    if (next.has(node.id)) next.delete(node.id);
                    else next.add(node.id);
                    return next;
                  });
                } else {
                  setMultiSelected(new Set([node.id]));
                  onInspect(node, event.detail === 0);
                }
              }}
            >
              <span className="node-top"><i aria-hidden="true" className={`node-icon ${node.isRecursive ? 'recursive' : node.kind}`}>{node.isRecursive ? '↻' : node.kind === 'output' ? '✓' : node.kind === 'cte' ? 'C' : node.kind === 'subquery' ? 'S' : '▦'}</i><span>{node.isRecursive ? 'Recursive CTE' : (node.writeKind ?? kindLabel[node.kind])}</span></span>
              <strong title={node.label}>{node.label}</strong>
              {tracedColumns && (
                <span className="node-join-fields node-traced-columns" title={tracedColumns}>{tracedColumns}</span>
              )}
              <i className="port port-in" /><i className="port port-out" />
            </button>
          );
        })}
      </div>
      <div className="zoom-controls">
        <button onClick={() => zoomAroundCenter(1.15)} aria-label="Zoom in" disabled={!positionedNodes.length}>+</button>
        <span>{viewport.zoom < .01 ? '<1%' : Math.round(viewport.zoom * 100) + '%'}</span>
        <button onClick={() => zoomAroundCenter(1 / 1.15)} aria-label="Zoom out" disabled={!positionedNodes.length}>−</button>
      </div>
    </div>
  </section>;
});

function ColumnPreview({ fields }: { fields: FlowNode['fields'] }) {
  if (!fields.length) return <p className="field-empty">No column references found in this SQL.</p>;

  return (
    <div className="field-list">
      {fields.slice(0, 8).map(({ name }, index) => (
        <div key={index}><code title={name}>{name}</code></div>
      ))}
      {fields.length > 8 && <small>+{fields.length - 8} more columns</small>}
    </div>
  );
}

const UpstreamDependencies = memo(function UpstreamDependencies({ edges, nodes, onSelect }: { edges: FlowEdge[]; nodes: FlowNode[]; onSelect: (node: FlowNode) => void }) {
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  return <section className="inspect-section upstream-section">
    <div className="section-title"><h3>UPSTREAM COLUMNS</h3><span>{edges.length}</span></div>
    <div className="dependency-list">
      {edges.map((edge) => {
        const node = nodeById.get(edge.from);
        if (!node) return null;
        return <div className="dependency-card" key={edge.id}>
          <button onClick={() => onSelect(node)}><i className={`mini-icon ${node.isRecursive ? 'recursive' : node.kind}`}>↳</i><span><strong>{node.label}</strong><small>{edge.kind === 'from' ? 'Direct source' : edge.kind === 'filter' ? 'Filter subquery' : `${edge.kind.toUpperCase()} JOIN`}</small></span><b>›</b></button>
          <ColumnPreview fields={node.fields} />
        </div>;
      })}
    </div>
  </section>;
});

export default function Workspace() {
  const [sql, setSql] = useState(''), [parsedSql, setParsedSql] = useState(''), [selected, setSelected] = useState('');
  const [visualizeCount, setVisualizeCount] = useState(0);
  const [multiSelected, setMultiSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [selectedColumn, setSelectedColumn] = useState<number | string | null>(null);
  const [columnDirection, setColumnDirection] = useState<'upstream' | 'downstream'>('upstream');
  const [relationTrace, setRelationTrace] = useState(false);
  const [viewportRequest, setViewportRequest] = useState<ViewportRequest | null>(null);
  const [notice, setNotice] = useState('');
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [sqlWarnings, setSqlWarnings] = useState<string[]>([]);
  const [showEditor, setShowEditor] = useState(true);
  const [showInspector, setShowInspector] = useState(false);
  const [versionPanel, setVersionPanel] = useState<'save' | 'history' | null>(null);
  const [pair, setPair] = useState<ComparisonPair>();
  const [showComparison, setShowComparison] = useState(false);
  const [darkMode, setDarkMode] = useState(false);
  const [leftWidth, setLeftWidth] = useState(388);
  const [rightWidth, setRightWidth] = useState(306);
  const [resizing, setResizing] = useState<'left' | 'right' | null>(null);
  const [jumpRequest, setJumpRequest] = useState<SqlJumpRequest | null>(null);
  const [workspaceLayout, setWorkspaceLayout] = useState<WorkspaceLayout | null>(null);
  const [overrides, setSchema] = useState<RelationSchema>({});
  const [dialect, setDialect] = useState<SqlDialect>(defaultSqlDialect);
  const [workspaceLoaded, setWorkspaceLoaded] = useState(false);
  const [library, setLibrary] = useState<WorkspaceLibrary | null>(null);
  const [workspaceTool, setWorkspaceTool] = useState<'queries' | 'schema' | 'catalog' | null>(null);
  const [savedDraft, setSavedDraft] = useState<WorkspaceSnapshot | null>(null);
  const [failedDraft, setFailedDraft] = useState<WorkspaceDraft | null>(null);
  const saveAttempt = useRef(0);
  const switchingQuery = useRef(false);
  const uploadRequest = useRef(0);
  const persistedStamp = useRef(0);
  const lastWorkspaceStamp = useRef(0);
  const activeId = library?.activeId;
  const activeName = library?.queries.find((query) => query.id === activeId)?.name;
  const [catalogId, setCatalogId] = useState<string>();
  const catalog = library?.catalogs?.find(c => c.id === catalogId);
  const schema = useMemo(() => effectiveSchema(overrides, catalogSchema(catalog)), [overrides, catalog]);
  const draft = useMemo<WorkspaceDraft>(() => ({ version: 2, sql, parsedSql, dialect, layout: workspaceLayout, schema: overrides, catalogId }),
    [sql, parsedSql, dialect, workspaceLayout, overrides, catalogId]);
  const needsSave = Boolean(activeId) && !sameDraft(savedDraft, draft);
  const saveFailed = needsSave && sameDraft(failedDraft, draft);
  const saveLabel = !workspaceLoaded ? 'Loading queries…' : !activeId ? 'Local storage unavailable' : saveFailed ? 'Autosave failed' : needsSave ? 'Saving…' : 'Saved locally';
  const baseResult = useMemo(() => parseSql(parsedSql, dialect), [parsedSql, dialect]);
  const result = useMemo(() => applyRelationSchema(baseResult, schema), [baseResult, schema]);
  const normalizedQuery = query.trim().toLowerCase();
  const searchResults = useMemo(() => normalizedQuery
    ? result.nodes.filter((node) =>
      node.label.toLowerCase().includes(normalizedQuery) || node.id.toLowerCase().includes(normalizedQuery))
    : [], [normalizedQuery, result.nodes]);
  const matchingIds = useMemo(() => normalizedQuery ? new Set(searchResults.map(({ id }) => id)) : null,
    [normalizedQuery, searchResults]);
  const selectedNode = useMemo(() => result.nodes.find((node) => node.id === selected), [result.nodes, selected]);
  const selectedRelationIssue = result.relationIssues.find(({ nodeId }) => nodeId === selected);
  const isSource = selectedNode?.kind === 'source' || selectedNode?.kind === 'model';
  const impactSourceColumns = useMemo(() => isSource ? getImpactSourceColumns(result, selected) : [], [isSource, result, selected]);
  const [includeControls, setIncludeControls] = useState(false);
  const columnLineage = useMemo(() => typeof selectedColumn === 'number' && columnDirection === 'upstream'
    ? traceColumn(result, selected, selectedColumn, includeControls) : null, [includeControls, columnDirection, result, selected, selectedColumn]);
  const columnImpact = useMemo(() => selectedColumn !== null && columnDirection === 'downstream'
    ? traceColumnImpact(result, selected, selectedColumn) : null, [columnDirection, result, selected, selectedColumn]);
  const clearTrace = useCallback(() => {
    setSelectedColumn(null);
    setRelationTrace(false);
  }, []);
  const selectColumn = (column: number | string) => {
    setRelationTrace(false);
    setColumnDirection(typeof column === 'string' ? 'downstream' : 'upstream');
    setSelectedColumn((current) => current === column ? null : column);
  };
  const groupNodes = useMemo(() => Array.from(multiSelected).map(id => result.nodes.find(n => n.id === id)).filter(Boolean) as FlowNode[], [multiSelected, result.nodes]);
  const incoming = useMemo(() => result.edges.filter((edge) => edge.to === selectedNode?.id && edge.kind !== 'recursive'), [result.edges, selectedNode?.id]);
  const joins = incoming.filter((edge) => edge.condition && edge.kind !== 'filter');
  const handleSelectNode = useCallback((id: string) => {
    setViewportRequest(null);
    clearTrace();
    setJumpRequest(null);
    setSelected(id);
  }, [clearTrace]);
  const inspectNode = useCallback((node: FlowNode, moveFocus: boolean) => {
    handleSelectNode(node.id);
    setJumpRequest({ node, focusEditor: false });
    setShowEditor(!window.matchMedia('(max-width: 860px)').matches);
    setShowInspector(true);
    if (moveFocus) focusWorkspaceControl('inspector-heading');
  }, [handleSelectNode]);
  const selectSearchResult = (node: FlowNode) => {
    inspectNode(node, true);
    setMultiSelected(new Set([node.id]));
    setQuery('');
    setViewportRequest({ kind: 'center', nodeId: node.id });
  };
  const updateWorkspaceLayout = useCallback((layout: WorkspaceLayout) => {
    setWorkspaceLayout(current => {
      if (current && current.viewport === layout.viewport && current.nodePositions === layout.nodePositions) return current;
      return layout;
    });
  }, []);
  useEffect(() => {
    if (selected) return;
    const frame = window.requestAnimationFrame(() => setShowInspector(multiSelected.size > 0));
    return () => window.cancelAnimationFrame(frame);
  }, [selected, multiSelected.size]);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const savedTheme = window.localStorage.getItem('qlineage-theme');
      setDarkMode(savedTheme ? savedTheme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches);
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const restoreDraft = useCallback((snapshot: WorkspaceSnapshot) => {
    uploadRequest.current++;
    setSql(snapshot.sql);
    setSqlWarnings(findSelectStarWarnings(snapshot.sql));
    setParsedSql(snapshot.parsedSql);
    setDialect(snapshot.dialect);
    setSchema(snapshot.schema);
    setCatalogId(snapshot.catalogId);
    setWorkspaceLayout(snapshot.layout);
    setValidationErrors([]);
    setViewportRequest(null);
    clearTrace();
    setJumpRequest(null);
    setQuery('');
    setMultiSelected(new Set());
    setVisualizeCount((count) => count + 1);
    setSelected('');
    setShowInspector(false);
  }, [clearTrace]);
  const markDraftSaved = useCallback((snapshot: WorkspaceSnapshot) => {
    saveAttempt.current++;
    persistedStamp.current = snapshot.savedAt;
    lastWorkspaceStamp.current = Math.max(lastWorkspaceStamp.current, snapshot.savedAt);
    setSavedDraft(snapshot);
    setFailedDraft(null);
  }, []);
  useEffect(() => {
    let active = true;
    void loadWorkspaceLibrary()
      .then(({ library, snapshot }) => {
        if (!active) return;
        setLibrary(library);
        restoreDraft(snapshot);
        markDraftSaved(snapshot);
        setWorkspaceLoaded(true);
      })
      .catch(() => {
        if (active) setWorkspaceLoaded(true);
      });
    return () => { active = false; };
  }, [restoreDraft, markDraftSaved]);
  const stampDraft = useCallback((): WorkspaceSnapshot => {
    lastWorkspaceStamp.current = Math.max(Date.now(), lastWorkspaceStamp.current + 1);
    return { ...draft, savedAt: lastWorkspaceStamp.current };
  }, [draft]);
  const saveDraft = useCallback(async () => {
    if (!activeId || !needsSave || switchingQuery.current) return;
    const request = ++saveAttempt.current;
    const snapshot = stampDraft();
    try {
      const expected = persistedStamp.current;
      persistedStamp.current = snapshot.savedAt;
      const saved = await saveWorkspace(activeId, snapshot, expected);
      if (!saved && request === saveAttempt.current) persistedStamp.current = savedDraft?.savedAt ?? 0;
      if (request === saveAttempt.current) {
        if (saved) setSavedDraft(snapshot);
        setFailedDraft(saved ? null : snapshot);
      }
    } catch {
      if (request === saveAttempt.current) {
        persistedStamp.current = savedDraft?.savedAt ?? 0;
        setFailedDraft(snapshot);
      }
    }
  }, [activeId, needsSave, savedDraft, stampDraft]);
  useEffect(() => {
    if (!needsSave) return;
    const timer = window.setTimeout(() => { void saveDraft(); }, 450);
    const flush = () => {
      if (document.visibilityState !== 'hidden') return;
      window.clearTimeout(timer);
      void saveDraft();
    };
    document.addEventListener('visibilitychange', flush);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', flush);
    };
  }, [saveDraft, needsSave]);
  async function changeQuery(action: WorkspaceAction) {
    if (!activeId || switchingQuery.current) return;
    switchingQuery.current = true;
    uploadRequest.current++;
    try {
      const { library, snapshot } = await manageWorkspaceQuery(activeId, needsSave ? stampDraft() : null, action, persistedStamp.current);
      setLibrary(library);
      const keepView = action.type === 'rename' && (sameDraft(snapshot, draft) || (!needsSave && snapshot.savedAt === savedDraft?.savedAt));
      if (!keepView) restoreDraft(snapshot);
      markDraftSaved(keepView ? { ...draft, savedAt: snapshot.savedAt } : snapshot);
      setWorkspaceTool(null);
    } catch (error) {
      if (needsSave) setFailedDraft(draft);
      throw error;
    } finally {
      switchingQuery.current = false;
    }
  }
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
  const shareWorkspace = async () => {
    const url = new URL('/', window.location.origin).href;
    const shareData = { title: 'QLineage SQL Lineage Visualizer', text: 'Map SQL, CTE, dbt, join, and column dependencies with QLineage.', url };
    try {
      if (navigator.share) await navigator.share(shareData);
      else {
        await navigator.clipboard.writeText(url);
        setNotice('Share link copied');
        setTimeout(() => setNotice(''), 2400);
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setNotice('Unable to share this page');
      setTimeout(() => setNotice(''), 2400);
    }
  };
  async function restoreVersion(action: { type: 'restore'; number: number }, revision: number) {
    if (!activeId || switchingQuery.current) throw new Error('Query unavailable.');
    switchingQuery.current = true;
    try {
      const { restored } = await queryHistory(activeId, { action, revision, catalogRevision: catalog?.revisions.length, draft: { ...stampDraft(), schema }, expected: persistedStamp.current });
      if (!restored) throw new Error('Restore failed.');
      restoreDraft(restored);
      markDraftSaved(restored);
      setValidationErrors(validateSql(restored.sql));
      setVersionPanel(null);
    } finally {
      switchingQuery.current = false;
    }
  }
  const visualizeSql = useCallback((value: string, isExample = false) => {
    const errors = validateSql(value);
    setValidationErrors(errors);
    setSqlWarnings(findSelectStarWarnings(value));
    if (errors.length) {
      setNotice('Fix the SQL errors before visualizing');
      return;
    }

    if (activeId) {
      void queryHistory(activeId, {
        action: { type: 'automatic', body: { sql: value, schema, dialect } },
        expected: persistedStamp.current,
      }).catch(() => {
        setNotice('Version save failed. Check local storage or changes in another tab.');
        setTimeout(() => setNotice(''), 5000);
      });
    }
    setWorkspaceLayout(null);
    setParsedSql(value);
    clearTrace();
    setJumpRequest(null);
    setVisualizeCount((count) => count + 1);
    setSelected('');
    setMultiSelected(new Set());
    setQuery('');
    setViewportRequest({ kind: 'fit' });
    const compactLayout = window.matchMedia('(max-width: 860px)').matches;
    if (compactLayout) setShowEditor(false);
    setShowInspector(false);
    if (isExample) setSql(value);
    if (isExample || compactLayout) focusWorkspaceControl('lineage-graph');
    setNotice('');
  }, [activeId, clearTrace, dialect, schema]);
  const visualize = useCallback(() => visualizeSql(sql), [sql, visualizeSql]);
  const tryExample = workspaceLoaded && !sql.trim() && !result.nodes.length
    ? () => visualizeSql(exampleSql, true)
    : undefined;
  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (!workspaceLoaded || workspaceTool || showComparison || versionPanel || event.isComposing || (!event.metaKey && !event.ctrlKey)) return;
      if (event.key.toLowerCase() === 's' && activeId && sql.trim()) {
        event.preventDefault();
        setVersionPanel('save');
        return;
      }
      if (event.key !== 'Enter') return;
      event.preventDefault();
      event.stopPropagation();
      visualize();
    };
    window.addEventListener('keydown', handleShortcut, true);
    return () => window.removeEventListener('keydown', handleShortcut, true);
  }, [showComparison, visualize, workspaceLoaded, workspaceTool, versionPanel, activeId, sql]);
  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    const request = ++uploadRequest.current;
    let message: string;
    try {
      const text = await file.text();
      if (uploadRequest.current !== request) return;
      if (file.name.toLowerCase().endsWith('.json')) {
        const bundle = parseCatalogBackup(text);
        if (bundle) {
          if (!activeId) throw new Error('Storage unavailable.');
          await changeQuery(bundle);
          setNotice('Imported catalog and ' + bundle.queries.length + ' linked queries');
          setTimeout(() => setNotice(''), 2600);
          return;
        }
        const backup = parseHistoryBackup(text);
        if (backup && !activeId) {
          setNotice('Local storage unavailable. Enable browser storage to import history.');
          return;
        }
        if (backup) {
          await changeQuery({ type: 'create', name: 'Imported query', backup });
          setNotice('Imported query with version history');
          setTimeout(() => setNotice(''), 2400);
          return;
        }
        const snapshot = parseWorkspaceSnapshot(text);
        if (snapshot) restoreDraft(snapshot);
        message = snapshot ? `${file.name} restored` : `${file.name}: invalid workspace backup`;
      } else {
        setSql(text);
        setSqlWarnings(findSelectStarWarnings(text));
        const errors = validateSql(text);
        setValidationErrors(errors);
        if (!errors.length) {
          setViewportRequest({ kind: 'fit' });
          clearTrace();
          setJumpRequest(null);
          setQuery('');
          setMultiSelected(new Set());
          setWorkspaceLayout(null);
          setParsedSql(text);
          setVisualizeCount((count) => count + 1);
          setSelected('');
          setShowInspector(false);
          if (window.matchMedia('(max-width: 860px)').matches) {
            setShowEditor(false);
            focusWorkspaceControl('lineage-graph');
          }
        }
        message = errors.length ? `${file.name}: SQL needs attention` : `${file.name} loaded`;
      }
    } catch {
      if (uploadRequest.current !== request) return;
      message = `${file.name} could not be read`;
    }
    setNotice(message);
    setTimeout(() => setNotice(''), 2400);
  };
  const resizeSidebar = (event: ReactMouseEvent<HTMLDivElement>) => { if (!resizing) return; if (resizing === 'left') setLeftWidth(Math.max(260, Math.min(620, event.clientX))); else setRightWidth(Math.max(260, Math.min(520, window.innerWidth - event.clientX))); };
  const jumpToSql = (node: FlowNode) => {
    setJumpRequest({ node, focusEditor: true });
    setShowEditor(true);
    if (window.matchMedia('(max-width: 860px)').matches) setShowInspector(false);
  };
  const hideInspector = () => {
    handleSelectNode('');
    setMultiSelected(new Set());
    setShowInspector(false);
    focusWorkspaceControl('lineage-graph');
  };
  const viewGraph = () => {
    setShowInspector(false);
    setViewportRequest({ kind: 'fit' });
    focusWorkspaceControl('lineage-graph');
  };
  const openEditor = () => {
    setShowEditor(true);
    if (window.matchMedia('(max-width: 860px)').matches) setShowInspector(false);
    focusWorkspaceControl('sql-editor-heading');
  };

  const openInspector = () => {
    setShowInspector(true);
    if (window.matchMedia('(max-width: 860px)').matches) setShowEditor(false);
    focusWorkspaceControl('inspector-heading');
  };

  return <div className={`app-shell ${darkMode ? 'theme-dark' : ''}`}>
    <a className="skip-link" href="#lineage-graph">Skip to the lineage graph</a>
    <main id="workspace" tabIndex={-1} className={`workspace ${showEditor ? '' : 'editor-hidden'} ${showInspector ? '' : 'inspector-hidden'} ${resizing ? 'is-resizing' : ''}`} style={{ gridTemplateColumns: `${showEditor ? leftWidth : 0}px minmax(0, 1fr) ${showInspector ? rightWidth : 0}px` }} onMouseMove={resizeSidebar} onMouseUp={() => setResizing(null)} onMouseLeave={() => setResizing(null)}>
      <h1 className="sr-only">QLineage SQL Lineage Visualizer</h1>
      <SqlEditor key={activeId ?? 'scratch'} value={sql} darkMode={darkMode} ready={workspaceLoaded} dialect={dialect}
        workspaceTools={<div className="saved-query-tools">
          <div className="editor-query-row">
            <button type="button" className="current-query-button" title={activeName} aria-label={activeName ? `Saved queries, current query ${activeName}` : 'Saved queries'} aria-haspopup="dialog" disabled={!library}
              onClick={() => setWorkspaceTool('queries')}>
              <span className="current-query-name">{activeName ?? 'Saved queries'}</span>
              <span aria-hidden="true">⌄</span>
            </button>
            <div className={`query-save-status ${saveFailed || (workspaceLoaded && !activeId) ? 'query-save-error' : ''}`}>
              <span role="status">{saveLabel}</span>
              {saveFailed && <button type="button" className="retry-save" onClick={() => void saveDraft()}>Retry</button>}
            </div>
          </div>
          <div className="version-actions">
            <button className="history-button" disabled={!activeId} onClick={() => setVersionPanel('history')}>History</button>
            <button className="history-button" aria-keyshortcuts="Meta+S Control+S" disabled={!activeId || !sql.trim()} onClick={() => setVersionPanel('save')}>Save version</button>
          </div>
          <div className="editor-settings-row">
            <div className="editor-dialect">
              <label htmlFor="sql-dialect"><span className="sr-only">SQL </span>Dialect</label>
              <select id="sql-dialect" value={dialect} disabled={!workspaceLoaded} onChange={(event) => {
                const next = event.currentTarget.value;
                if (!isSqlDialect(next)) return;
                setDialect(next);
                setSelectedColumn(null);
              }}>
                {Object.entries(sqlDialectLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
            <button type="button" className="history-button" aria-haspopup="dialog" title="Provide source columns for lineage" disabled={!workspaceLoaded} onClick={() => setWorkspaceTool('schema')}>Schema</button>
          </div>
        </div>}
        validationErrors={validationErrors} sqlWarnings={sqlWarnings} onChange={(value) => { setSql(value); setSqlWarnings(findSelectStarWarnings(value)); if (validationErrors.length) setValidationErrors([]); }} onUpload={upload} onVisualize={visualize} onCompare={() => setShowComparison(true)} onHide={() => {
        setShowEditor(false);
        focusWorkspaceControl('open-editor');
      }} jumpTo={showEditor ? jumpRequest : null} />
      {showEditor && <div className="sidebar-resizer left" style={{ left: leftWidth - 3 }} onMouseDown={() => setResizing('left')} aria-hidden="true" />}
      <Canvas
        key={visualizeCount}
        result={result}
        selected={selectedNode?.id || ''}
        onSelect={handleSelectNode}
        onInspect={inspectNode}
        multiSelected={multiSelected}
        setMultiSelected={setMultiSelected}
        matchingIds={matchingIds}
        initialLayout={workspaceLayout}
        viewportRequest={viewportRequest}
        hasDraft={Boolean(sql.trim())}
        graphIsStale={Boolean(parsedSql) && sql !== parsedSql}
        onTryExample={tryExample}
        columnTrace={columnLineage ?? columnImpact}
        relationTrace={relationTrace}
        onClearTrace={clearTrace}
        onLayoutChange={updateWorkspaceLayout}
        onExportWorkspace={() => {
          downloadWorkspaceBackup({ ...draft, catalog, savedAt: Date.now() });
          setNotice('Workspace backup downloaded');
          setTimeout(() => setNotice(''), 2400);
        }}
        onShare={() => void shareWorkspace()}
        graphTools={<>
          {!showEditor && <button type="button" className="sidebar-icon-button" id="open-editor" onClick={openEditor} aria-label="Show SQL editor" title="Show SQL editor"><span aria-hidden="true">⇥</span></button>}
          {!showInspector && (selected || multiSelected.size > 0) && <button type="button" className="sidebar-icon-button" onClick={openInspector} aria-label="Show inspector" title="Show inspector"><span aria-hidden="true">⇤</span></button>}
          <NodeSearch query={query} results={searchResults} disabled={!result.nodes.length} onChange={setQuery} onSelect={selectSearchResult} />
        </>}
        darkMode={darkMode}
        onToggleTheme={toggleDarkMode}
      />
      {showInspector && <div className="sidebar-resizer right" style={{ right: rightWidth - 3 }} onMouseDown={() => setResizing('right')} aria-hidden="true" />}
      {showInspector && <aside className="inspector-panel" aria-label="Node inspector">
        {selectedNode ? (
          <>
            <div className="inspector-head"><div><span className={`type-chip ${selectedNode.isRecursive ? 'recursive' : selectedNode.kind}`}>{selectedNode.isRecursive ? '↻ RECURSIVE CTE' : (selectedNode.writeKind ?? kindLabel[selectedNode.kind])}</span><h2 id="inspector-heading" tabIndex={-1}>{breakableIdentifier(selectedNode.label)}</h2></div><div className="inspector-actions"><button className="inspector-jump-button" onClick={() => jumpToSql(selectedNode)} title="Jump to this node in the SQL editor">SQL</button><button className="sidebar-icon-button" onClick={hideInspector} aria-label="Hide inspector" title="Hide inspector"><span aria-hidden="true">⇥</span></button></div></div>
            {selectedRelationIssue && <p className="graph-status inspector-warning"><strong>Partial lineage.</strong> {selectedRelationIssue.reason}</p>}
            <ColumnInspector node={selectedNode} sourceColumns={impactSourceColumns} selectedColumn={selectedColumn}
              direction={columnDirection} lineage={columnLineage} includeControls={includeControls} onControlsChange={setIncludeControls} impact={columnImpact} onSelect={selectColumn}
              onDirectionChange={setColumnDirection} onViewGraph={viewGraph} />
            <div className="inspect-section">
              <button type="button" className={`history-button impact-button ${relationTrace ? 'active' : ''}`}
                aria-pressed={relationTrace} title="Highlight upstream and downstream relations"
                onClick={() => {
                  setSelectedColumn(null);
                  setRelationTrace(!relationTrace);
                  if (!relationTrace && window.matchMedia('(max-width: 860px)').matches) viewGraph();
                }}>Trace dependencies</button>
            </div>
            {incoming.length > 0 && <details key={selectedNode.id} className="inspector-details">
              <summary>Details</summary>
              <UpstreamDependencies edges={incoming} nodes={result.nodes} onSelect={(node) => { inspectNode(node, true); setMultiSelected(new Set([node.id])); }} />
              {joins.length > 0 && <section className="inspect-section join-section">
                <div className="section-title"><h3>JOIN CONDITIONS</h3><span>{joins.length}</span></div>
                {joins.map((edge) => <div className="join-code" key={edge.id}>
                  <span>{edge.kind} join</span>
                  <code>{edge.condition}</code>
                </div>)}
              </section>}
            </details>}
          </>
        ) : multiSelected.size > 0 ? (
          <>
            <div className="inspector-head">
              <div><span className="type-chip group">GROUP SELECTION</span><h2 id="inspector-heading" tabIndex={-1}>{multiSelected.size} nodes selected</h2></div>
              <div className="inspector-actions"><button className="sidebar-icon-button" onClick={hideInspector} aria-label="Hide inspector" title="Hide inspector"><span aria-hidden="true">⇥</span></button></div>
            </div>
            <section className="inspect-section upstream-section">
              <div className="dependency-list" style={{ marginTop: '16px' }}>
                {groupNodes.map((node) => (
                  <div className="dependency-card" key={node.id}>
                    <button onClick={() => { setMultiSelected(new Set([node.id])); handleSelectNode(node.id); }}>
                      <i className={`mini-icon ${node.kind}`}>↳</i>
                      <span><strong>{node.label}</strong><small>{(node.writeKind ?? kindLabel[node.kind])}</small></span>
                      <b>›</b>
                    </button>
                    <ColumnPreview fields={node.fields} />
                  </div>
                ))}
              </div>
            </section>
          </>
        ) : null}
      </aside>}
    </main>
    {versionPanel && activeId && <VersionHistory queryId={activeId} save={versionPanel === 'save'} catalog={catalog} localSchema={overrides} draft={{ ...draft, schema, savedAt: savedDraft?.savedAt ?? 0 }}
      onClose={() => setVersionPanel(null)} onRestore={restoreVersion}
      onCompare={(selection) => { setPair(selection); setVersionPanel(null); setShowComparison(true); }} />}
    {showComparison && <SqlComparison pair={pair} currentSql={sql} schema={schema} dialect={dialect} onClose={() => { setShowComparison(false); setPair(undefined); }} />}
    {workspaceTool === 'queries' && library && <QueryDialog library={library} onAction={changeQuery} onClose={() => setWorkspaceTool(null)} />}
    {workspaceTool === 'catalog' && activeId && library && <CatalogDialog library={library}
      draft={{ ...draft, savedAt: savedDraft?.savedAt ?? 0 }}
      onAction={changeQuery} onClose={() => setWorkspaceTool(null)}
      onJump={async (id: string, reviewed: string, range?: SqlRange) => {
        if (id !== activeId) await changeQuery({ type: 'open', id, reviewed });
        setWorkspaceTool(null);
        setShowEditor(true);
        if (window.matchMedia('(max-width: 860px)').matches) setShowInspector(false);
        if (range) setJumpRequest({ range, focusEditor: true });
      }} />}
    {workspaceTool === 'schema' && <SchemaDialog schema={overrides} catalogName={catalog?.name} onCatalog={activeId ? () => setWorkspaceTool('catalog') : undefined}
      onSave={(next) => { setSchema(next); setSelectedColumn(null); setWorkspaceTool(null); }} onClose={() => setWorkspaceTool(null)} />}
    <div role="status" aria-atomic="true">
      {notice && <div className="toast">{notice}</div>}
    </div>
  </div>;
}
