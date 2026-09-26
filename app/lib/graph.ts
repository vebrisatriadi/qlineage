import type { FlowEdge } from './lineage-types';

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
