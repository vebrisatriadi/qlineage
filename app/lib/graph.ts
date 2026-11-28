import type { FlowEdge } from './lineage-types';
import type { GraphViewport } from './workspace-storage';

export type GraphBounds = { left: number; top: number; right: number; bottom: number };

export function frameGraph(
  bounds: GraphBounds,
  width: number,
  height: number,
  maxZoom: number,
  bottomInset = 0,
): GraphViewport {
  const padding = Math.min(24, width / 8, height / 8);
  const usableHeight = height - bottomInset;
  const zoom = Math.min(
    maxZoom,
    (width - 2 * padding) / (bounds.right - bounds.left),
    (usableHeight - 2 * padding) / (bounds.bottom - bounds.top),
  );

  return {
    zoom,
    offset: {
      x: (width - (bounds.left + bounds.right) * zoom) / 2,
      y: (usableHeight - (bounds.top + bounds.bottom) * zoom) / 2,
    },
  };
}

export function traceDependencies(edges: FlowEdge[], start: string, direction: 'upstream' | 'downstream') {
  const traced = new Set<string>([start]);
  const queue = [start];

  while (queue.length) {
    const current = queue.shift()!;
    edges.forEach((edge) => {
      const next = direction === 'upstream'
        ? edge.to === current ? edge.from : undefined
        : edge.from === current ? edge.to : undefined;
      if (next && !traced.has(next)) {
        traced.add(next);
        queue.push(next);
      }
    });
  }

  return traced;
}
