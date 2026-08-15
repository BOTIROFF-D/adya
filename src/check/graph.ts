/**
 * Building the direct serialization graph from what was observed.
 *
 * This is where the append-only list earns its keep. To draw a
 * write-dependency edge you must know which write came *first*, and with an
 * opaque register you cannot recover that from an execution: two writes of
 * the value 5 leave the same trace. A list makes the write order visible in
 * every read that returns it — a read of [a, b, c] says, by itself, that the
 * append of `a` preceded `b` preceded `c`.
 *
 * So the version order is not taken from the store's internals. It is
 * *recovered from the observations*, which is what keeps the checker
 * independent of the thing it is checking. An engine that lied about its own
 * ordering would be caught rather than believed.
 *
 * Edges follow Adya §3.1:
 *
 *   ww  Ti installs a version of x, Tj installs the next one
 *   wr  Ti installs a version of x, Tj reads it
 *   rw  Ti reads a version of x, Tj installs the next one
 *
 * Only consecutive versions produce edges. Everything further apart follows
 * by transitivity through the ww chain, and adding those edges would inflate
 * the graph without changing which cycles exist.
 */

import type {
  Edge,
  Element,
  History,
  Key,
  Operation,
  Transaction,
  TxnId,
} from "../types.js";

export interface Finding {
  readonly kind: "G1a" | "G1b" | "structural";
  readonly detail: string;
}

export interface Dsg {
  /** Committed transactions only — Adya's DSG is defined over those. */
  readonly nodes: readonly TxnId[];
  readonly edges: readonly Edge[];
  readonly adjacency: ReadonlyMap<TxnId, readonly Edge[]>;
  /** Recovered from observations, not read out of the store. */
  readonly versionOrder: ReadonlyMap<Key, readonly Element[]>;
  /** Aborted reads, intermediate reads, and outright impossibilities. */
  readonly findings: readonly Finding[];
}

export function buildDsg(history: History): Dsg {
  const findings: Finding[] = [];
  const byId = new Map<TxnId, Transaction>();
  for (const txn of history) byId.set(txn.id, txn);

  const writerOf = new Map<Element, TxnId>();
  for (const txn of history) {
    for (const op of txn.ops) {
      if (op.kind !== "append") continue;
      const existing = writerOf.get(op.value);
      if (existing !== undefined && existing !== txn.id) {
        findings.push({
          kind: "structural",
          detail: `element ${op.value} was appended by both ${existing} and ${txn.id}; ` +
            `appended values must be unique or version identity is meaningless`,
        });
      }
      writerOf.set(op.value, txn.id);
    }
  }

  const committedTxns = new Set(
    history.filter((t) => t.outcome === "committed").map((t) => t.id),
  );
  const versionOrder = recoverVersionOrder(history, findings, writerOf, committedTxns);

  for (const element of allObserved(history)) {
    if (!writerOf.has(element)) {
      findings.push({
        kind: "structural",
        detail: `element ${element} was read but never appended by anyone`,
      });
    }
  }

  findings.push(...abortedAndIntermediateReads(history, byId, writerOf));

  const committed = new Set(
    history.filter((t) => t.outcome === "committed").map((t) => t.id),
  );
  const edges = deriveEdges(history, versionOrder, writerOf, committed);

  const adjacency = new Map<TxnId, Edge[]>();
  for (const id of committed) adjacency.set(id, []);
  for (const edge of edges) adjacency.get(edge.from)?.push(edge);

  return {
    nodes: [...committed],
    edges,
    adjacency,
    versionOrder,
    findings,
  };
}

/**
 * Every read of a key returns some prefix of that key's append sequence, so
 * the observations of one key must form a chain under the prefix relation.
 * The longest one is then the most complete view anybody had, and it is the
 * version order.
 *
 * If two reads are *not* prefixes of one another, no single version order
 * explains them — two clients saw incompatible pasts. That is a defect below
 * the level of any Adya phenomenon, so it is reported as structural rather
 * than filed under a letter.
 */
function recoverVersionOrder(
  history: History,
  findings: Finding[],
  writerOf: ReadonlyMap<Element, TxnId>,
  committed: ReadonlySet<TxnId>,
): Map<Key, Element[]> {
  const observations = new Map<Key, Element[][]>();
  for (const txn of history) {
    for (const op of txn.ops) {
      if (op.kind !== "read") continue;
      // Elements from transactions that aborted are dropped before the
      // version order is worked out.
      //
      // The graph is defined over committed transactions, so the order it
      // needs is the order of committed writes. Leaving a rolled-back element
      // in would make two reads of the same key look mutually impossible —
      // one saw the doomed value, one saw the world without it — and report a
      // structural contradiction where the real fault is an ordinary dirty
      // read. That read is G1a, it is caught as G1a, and read uncommitted is
      // allowed to have it.
      observations.set(op.key, [
        ...(observations.get(op.key) ?? []),
        op.observed.filter((element) => {
          const writer = writerOf.get(element);
          return writer === undefined || committed.has(writer);
        }),
      ]);
    }
  }

  const order = new Map<Key, Element[]>();
  for (const [key, lists] of observations) {
    lists.sort((a, b) => b.length - a.length);
    const longest = lists[0] ?? [];
    for (const other of lists) {
      if (!isPrefix(other, longest)) {
        findings.push({
          kind: "structural",
          detail:
            `reads of ${key} disagree: [${other.join(", ")}] is not a prefix of ` +
            `[${longest.join(", ")}], so no single version order explains both`,
        });
        break;
      }
    }
    order.set(key, longest);
  }
  return order;
}

function isPrefix(candidate: readonly Element[], full: readonly Element[]): boolean {
  if (candidate.length > full.length) return false;
  for (let i = 0; i < candidate.length; i++) {
    if (candidate[i] !== full[i]) return false;
  }
  return true;
}

function allObserved(history: History): Set<Element> {
  const seen = new Set<Element>();
  for (const txn of history) {
    for (const op of txn.ops) {
      if (op.kind === "read") for (const element of op.observed) seen.add(element);
    }
  }
  return seen;
}

/**
 * G1a and G1b: reads of things that should not have been visible.
 *
 * Neither is a cycle, so neither shows up in the graph — they have to be
 * looked for directly. G1a is a read of a write whose transaction later
 * aborted; G1b is a read of a write its own transaction later superseded.
 * Both mean the reader saw a state that never existed as a committed whole.
 */
function abortedAndIntermediateReads(
  history: History,
  byId: ReadonlyMap<TxnId, Transaction>,
  writerOf: ReadonlyMap<Element, TxnId>,
): Finding[] {
  const findings: Finding[] = [];

  for (const reader of history) {
    if (reader.outcome !== "committed") continue;
    for (const op of reader.ops) {
      if (op.kind !== "read" || op.observed.length === 0) continue;
      const last = op.observed[op.observed.length - 1] as Element;
      const writerId = writerOf.get(last);
      if (writerId === undefined || writerId === reader.id) continue;

      const writer = byId.get(writerId);
      if (!writer) continue;

      if (writer.outcome === "aborted") {
        findings.push({
          kind: "G1a",
          detail: `${reader.id} read ${last} on ${op.key}, written by ${writerId}, which aborted`,
        });
        continue;
      }

      // G1b — the writer went on to append to this key again, so what the
      // reader saw was a state the writer itself abandoned mid-transaction.
      const appendsToKey = writer.ops.filter(
        (o): o is Extract<Operation, { kind: "append" }> =>
          o.kind === "append" && o.key === op.key,
      );
      const final = appendsToKey[appendsToKey.length - 1];
      if (final && final.value !== last) {
        findings.push({
          kind: "G1b",
          detail:
            `${reader.id} read ${last} on ${op.key}, but ${writerId} later replaced it ` +
            `with ${final.value} in the same transaction`,
        });
      }
    }
  }

  return findings;
}

/**
 * What a read observed, minus anything a rolled-back transaction wrote.
 *
 * The version order is built the same way, so both sides of every edge speak
 * about the same sequence. Mixing the two views would make a read of one
 * dirty element look like a read of one committed one, and put the rw edge on
 * the wrong version entirely.
 */
function committedView(
  observed: readonly Element[],
  writerOf: ReadonlyMap<Element, TxnId>,
  committed: ReadonlySet<TxnId>,
): Element[] {
  return observed.filter((element) => {
    const writer = writerOf.get(element);
    return writer === undefined || committed.has(writer);
  });
}

function deriveEdges(
  history: History,
  versionOrder: ReadonlyMap<Key, readonly Element[]>,
  writerOf: ReadonlyMap<Element, TxnId>,
  committed: ReadonlySet<TxnId>,
): Edge[] {
  const edges: Edge[] = [];
  const seen = new Set<string>();

  const add = (from: TxnId, to: TxnId, kind: Edge["kind"], because: string): void => {
    if (from === to) return;
    if (!committed.has(from) || !committed.has(to)) return;
    const signature = `${from}->${to}:${kind}`;
    if (seen.has(signature)) return;
    seen.add(signature);
    edges.push({ from, to, kind, because });
  };

  // ww — consecutive versions of the same key.
  for (const [key, order] of versionOrder) {
    for (let i = 1; i < order.length; i++) {
      const before = writerOf.get(order[i - 1] as Element);
      const after = writerOf.get(order[i] as Element);
      if (before && after) {
        add(before, after, "ww", `${before} wrote ${order[i - 1]} on ${key} before ${after} wrote ${order[i]}`);
      }
    }
  }

  for (const txn of history) {
    if (txn.outcome !== "committed") continue;
    for (const op of txn.ops) {
      if (op.kind !== "read") continue;
      const order = versionOrder.get(op.key) ?? [];
      const seen = committedView(op.observed, writerOf, committed);

      // wr — the reader depends on whoever installed the version it saw.
      if (seen.length > 0) {
        const last = seen[seen.length - 1] as Element;
        const writer = writerOf.get(last);
        if (writer) {
          add(writer, txn.id, "wr", `${txn.id} read ${last} on ${op.key}, written by ${writer}`);
        }
      }

      // rw — whoever installs the *next* version comes after this reader.
      // This is the only edge kind that can point backwards in time, and
      // every anomaly above read-committed is built out of it.
      const next = order[seen.length];
      if (next !== undefined) {
        const writer = writerOf.get(next);
        if (writer) {
          add(
            txn.id,
            writer,
            "rw",
            `${txn.id} read ${seen.length} element(s) of ${op.key}, missing ${next} which ${writer} appended`,
          );
        }
      }
    }
  }

  return edges;
}
