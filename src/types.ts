/**
 * The vocabulary, following Adya's thesis (MIT, 1999) and the phenomena
 * numbering it introduced. Where a name below looks cryptic — G1c, G-single,
 * G2-item — it is cryptic in the literature too, and using the literature's
 * names is what lets a reader check this against the source rather than
 * against my prose.
 *
 * The datatype is an append-only list per key, which is not an aesthetic
 * choice. To build a dependency graph you must know which *version* of a key
 * each read observed, and with an opaque register you cannot: two writes of
 * "5" are indistinguishable. A list makes the write order recoverable from
 * the reads themselves — see check/graph.ts. That idea is the core of Elle
 * (Kingsbury & Alvaro, VLDB 2020) and this borrows it wholesale.
 */

export type Key = string;
/** Every append writes a globally unique element, so reads identify versions. */
export type Element = string;
export type TxnId = string;

export type Operation =
  | { readonly kind: "append"; readonly key: Key; readonly value: Element }
  | { readonly kind: "read"; readonly key: Key; readonly observed: readonly Element[] };

export type Outcome = "committed" | "aborted";

export interface Transaction {
  readonly id: TxnId;
  readonly ops: readonly Operation[];
  readonly outcome: Outcome;
  /** Virtual time bounds, used for real-time ordering checks. */
  readonly startedAt: number;
  readonly endedAt: number;
}

export type History = readonly Transaction[];

/**
 * The isolation levels, weakest first. The ladder is the point of this
 * project: each rung forbids strictly more than the one below it, and the
 * museum holds every rung to exactly that.
 */
export type IsolationLevel =
  | "read-uncommitted"
  | "read-committed"
  | "snapshot-isolation"
  | "serializable";

/**
 * Adya's phenomena.
 *
 *   G0        a cycle of write-dependencies alone
 *   G1a       a read of a value written by a transaction that aborted
 *   G1b       a read of a value the writer later replaced within its own txn
 *   G1c       a cycle of write- and read-dependencies
 *   G-single  a cycle containing exactly one anti-dependency
 *   G2-item   a cycle containing one or more item anti-dependencies
 *
 * Predicate anti-dependencies (plain G2) are out of scope: this workload has
 * no predicate reads, so there is nothing for them to be inferred from, and
 * claiming to check for them would be claiming more than the evidence allows.
 */
export type Anomaly = "G0" | "G1a" | "G1b" | "G1c" | "G-single" | "G2-item";

/**
 * What each level is required to prevent (Adya §4, Berenson et al. 1995).
 *
 * Read the table downwards and it is the whole thesis of the project: every
 * rung adds exactly one prohibition, and the engine at that rung must earn it.
 */
export const FORBIDDEN: Record<IsolationLevel, readonly Anomaly[]> = {
  "read-uncommitted": ["G0"],
  "read-committed": ["G0", "G1a", "G1b", "G1c"],
  "snapshot-isolation": ["G0", "G1a", "G1b", "G1c", "G-single"],
  serializable: ["G0", "G1a", "G1b", "G1c", "G-single", "G2-item"],
};

/** Dependency edges in the direct serialization graph (Adya §3.1). */
export type EdgeKind = "ww" | "wr" | "rw";

export interface Edge {
  readonly from: TxnId;
  readonly to: TxnId;
  readonly kind: EdgeKind;
  /** Human-readable justification, so a reported cycle can be audited. */
  readonly because: string;
}
