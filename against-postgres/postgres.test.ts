/**
 * The checker against a database somebody else wrote.
 *
 * Everything else here checks my engine with my checker — clean, and
 * completely closed. If both sides shared a misunderstanding nothing in this
 * repository would notice. So the checker is pointed at PostgreSQL, whose
 * behaviour is documented independently and whose answers are known before
 * the run starts.
 *
 * PostgreSQL's own documentation says `REPEATABLE READ` is snapshot isolation
 * and that write skew is possible there, and that `SERIALIZABLE` implements
 * Cahill, Röhm and Fekete's SSI — the same algorithm ../src/store/mvcc.ts
 * implements. Both claims are checkable. If the checker gets them right on a
 * system that does not care what this repository thinks, that is worth more
 * than any number of passes against my own engine.
 *
 * Requires a reachable Postgres; skips rather than fails without one.
 */

import { describe, expect, it } from "vitest";
import { checkHistory } from "../src/check/index.js";
import { barrier, postgresAvailable, runTransaction, withSchema, type PgIsolation } from "./harness.js";
import type { Anomaly, Transaction } from "../src/types.js";

const available = await postgresAvailable();
const suite = available ? describe : describe.skip;
if (!available) {
  console.log("postgres not reachable — skipping the real-database suite");
}

/** Two transactions that read what the other is about to write. */
async function writeSkewScenario(isolation: PgIsolation): Promise<Transaction[]> {
  return withSchema(["x", "y"], async () => {
    const bothHaveSnapshots = barrier(2);
    const pair = await Promise.all([
      runTransaction("T1", isolation, async (io) => {
        await io.read("y");
        await bothHaveSnapshots();
        await io.append("x", "T1.1");
      }),
      runTransaction("T2", isolation, async (io) => {
        await io.read("x");
        await bothHaveSnapshots();
        await io.append("y", "T2.1");
      }),
    ]);
    // A reader afterwards, so the version order of both keys is observable.
    const observer = await runTransaction("T3", "READ COMMITTED", async (io) => {
      await io.read("x");
      await io.read("y");
    });
    return [...pair, observer];
  });
}

suite("postgres, write skew", () => {
  it("REPEATABLE READ permits it, exactly as the documentation says", async () => {
    const history = await writeSkewScenario("REPEATABLE READ");

    // Neither transaction wrote what the other wrote, so first-committer-wins
    // has nothing to catch and both get through.
    expect(history.filter((t) => t.outcome === "committed")).toHaveLength(3);

    const anomalies = checkHistory(history, "serializable").observed.map((v) => v.anomaly);
    expect(anomalies).toContain("G2-item");

    // And the verdict is precisely "snapshot isolation, not serializable" —
    // which is what PostgreSQL claims REPEATABLE READ to be.
    expect(checkHistory(history, "snapshot-isolation").ok).toBe(true);
    expect(checkHistory(history, "serializable").ok).toBe(false);
  });

  it("SERIALIZABLE refuses it, and pays with an abort", async () => {
    const history = await writeSkewScenario("SERIALIZABLE");

    // Postgres's SSI spots the dangerous structure and kills one of them.
    expect(history.filter((t) => t.outcome === "aborted").length).toBeGreaterThanOrEqual(1);
    expect(checkHistory(history, "serializable").ok).toBe(true);
    expect(checkHistory(history, "serializable").observed).toEqual([]);
  });
});

/** Random shapes rather than a scenario built in advance. */
async function sweep(isolation: PgIsolation, rounds: number) {
  const shapes = ["rw", "rmw", "ww", "rr"] as const;
  const seen = new Map<Anomaly, number>();
  let aborts = 0;
  let transactions = 0;

  for (let round = 0; round < rounds; round++) {
    const history = await withSchema(["x", "y"], async () => {
      const start = barrier(3);
      const running = [0, 1, 2].map((i) =>
        runTransaction(`T${round}.${i}`, isolation, async (io) => {
          const shape = shapes[(round + i) % shapes.length];
          const a = i % 2 === 0 ? "x" : "y";
          const b = i % 2 === 0 ? "y" : "x";
          if (shape === "rw") {
            await io.read(a);
            await start();
            await io.append(b, `${round}.${i}`);
          } else if (shape === "rmw") {
            await io.read(a);
            await start();
            await io.append(a, `${round}.${i}`);
          } else if (shape === "ww") {
            await io.append(a, `${round}.${i}`);
            await start();
            await io.append(b, `${round}.${i}b`);
          } else {
            await io.read(a);
            await start();
            await io.read(b);
          }
        }),
      );
      const done = await Promise.all(running);
      const observer = await runTransaction(`T${round}.obs`, "READ COMMITTED", async (io) => {
        await io.read("x");
        await io.read("y");
      });
      return [...done, observer];
    });

    transactions += history.length;
    aborts += history.filter((t) => t.outcome === "aborted").length;
    for (const violation of checkHistory(history, "serializable").observed) {
      seen.set(violation.anomaly, (seen.get(violation.anomaly) ?? 0) + 1);
    }
  }

  return { seen, aborts, transactions };
}

suite("postgres reproduces the ladder", () => {
  it("READ COMMITTED admits read skew", async () => {
    const { seen, aborts } = await sweep("READ COMMITTED", 25);
    expect(seen.get("G-single") ?? 0).toBeGreaterThan(0);
    // Read committed never has to abort for isolation reasons.
    expect(aborts).toBe(0);
    console.log(`  READ COMMITTED : G-single x${seen.get("G-single")}, ${aborts} aborts`);
  });

  it("REPEATABLE READ prevents read skew, and aborts to do it", async () => {
    const { seen, aborts, transactions } = await sweep("REPEATABLE READ", 25);
    expect(seen.get("G-single") ?? 0).toBe(0);
    expect(aborts).toBeGreaterThan(0);
    console.log(`  REPEATABLE READ: no G-single, ${aborts}/${transactions} aborted`);
  });

  it("SERIALIZABLE admits nothing at all", async () => {
    const { seen, aborts, transactions } = await sweep("SERIALIZABLE", 25);
    expect([...seen.keys()]).toEqual([]);
    expect(aborts).toBeGreaterThan(0);
    console.log(`  SERIALIZABLE   : nothing, ${aborts}/${transactions} aborted`);
  });
});
