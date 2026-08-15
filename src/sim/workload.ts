/**
 * Concurrent transactions, interleaved by a seed.
 *
 * The shapes are not uniform random operations. A workload that picks reads
 * and appends at random over one key space does produce anomalies eventually,
 * but "eventually" is doing a lot of work — write skew in particular needs
 * two transactions to read what the other is about to write, and waiting for
 * that to fall out of noise wastes most of the search.
 *
 * So each transaction takes one of four shapes drawn from the seed. `rw`
 * reads one key and appends to another, which is the write-skew generator;
 * `rmw` reads and appends the same key, which is the lost-update generator.
 * The other two fill in the rest of the graph. Every choice still comes from
 * the seed, so anomalies remain reproducible.
 */

import type { Sim } from "unflake";
import { AbortedError, Store } from "../store/mvcc.js";
import type { IsolationLevel, Transaction } from "../types.js";

export interface WorkloadOptions {
  readonly level: IsolationLevel;
  readonly clients?: number;
  readonly txnsPerClient?: number;
  readonly keys?: readonly string[];
  /** Probability a transaction aborts itself part-way through. */
  readonly abortRate?: number;
}

export interface WorkloadResult {
  readonly history: readonly Transaction[];
  /** Committed over total — an acquittal earned by aborting everything is not one. */
  readonly commitRate: number;
}

type Shape = "rw" | "ww" | "rr" | "rmw";
const SHAPES: readonly Shape[] = ["rw", "ww", "rr", "rmw"];

export async function runWorkload(
  sim: Sim,
  options: WorkloadOptions,
): Promise<WorkloadResult> {
  const clients = options.clients ?? 4;
  const perClient = options.txnsPerClient ?? 4;
  const keys = options.keys ?? ["x", "y", "z"];
  const abortRate = options.abortRate ?? 0;
  const store = new Store();

  await sim.parallel(clients, async (client) => {
    for (let n = 0; n < perClient; n++) {
      const id = `T${client}.${n}`;
      store.begin(id, options.level);

      const shape = sim.pick("shape", SHAPES) as Shape;
      const first = sim.pick("key a", keys) as string;
      const second = sim.pick("key b", keys) as string;
      let voluntarilyAborted = false;

      let killedByEngine = false;
      for (const step of stepsFor(shape, first, second)) {
        // Operations are spread over time so that the interleaving is the
        // seed's decision rather than an artefact of how fast the loop runs.
        await sim.io("operation", { latency: [1, 4] });

        if (abortRate > 0 && sim.chance("abort", abortRate)) {
          store.abort(id);
          voluntarilyAborted = true;
          break;
        }

        try {
          if (step.kind === "read") store.read(id, step.key);
          else store.append(id, step.key);
        } catch (error) {
          // The engine refused a write conflict. A client would retry; here
          // the transaction simply ends, which keeps the history honest about
          // what was attempted.
          if (!(error instanceof AbortedError)) throw error;
          killedByEngine = true;
          break;
        }
      }

      if (!voluntarilyAborted && !killedByEngine) {
        await sim.io("commit", { latency: [1, 3] });
        store.commit(id); // may still abort, which is the engine's business
      }
      await sim.io("think", { latency: [1, 3] });
    }
  });

  const history = [...store.history];
  const committed = history.filter((t) => t.outcome === "committed").length;
  return {
    history,
    commitRate: history.length === 0 ? 0 : committed / history.length,
  };
}

interface Step {
  readonly kind: "read" | "append";
  readonly key: string;
}

function stepsFor(shape: Shape, a: string, b: string): Step[] {
  switch (shape) {
    case "rw":
      // Read one key, write another: neither transaction conflicts on writes,
      // and each invalidates what the other read. Write skew lives here.
      return [
        { kind: "read", key: a },
        { kind: "append", key: b },
      ];
    case "rmw":
      // Read then write the same key. Two of these racing is a lost update.
      return [
        { kind: "read", key: a },
        { kind: "append", key: a },
      ];
    case "ww":
      return [
        { kind: "append", key: a },
        { kind: "append", key: b },
      ];
    case "rr":
      return [
        { kind: "read", key: a },
        { kind: "read", key: b },
      ];
  }
}
