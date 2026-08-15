/**
 * The checker, validated without the engine.
 *
 * This is the load-bearing test file. A checker that reports nothing and a
 * database that has nothing wrong with it produce identical output, so the
 * checker has to be pinned against histories whose anomalies are known by
 * construction — written out by hand, one phenomenon each, from the
 * definitions in Adya §3.
 *
 * The pair that matters most is read skew and write skew. They look almost
 * identical: two transactions, one anti-dependency each way or one each. But
 * read skew is G-single and write skew is G2-item, and the entire distinction
 * between snapshot isolation and serializability lives in that gap. A checker
 * that confused them would acquit snapshot isolation of the one anomaly it
 * actually admits, and every result downstream would be worthless.
 */

import { describe, expect, it } from "vitest";
import { checkHistory } from "../src/check/index.js";
import type { History, Operation, Outcome, Transaction } from "../src/types.js";

let clock = 0;
function txn(id: string, ops: Operation[], outcome: Outcome = "committed"): Transaction {
  const startedAt = clock++;
  return { id, ops, outcome, startedAt, endedAt: clock++ };
}
const append = (key: string, value: string): Operation => ({ kind: "append", key, value });
const read = (key: string, observed: string[]): Operation => ({ kind: "read", key, observed });

const anomalies = (history: History, level: Parameters<typeof checkHistory>[1] = "serializable") =>
  checkHistory(history, level).observed.map((v) => v.anomaly);

describe("the checker", () => {
  it("acquits a serial history", () => {
    // T1 then T2, no overlap, nothing to complain about.
    const history: History = [
      txn("T1", [append("x", "x1")]),
      txn("T2", [read("x", ["x1"]), append("x", "x2")]),
      txn("T3", [read("x", ["x1", "x2"])]),
    ];
    const report = checkHistory(history, "serializable");
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("finds G0: a cycle of write-dependencies alone", () => {
    // T1 and T2 write both keys in opposite orders, so neither can be said to
    // have gone first. No reads are involved in the cycle at all.
    const history: History = [
      txn("T1", [append("x", "x1"), append("y", "y1")]),
      txn("T2", [append("x", "x2"), append("y", "y2")]),
      txn("T3", [read("x", ["x1", "x2"]), read("y", ["y2", "y1"])]),
    ];
    expect(anomalies(history)).toContain("G0");
    // Even the weakest level forbids G0.
    expect(checkHistory(history, "read-uncommitted").ok).toBe(false);
  });

  it("finds G1a: a read of an aborted transaction's write", () => {
    const history: History = [
      txn("T1", [append("x", "x1")], "aborted"),
      txn("T2", [read("x", ["x1"])]),
    ];
    expect(anomalies(history)).toContain("G1a");
    expect(checkHistory(history, "read-committed").ok).toBe(false);
    // Read uncommitted is allowed to do exactly this.
    expect(checkHistory(history, "read-uncommitted").ok).toBe(true);
  });

  it("finds G1b: a read of a value its writer later replaced", () => {
    const history: History = [
      txn("T1", [append("x", "x1"), append("x", "x2")]),
      txn("T2", [read("x", ["x1"])]),
      txn("T3", [read("x", ["x1", "x2"])]),
    ];
    expect(anomalies(history)).toContain("G1b");
    expect(checkHistory(history, "read-committed").ok).toBe(false);
    expect(checkHistory(history, "read-uncommitted").ok).toBe(true);
  });

  it("finds G1c: a cycle of read- and write-dependencies", () => {
    // Each transaction read what the other wrote. No anti-dependencies: both
    // saw the other's committed effect, which cannot be put in an order.
    const history: History = [
      txn("T1", [append("x", "x1"), read("y", ["y1"])]),
      txn("T2", [read("x", ["x1"]), append("y", "y1")]),
    ];
    const found = anomalies(history);
    expect(found).toContain("G1c");
    expect(checkHistory(history, "read-committed").ok).toBe(false);
  });

  it("finds G-single for read skew, and does not call it G2-item", () => {
    // T1 saw y after T2 wrote it, but x from before. One anti-dependency,
    // one read-dependency. Snapshot isolation prevents this; read committed
    // does not.
    const history: History = [
      txn("T1", [read("x", []), read("y", ["y1"])]),
      txn("T2", [append("x", "x1"), append("y", "y1")]),
      txn("T3", [read("x", ["x1"])]),
    ];
    const found = anomalies(history);
    expect(found).toContain("G-single");
    expect(checkHistory(history, "snapshot-isolation").ok).toBe(false);
    expect(checkHistory(history, "read-committed").ok).toBe(true);
  });

  it("finds G2-item for write skew, and does not call it G-single", () => {
    // Each transaction read what the other was about to write. Two
    // anti-dependencies, so there is no way back around the cycle without
    // using one — which is precisely why snapshot isolation permits it and
    // serializability does not.
    const history: History = [
      txn("T1", [read("x", []), append("y", "y1")]),
      txn("T2", [read("y", []), append("x", "x1")]),
      txn("T3", [read("x", ["x1"]), read("y", ["y1"])]),
    ];
    const found = anomalies(history);
    expect(found).toContain("G2-item");
    expect(found).not.toContain("G-single");
    expect(checkHistory(history, "serializable").ok).toBe(false);
    // The whole point of the ladder: snapshot isolation is allowed to do this.
    expect(checkHistory(history, "snapshot-isolation").ok).toBe(true);
  });

  it("reports the shortest cycle, not whichever it stumbled on first", () => {
    // A two-transaction cycle buried in a longer chain. Reporting the long
    // way round would be correct and useless.
    const history: History = [
      txn("T1", [append("x", "x1"), read("y", ["y1"])]),
      txn("T2", [read("x", ["x1"]), append("y", "y1")]),
      txn("T3", [read("y", ["y1"]), append("z", "z1")]),
      txn("T4", [read("z", ["z1"])]),
    ];
    const report = checkHistory(history, "serializable");
    const cycle = report.violations.find((v) => v.cycle)?.cycle;
    expect(cycle).toBeDefined();
    expect(cycle?.length).toBe(2);
  });

  it("rejects a history no version order can explain", () => {
    // Two readers of the same key saw sequences that are not prefixes of one
    // another. No ordering of appends produces both, so this is beneath any
    // isolation level rather than an anomaly within one.
    const history: History = [
      txn("T1", [append("x", "x1")]),
      txn("T2", [append("x", "x2")]),
      txn("T3", [read("x", ["x1", "x2"])]),
      txn("T4", [read("x", ["x2", "x1"])]),
    ];
    const report = checkHistory(history, "read-uncommitted");
    expect(report.ok).toBe(false);
    expect(report.violations.some((v) => v.detail.includes("structural"))).toBe(true);
  });

  it("notices a value that was read but never written", () => {
    const history: History = [txn("T1", [read("x", ["ghost"])])];
    const report = checkHistory(history, "read-uncommitted");
    expect(report.ok).toBe(false);
    expect(report.violations[0]?.detail).toMatch(/never appended/);
  });
});
