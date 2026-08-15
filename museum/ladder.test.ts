/**
 * The isolation ladder.
 *
 * Every rung is held to two things, and the second is the one that makes this
 * worth building:
 *
 *   sound    over hundreds of seeded schedules, the engine at level L never
 *            produces an anomaly that L is required to prevent
 *   weak     there exists a schedule where it produces the anomaly the *next*
 *            rung prevents — so L is genuinely below L+1 and not a stricter
 *            level wearing its name
 *
 * Soundness alone proves nothing much: an engine that aborted every
 * transaction would be sound at every level, and a checker that found nothing
 * would agree. The weakness direction is what closes that hole. It also
 * checks the checker — if it could not find write skew under snapshot
 * isolation, its acquittal of serializable would mean nothing either.
 *
 * Neither the engine nor the checker is trusted on its own. Each convicts the
 * other, and the ladder pins both at once.
 */

import { describe, expect, it } from "vitest";
import { check, simulate } from "unflake";
import { runWorkload } from "../src/sim/workload.js";
import { checkHistory } from "../src/check/index.js";
import type { Anomaly, IsolationLevel } from "../src/types.js";

interface Rung {
  readonly level: IsolationLevel;
  /** The level above, which forbids what this one admits. */
  readonly above: IsolationLevel | null;
  /** Anomalies this level is allowed to have and the one above is not. */
  readonly admits: readonly Anomaly[];
}

const LADDER: readonly Rung[] = [
  { level: "read-uncommitted", above: "read-committed", admits: ["G1a", "G1b"] },
  { level: "read-committed", above: "snapshot-isolation", admits: ["G-single"] },
  { level: "snapshot-isolation", above: "serializable", admits: ["G2-item"] },
  { level: "serializable", above: null, admits: [] },
];

const workloadFor = (level: IsolationLevel) => ({
  level,
  clients: 4,
  txnsPerClient: 4,
  keys: ["x", "y"],
  // Read uncommitted needs transactions that actually roll back for anyone to
  // dirty-read them; the rest get a smaller trickle so the histories are not
  // dominated by abandoned work.
  abortRate: level === "read-uncommitted" ? 0.15 : 0.05,
});

describe("the isolation ladder", () => {
  for (const rung of LADDER) {
    it(`${rung.level} never produces what it must prevent`, async () => {
      const report = await check(
        `${rung.level} is sound`,
        async (sim) => {
          const { history } = await runWorkload(sim, workloadFor(rung.level));
          const result = checkHistory(history, rung.level);
          if (!result.ok) {
            sim.fail(
              `${rung.level} produced ${result.violations.map((v) => v.anomaly).join(", ")}\n` +
                result.violations.map((v) => v.detail).join("\n"),
            );
          }
        },
        { runs: 150, verbose: false },
      );
      expect(report.ok).toBe(true);
    });
  }

  for (const rung of LADDER) {
    if (!rung.above) continue;
    it(`${rung.level} really is weaker than ${rung.above}`, async () => {
      // Search for a schedule exhibiting the anomaly the level above forbids.
      // Finding one proves the rung is where the literature puts it; failing
      // to find one would mean either the engine is stricter than it claims
      // or the checker cannot see the phenomenon at all.
      const wanted = new Set<Anomaly>(rung.admits);
      // Held in an object: assignments happen inside the simulation callback,
      // where narrowing a plain `let` back to null after the loop would be
      // wrong but is exactly what the compiler concludes.
      const outcome: { found: string | null } = { found: null };

      for (let seed = 0; seed < 300 && !outcome.found; seed++) {
        await simulate(
          async (sim) => {
            const { history } = await runWorkload(sim, workloadFor(rung.level));
            const atOwnLevel = checkHistory(history, rung.level);
            if (!atOwnLevel.ok) return; // soundness is the other test's job
            const hit = checkHistory(history, rung.level).observed.find((v) =>
              wanted.has(v.anomaly),
            );
            if (hit) outcome.found = `${hit.anomaly} at seed ${seed}\n${hit.detail}`;
          },
          { seed },
        );
      }

      expect(
        outcome.found,
        `no schedule showed ${[...wanted].join(" or ")} under ${rung.level}`,
      ).not.toBeNull();
      console.log(`  ${rung.level.padEnd(20)} admits ${outcome.found?.split("\n")[0]}`);
    });
  }

  it("serializable earns its acquittal rather than aborting everything", async () => {
    // An engine that refused every transaction would satisfy every safety
    // property on the ladder. The acquittal only means something if a decent
    // share of the work actually goes through.
    let total = 0;
    let runs = 0;
    for (let seed = 0; seed < 40; seed++) {
      await simulate(
        async (sim) => {
          const { commitRate } = await runWorkload(sim, workloadFor("serializable"));
          total += commitRate;
          runs += 1;
        },
        { seed },
      );
    }
    const average = total / runs;
    console.log(`  serializable commit rate ${(average * 100).toFixed(0)}%`);
    expect(average).toBeGreaterThan(0.3);
  });
});
