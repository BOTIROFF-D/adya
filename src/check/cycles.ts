/**
 * Finding the cycle, and finding a short one.
 *
 * Every phenomenon above G1b is a cycle in the dependency graph, so detection
 * is Tarjan's algorithm: any strongly connected component with more than one
 * transaction contains one. But "there is a cycle somewhere in these
 * forty-one transactions" is not a bug report. What makes an anomaly
 * actionable is the *shortest* cycle witnessing it — usually two or three
 * transactions, which a person can read and check by hand.
 *
 * So after Tarjan narrows the search to a component, a breadth-first search
 * from each of its members finds the tightest loop through that member, and
 * the smallest of those is what gets reported.
 */

import type { Edge, TxnId } from "../types.js";

/** Tarjan's algorithm. Components are returned in reverse topological order. */
export function stronglyConnectedComponents(
  nodes: readonly TxnId[],
  adjacency: ReadonlyMap<TxnId, readonly Edge[]>,
): TxnId[][] {
  const index = new Map<TxnId, number>();
  const lowlink = new Map<TxnId, number>();
  const onStack = new Set<TxnId>();
  const stack: TxnId[] = [];
  const components: TxnId[][] = [];
  let counter = 0;

  const strongConnect = (node: TxnId): void => {
    index.set(node, counter);
    lowlink.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);

    for (const edge of adjacency.get(node) ?? []) {
      const next = edge.to;
      if (!index.has(next)) {
        strongConnect(next);
        lowlink.set(node, Math.min(lowlink.get(node) as number, lowlink.get(next) as number));
      } else if (onStack.has(next)) {
        lowlink.set(node, Math.min(lowlink.get(node) as number, index.get(next) as number));
      }
    }

    if (lowlink.get(node) === index.get(node)) {
      const component: TxnId[] = [];
      for (;;) {
        const member = stack.pop() as TxnId;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      components.push(component);
    }
  };

  for (const node of nodes) if (!index.has(node)) strongConnect(node);
  return components;
}

/**
 * The shortest cycle through any member of a component.
 *
 * Breadth-first from each candidate, staying inside the component, and stop
 * at the first return to the start. Trying every member matters: the shortest
 * cycle in a component need not pass through any particular one of them, and
 * reporting a long cycle when a two-transaction one exists buries the point.
 */
export function shortestCycle(
  component: readonly TxnId[],
  adjacency: ReadonlyMap<TxnId, readonly Edge[]>,
): Edge[] | null {
  if (component.length < 2) return null;
  const inside = new Set(component);
  let best: Edge[] | null = null;

  for (const start of component) {
    const cameBy = new Map<TxnId, Edge>();
    const queue: TxnId[] = [start];
    const visited = new Set<TxnId>([start]);

    outer: while (queue.length > 0) {
      const node = queue.shift() as TxnId;
      for (const edge of adjacency.get(node) ?? []) {
        if (!inside.has(edge.to)) continue;

        if (edge.to === start) {
          const cycle = [edge];
          let cursor = node;
          while (cursor !== start) {
            const previous = cameBy.get(cursor) as Edge;
            cycle.unshift(previous);
            cursor = previous.from;
          }
          if (!best || cycle.length < best.length) best = cycle;
          break outer; // BFS found the shortest through this start
        }

        if (visited.has(edge.to)) continue;
        visited.add(edge.to);
        cameBy.set(edge.to, edge);
        queue.push(edge.to);
      }
    }

    // Nothing shorter than two edges is possible, so stop looking.
    if (best && best.length === 2) break;
  }

  return best;
}
