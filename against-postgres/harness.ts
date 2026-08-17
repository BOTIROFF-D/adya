/**
 * Pointing the checker at a real database.
 *
 * Everything else in this repository checks my engine with my checker. That
 * is methodologically clean and completely closed: if both sides share a
 * misunderstanding, nothing here would notice. The only way out is to run the
 * checker against a system built by somebody else, whose behaviour is
 * documented independently of anything I wrote.
 *
 * PostgreSQL is the right subject for three reasons. Its `REPEATABLE READ` is
 * snapshot isolation — the documentation says so, and says plainly that write
 * skew is possible there. Its `SERIALIZABLE` implements Cahill, Röhm and
 * Fekete's SSI, the same algorithm ../src/store/mvcc.ts implements. And both
 * facts are checkable by anyone with a Postgres.
 *
 * So the checker has a known answer to get right, on a system that does not
 * care what this repository thinks.
 *
 * The datatype is the same append-only list used everywhere else, expressed
 * as a text column appended to with `v = v || ',' || element`. That is a
 * read-modify-write of a row, so concurrent appends to one key are genuine
 * write conflicts — and the version order stays recoverable from the reads.
 */

import { Client } from "pg";
import type { Operation, Transaction } from "../src/types.js";

export type PgIsolation = "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE";

export interface Recorder {
  read(key: string): Promise<string[]>;
  append(key: string, element: string): Promise<void>;
}

const CONNECTION = process.env["ADYA_PG"] ?? "postgres://localhost:5432/adya_check";

export async function withSchema<T>(keys: readonly string[], body: () => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: CONNECTION });
  await client.connect();
  try {
    await client.query("DROP TABLE IF EXISTS kv");
    await client.query("CREATE TABLE kv (k text PRIMARY KEY, v text NOT NULL DEFAULT '')");
    for (const key of keys) {
      await client.query("INSERT INTO kv (k, v) VALUES ($1, '')", [key]);
    }
    return await body();
  } finally {
    await client.end();
  }
}

/** Is Postgres reachable? Used to skip rather than fail when it is not. */
export async function postgresAvailable(): Promise<boolean> {
  const client = new Client({ connectionString: CONNECTION, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

let clock = 0;

/**
 * Run one transaction and record what it observed.
 *
 * A serialization failure is recorded as an aborted transaction rather than
 * thrown: under SERIALIZABLE that is the expected outcome and the whole point
 * — the database refusing to produce the anomaly is the behaviour being
 * checked.
 */
export async function runTransaction(
  id: string,
  isolation: PgIsolation,
  body: (io: Recorder) => Promise<void>,
): Promise<Transaction> {
  const client = new Client({ connectionString: CONNECTION });
  const ops: Operation[] = [];
  const startedAt = clock++;
  await client.connect();

  const io: Recorder = {
    async read(key) {
      const result = await client.query<{ v: string }>("SELECT v FROM kv WHERE k = $1", [key]);
      const raw = result.rows[0]?.v ?? "";
      const observed = raw === "" ? [] : raw.split(",");
      ops.push({ kind: "read", key, observed });
      return observed;
    },
    async append(key, element) {
      await client.query(
        "UPDATE kv SET v = CASE WHEN v = '' THEN $2 ELSE v || ',' || $2 END WHERE k = $1",
        [key, element],
      );
      ops.push({ kind: "append", key, value: element });
    },
  };

  let outcome: Transaction["outcome"] = "committed";
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    await body(io);
    await client.query("COMMIT");
  } catch {
    outcome = "aborted";
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection may already be unusable; nothing more to do.
    }
  } finally {
    await client.end();
  }

  return { id, ops, outcome, startedAt, endedAt: clock++ };
}

/** A latch, so two transactions can be made to genuinely overlap. */
export function barrier(parties: number): () => Promise<void> {
  let waiting = 0;
  let release: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    waiting += 1;
    if (waiting >= parties) release();
    await opened;
  };
}
