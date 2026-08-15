/**
 * The engine, stated directly.
 *
 * The ladder proves these properties statistically over hundreds of seeded
 * schedules; this file states them as single readable facts. When something
 * regresses, "read committed no longer hides a dirty write" is a much better
 * first line than "seed 0x3f2a violated G1a".
 */

import { describe, expect, it } from "vitest";
import { AbortedError, Store } from "../src/store/mvcc.js";

describe("read uncommitted", () => {
  it("sees another transaction's uncommitted write", () => {
    const store = new Store();
    store.begin("writer", "read-uncommitted");
    store.begin("reader", "read-uncommitted");

    store.append("writer", "x", "dirty");
    expect(store.read("reader", "x")).toEqual(["dirty"]);
  });

  it("and can therefore read something that never happened", () => {
    const store = new Store();
    store.begin("writer", "read-uncommitted");
    store.begin("reader", "read-uncommitted");

    store.append("writer", "x", "dirty");
    const observed = store.read("reader", "x");
    store.abort("writer");
    store.commit("reader");

    expect(observed).toEqual(["dirty"]);
    // The reader committed having seen a value the store never kept — G1a,
    // which is exactly what this level is allowed to do.
    expect(store.history.find((t) => t.id === "writer")?.outcome).toBe("aborted");
  });
});

describe("read committed", () => {
  it("hides uncommitted writes", () => {
    const store = new Store();
    store.begin("writer", "read-committed");
    store.begin("reader", "read-committed");

    store.append("writer", "x", "pending");
    expect(store.read("reader", "x")).toEqual([]);

    store.commit("writer");
    expect(store.read("reader", "x")).toEqual(["pending"]);
  });

  it("lets the same read return different answers", () => {
    // Not a defect at this level — it is the definition of it, and the reason
    // the level above exists.
    const store = new Store();
    store.begin("reader", "read-committed");
    expect(store.read("reader", "x")).toEqual([]);

    store.begin("writer", "read-committed");
    store.append("writer", "x", "later");
    store.commit("writer");

    expect(store.read("reader", "x")).toEqual(["later"]);
  });
});

describe("snapshot isolation", () => {
  it("keeps a read stable for the whole transaction", () => {
    const store = new Store();
    store.begin("reader", "snapshot-isolation");
    expect(store.read("reader", "x")).toEqual([]);

    store.begin("writer", "snapshot-isolation");
    store.append("writer", "x", "later");
    store.commit("writer");

    // The writer committed, but not before this reader started.
    expect(store.read("reader", "x")).toEqual([]);
  });

  it("gives the key to whoever commits first", () => {
    const store = new Store();
    store.begin("a", "snapshot-isolation");
    store.begin("b", "snapshot-isolation");

    store.append("a", "x", "a1");
    expect(store.commit("a")).toBe(true);

    // b took its snapshot before a committed, so its write is stale.
    expect(() => store.append("b", "x", "b1")).not.toThrow();
    expect(store.commit("b")).toBe(false);
  });

  it("permits write skew, which is the hole serializability closes", () => {
    const store = new Store();
    store.begin("a", "snapshot-isolation");
    store.begin("b", "snapshot-isolation");

    // Each reads what the other is about to write. No key is written twice,
    // so first-committer-wins has nothing to catch.
    expect(store.read("a", "y")).toEqual([]);
    expect(store.read("b", "x")).toEqual([]);
    store.append("a", "x", "a1");
    store.append("b", "y", "b1");

    expect(store.commit("a")).toBe(true);
    expect(store.commit("b")).toBe(true);
  });
});

describe("serializable", () => {
  it("refuses the same write skew", () => {
    const store = new Store();
    store.begin("a", "serializable");
    store.begin("b", "serializable");

    store.read("a", "y");
    store.read("b", "x");
    store.append("a", "x", "a1");
    store.append("b", "y", "b1");

    // One of them is a pivot — a transaction with an anti-dependency in and
    // one out — and Cahill's rule is that a pivot does not commit.
    const first = store.commit("a");
    const second = store.commit("b");
    expect(first && second).toBe(false);
  });

  it("still lets non-conflicting work through", () => {
    const store = new Store();
    store.begin("a", "serializable");
    store.begin("b", "serializable");

    store.append("a", "x", "a1");
    store.append("b", "y", "b1");

    expect(store.commit("a")).toBe(true);
    expect(store.commit("b")).toBe(true);
  });
});

describe("every level", () => {
  it("refuses a dirty write", () => {
    // No level permits two transactions holding uncommitted writes to one
    // key: that is G0, which even read uncommitted forbids.
    for (const level of ["read-uncommitted", "read-committed", "serializable"] as const) {
      const store = new Store();
      store.begin("a", level);
      store.begin("b", level);
      store.append("a", "x", "a1");
      expect(() => store.append("b", "x", "b1"), level).toThrow(AbortedError);
    }
  });
});
