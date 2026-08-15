/**
 * Checking a history against an isolation level.
 *
 * Each phenomenon gets its own search rather than one cycle hunt followed by
 * a shrug. The reason is that a single strongly connected component can
 * contain cycles of several classes at once, and reporting whichever the
 * search happened to reach first would understate the problem — a G0 hiding
 * behind a G2-item is a much more serious finding, because G0 indicts even
 * the weakest level on the ladder.
 *
 * So:
 *
 *   G0        a cycle using only write-dependencies
 *   G1c       a cycle using only write- and read-dependencies
 *   G-single  an anti-dependency u→v with a path v→u avoiding anti-dependencies
 *   G2-item   any remaining cycle, which therefore contains anti-dependencies
 *
 * G1a and G1b are not cycles and are found while the graph is built.
 */

import { buildDsg, type Dsg, type Finding } from "./graph.js";
import { shortestCycle, stronglyConnectedComponents } from "./cycles.js";
import {
  FORBIDDEN,
  type Anomaly,
  type Edge,
  type EdgeKind,
  type History,
  type IsolationLevel,
  type TxnId,
} from "../types.js";

export interface Violation {
  readonly anomaly: Anomaly;
  readonly detail: string;
  /** The witnessing cycle, when the anomaly is one. */
  readonly cycle?: readonly Edge[];
}

export interface CheckReport {
  readonly level: IsolationLevel;
  /** True when nothing the level forbids was found. */
  readonly ok: boolean;
  /** Only the anomalies this level is required to prevent. */
  readonly violations: readonly Violation[];
  /** Everything found, including phenomena this level is allowed to admit. */
  readonly observed: readonly Violation[];
  readonly stats: {
    readonly transactions: number;
    readonly committed: number;
    readonly aborted: number;
    readonly edges: number;
  };
}

export function checkHistory(history: History, level: IsolationLevel): CheckReport {
  const dsg = buildDsg(history);
  const observed: Violation[] = [];

  for (const finding of dsg.findings) {
    if (finding.kind === "structural") {
      // Not an Adya phenomenon — an outright impossibility, which no level
      // permits. Filed under G0 so it can never be excused by a weak level.
      observed.push({ anomaly: "G0", detail: `structural: ${finding.detail}` });
      continue;
    }
    observed.push({ anomaly: finding.kind, detail: finding.detail });
  }

  const g0 = findCycle(dsg, ["ww"]);
  if (g0) observed.push({ anomaly: "G0", detail: describe(g0), cycle: g0 });

  const g1c = findCycleContaining(dsg, ["ww", "wr"], "wr");
  if (g1c) observed.push({ anomaly: "G1c", detail: describe(g1c), cycle: g1c });

  const gSingle = findGSingle(dsg);
  if (gSingle) observed.push({ anomaly: "G-single", detail: describe(gSingle), cycle: gSingle });

  const g2 = findCycleContaining(dsg, ["ww", "wr", "rw"], "rw");
  if (g2 && !gSingle) {
    observed.push({ anomaly: "G2-item", detail: describe(g2), cycle: g2 });
  } else if (g2 && countKind(g2, "rw") > 1) {
    observed.push({ anomaly: "G2-item", detail: describe(g2), cycle: g2 });
  }

  const forbidden = new Set<Anomaly>(FORBIDDEN[level]);
  const violations = observed.filter((v) => forbidden.has(v.anomaly));

  const committed = history.filter((t) => t.outcome === "committed").length;
  return {
    level,
    ok: violations.length === 0,
    violations,
    observed,
    stats: {
      transactions: history.length,
      committed,
      aborted: history.length - committed,
      edges: dsg.edges.length,
    },
  };
}

function restrict(dsg: Dsg, kinds: readonly EdgeKind[]): Map<TxnId, Edge[]> {
  const allowed = new Set(kinds);
  const adjacency = new Map<TxnId, Edge[]>();
  for (const node of dsg.nodes) adjacency.set(node, []);
  for (const edge of dsg.edges) {
    if (allowed.has(edge.kind)) adjacency.get(edge.from)?.push(edge);
  }
  return adjacency;
}

function findCycle(dsg: Dsg, kinds: readonly EdgeKind[]): Edge[] | null {
  const adjacency = restrict(dsg, kinds);
  for (const component of stronglyConnectedComponents(dsg.nodes, adjacency)) {
    const cycle = shortestCycle(component, adjacency);
    if (cycle) return cycle;
  }
  return null;
}

/** A cycle over `kinds` that actually uses at least one edge of `required`. */
function findCycleContaining(
  dsg: Dsg,
  kinds: readonly EdgeKind[],
  required: EdgeKind,
): Edge[] | null {
  const adjacency = restrict(dsg, kinds);
  let fallback: Edge[] | null = null;
  for (const component of stronglyConnectedComponents(dsg.nodes, adjacency)) {
    const cycle = shortestCycle(component, adjacency);
    if (!cycle) continue;
    if (cycle.some((edge) => edge.kind === required)) return cycle;
    fallback ??= cycle;
  }
  // The shortest cycle in the component may avoid the edge kind we care
  // about while a longer one uses it. Rather than enumerate every cycle,
  // ask the question directly: is there a path back that uses one?
  for (const edge of dsg.edges) {
    if (edge.kind !== required) continue;
    const back = shortestPath(adjacency, edge.to, edge.from);
    if (back) return [edge, ...back];
  }
  return fallback && fallback.some((e) => e.kind === required) ? fallback : null;
}

/**
 * A cycle with exactly one anti-dependency.
 *
 * Take each rw edge in turn and ask whether the graph gets back to its source
 * without using another one. That is the definition, and asking it directly
 * is both exact and cheaper than enumerating cycles and filtering.
 */
function findGSingle(dsg: Dsg): Edge[] | null {
  const withoutRw = restrict(dsg, ["ww", "wr"]);
  let best: Edge[] | null = null;
  for (const edge of dsg.edges) {
    if (edge.kind !== "rw") continue;
    const back = shortestPath(withoutRw, edge.to, edge.from);
    if (!back) continue;
    const cycle = [edge, ...back];
    if (!best || cycle.length < best.length) best = cycle;
  }
  return best;
}

function shortestPath(
  adjacency: ReadonlyMap<TxnId, readonly Edge[]>,
  from: TxnId,
  to: TxnId,
): Edge[] | null {
  if (from === to) return [];
  const cameBy = new Map<TxnId, Edge>();
  const visited = new Set<TxnId>([from]);
  const queue: TxnId[] = [from];

  while (queue.length > 0) {
    const node = queue.shift() as TxnId;
    for (const edge of adjacency.get(node) ?? []) {
      if (edge.to === to) {
        const path = [edge];
        let cursor = node;
        while (cursor !== from) {
          const previous = cameBy.get(cursor) as Edge;
          path.unshift(previous);
          cursor = previous.from;
        }
        return path;
      }
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      cameBy.set(edge.to, edge);
      queue.push(edge.to);
    }
  }
  return null;
}

function countKind(cycle: readonly Edge[], kind: EdgeKind): number {
  return cycle.reduce((n, edge) => n + (edge.kind === kind ? 1 : 0), 0);
}

/** A cycle a person can audit: the loop, then why each edge is there. */
function describe(cycle: readonly Edge[]): string {
  const loop = cycle.map((edge) => `${edge.from} —${edge.kind}→`).join(" ") + ` ${cycle[0]?.from}`;
  const because = cycle.map((edge) => `    ${edge.kind}: ${edge.because}`).join("\n");
  return `${loop}\n${because}`;
}

/** Human-readable report, used by the museum and by failing tests. */
export function formatReport(report: CheckReport): string {
  const lines = [
    `${report.level}: ${report.ok ? "no forbidden anomaly found" : `${report.violations.length} violation(s)`}`,
    `  ${report.stats.committed} committed, ${report.stats.aborted} aborted, ${report.stats.edges} edges`,
  ];
  for (const violation of report.violations) {
    lines.push(`  ✗ ${violation.anomaly}`);
    lines.push(...violation.detail.split("\n").map((line) => `    ${line}`));
  }
  return lines.join("\n");
}

export { buildDsg } from "./graph.js";
export type { Dsg, Finding };
