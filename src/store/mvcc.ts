/**
 * A multi-version store with four isolation levels.
 *
 * One engine, four rungs. What changes between them is small and specific,
 * which is the point — the difference between snapshot isolation and
 * serializability is not a different database, it is one extra check.
 *
 *   read-uncommitted    reads see other transactions' buffered writes
 *   read-committed      reads see the latest committed version, each time
 *   snapshot-isolation   reads see the snapshot at start; first committer wins
 *   serializable         the above, plus Cahill's SSI
 *
 * Appends are read-modify-write on the key's value, as `SET v = v || 'x'`
 * would be. That matters: it makes two concurrent appends to one key a
 * genuine write-write conflict rather than two commuting operations, which is
 * what gives first-committer-wins something to do and makes write skew
 * expressible.
 *
 * SSI follows Cahill, Röhm and Fekete (SIGMOD 2008), the algorithm
 * PostgreSQL implements. Snapshot isolation's remaining hole is that a cycle
 * in the dependency graph always contains two consecutive anti-dependency
 * edges — so it is enough to watch for a transaction that has both an
 * incoming and an outgoing one, the "pivot", and refuse to let it through.
 * The check is conservative: it aborts some transactions that would have been
 * serializable anyway, which costs throughput and never costs correctness.
 */

import type {
  Element,
  IsolationLevel,
  Key,
  Operation,
  Outcome,
  Transaction,
  TxnId,
} from "../types.js";

interface Version {
  readonly list: Element[];
  readonly writer: TxnId;
  readonly commitTs: number;
}

interface TxnRecord {
  readonly id: TxnId;
  readonly level: IsolationLevel;
  readonly startTs: number;
  commitTs: number | null;
  outcome: Outcome | null;
  /** Cahill's flags: an anti-dependency in, and an anti-dependency out. */
  inConflict: boolean;
  outConflict: boolean;
  /** Set when another transaction's commit made this one a pivot. */
  doomed: boolean;
  readonly writes: Map<Key, Element[]>;
  readonly ops: Operation[];
}

export class AbortedError extends Error {
  override readonly name = "AbortedError";
  constructor(readonly txnId: TxnId, readonly reason: string) {
    super(`${txnId} aborted: ${reason}`);
  }
}

export class Store {
  private clock = 0;
  private sequence = 0;
  private readonly versions = new Map<Key, Version[]>();
  private readonly records = new Map<TxnId, TxnRecord>();
  /** The latest uncommitted write per key — what a dirty read can see. */
  private readonly uncommitted = new Map<Key, { txn: TxnId; list: Element[] }>();
  /**
   * SIREAD locks: who has read each key. Retained after the reader commits,
   * because a pivot can form between a committed reader and a later writer.
   */
  private readonly readers = new Map<Key, Set<TxnId>>();
  private readonly finished: Transaction[] = [];

  /** The history in the checker's format. Nothing here is privileged state. */
  get history(): readonly Transaction[] {
    return this.finished;
  }

  begin(id: TxnId, level: IsolationLevel): TxnId {
    this.records.set(id, {
      id,
      level,
      startTs: this.clock,
      commitTs: null,
      outcome: null,
      inConflict: false,
      outConflict: false,
      doomed: false,
      writes: new Map(),
      ops: [],
    });
    return id;
  }

  /** A fresh element, unique across the whole run so reads identify versions. */
  nextElement(id: TxnId): Element {
    return `${id}.${++this.sequence}`;
  }

  read(id: TxnId, key: Key): Element[] {
    return this.doRead(id, key, true);
  }

  private record(id: TxnId): TxnRecord {
    const record = this.records.get(id);
    if (!record) throw new Error(`unknown transaction ${id}`);
    if (record.outcome) throw new Error(`${id} already ${record.outcome}`);
    return record;
  }

  private committedVersions(key: Key): Version[] {
    return this.versions.get(key) ?? [];
  }

  private latestCommitted(key: Key): Version | undefined {
    const list = this.committedVersions(key);
    return list[list.length - 1];
  }

  /**
   * What this transaction can see. The only real difference between the four
   * levels, and it is four lines.
   */
  private visible(record: TxnRecord, key: Key): Element[] {
    const own = record.writes.get(key);
    if (own) return own;

    switch (record.level) {
      case "read-uncommitted": {
        const dirty = this.uncommitted.get(key);
        if (dirty && dirty.txn !== record.id) return dirty.list;
        return this.latestCommitted(key)?.list ?? [];
      }
      case "read-committed":
        return this.latestCommitted(key)?.list ?? [];
      case "snapshot-isolation":
      case "serializable": {
        const visible = this.committedVersions(key).filter((v) => v.commitTs <= record.startTs);
        return visible[visible.length - 1]?.list ?? [];
      }
    }
  }

  private doRead(id: TxnId, key: Key, observable: boolean): Element[] {
    const record = this.record(id);
    const list = this.visible(record, key);

    if (observable) {
      record.ops.push({ kind: "read", key, observed: [...list] });
      const set = this.readers.get(key) ?? new Set<TxnId>();
      set.add(id);
      this.readers.set(key, set);

      if (record.level === "serializable") {
        // An anti-dependency out of this transaction: it is reading a version
        // that somebody else has already superseded.
        for (const version of this.committedVersions(key)) {
          if (version.commitTs <= record.startTs) continue;
          if (version.writer === id) continue;
          this.noteAntiDependency(record, this.records.get(version.writer));
        }
      }
    }

    return [...list];
  }

  /**
   * Append to a key, as a read-modify-write of its value.
   *
   * The internal read is not recorded in the history and takes no SIREAD
   * lock: nothing the client can observe came out of it, and an update that
   * registered as a read would create anti-dependencies that no observation
   * supports.
   */
  append(id: TxnId, key: Key, value?: Element): Element {
    const record = this.record(id);

    // No dirty writes, at every level including read uncommitted.
    //
    // This is not a read-visibility rule and so it does not vary by level:
    // Adya's PL-1 already forbids G0, and the way every real engine forbids
    // it is a write lock held to commit. Without one, two transactions
    // appending to the same key each overwrite the other's value — one append
    // simply vanishes, and the surviving reads of that key stop being
    // prefixes of one another, which no version order can explain.
    //
    // Real databases block here; this aborts. Blocking would need deadlock
    // detection and would let more interleavings commit, but it admits no
    // history this does not.
    const held = this.uncommitted.get(key);
    if (held && held.txn !== id && this.records.get(held.txn)?.outcome === null) {
      this.finish(record, "aborted");
      throw new AbortedError(id, `write conflict on ${key} with ${held.txn}`);
    }

    const element = value ?? this.nextElement(id);
    const current = this.visible(record, key);
    const next = [...current, element];
    record.writes.set(key, next);
    record.ops.push({ kind: "append", key, value: element });
    this.uncommitted.set(key, { txn: id, list: next });
    return element;
  }

  /** Record T →rw U and abort whichever transaction that makes a pivot. */
  private noteAntiDependency(from: TxnRecord, to: TxnRecord | undefined): void {
    if (!to || to.id === from.id) return;
    from.outConflict = true;
    to.inConflict = true;

    // A pivot is a transaction with an anti-dependency in and one out. Any
    // cycle snapshot isolation lets through has one, so refusing pivots is
    // enough — and the pivot that is still running is the one to refuse.
    if (to.inConflict && to.outConflict && to.outcome === null) to.doomed = true;
    else if (to.inConflict && to.outConflict) from.doomed = true;
    if (from.inConflict && from.outConflict) from.doomed = true;
  }

  commit(id: TxnId): boolean {
    const record = this.record(id);

    if (record.level === "snapshot-isolation" || record.level === "serializable") {
      // First committer wins: somebody else changed a key we wrote, after we
      // took our snapshot.
      for (const key of record.writes.keys()) {
        const latest = this.latestCommitted(key);
        if (latest && latest.commitTs > record.startTs) {
          return this.finish(record, "aborted");
        }
      }
    }

    if (record.level === "serializable") {
      // Anti-dependencies into this transaction: concurrent readers of keys
      // it is about to overwrite.
      for (const key of record.writes.keys()) {
        for (const reader of this.readers.get(key) ?? []) {
          if (reader === id) continue;
          const other = this.records.get(reader);
          if (!other) continue;
          const concurrent = other.commitTs === null || other.commitTs > record.startTs;
          if (!concurrent) continue;
          this.noteAntiDependency(other, record);
        }
      }
      if (record.doomed || (record.inConflict && record.outConflict)) {
        return this.finish(record, "aborted");
      }
    }

    const commitTs = ++this.clock;
    for (const [key, list] of record.writes) {
      const versions = this.versions.get(key) ?? [];
      versions.push({ list, writer: id, commitTs });
      this.versions.set(key, versions);
      const dirty = this.uncommitted.get(key);
      if (dirty?.txn === id) this.uncommitted.delete(key);
    }
    record.commitTs = commitTs;
    return this.finish(record, "committed");
  }

  abort(id: TxnId): boolean {
    return this.finish(this.record(id), "aborted");
  }

  private finish(record: TxnRecord, outcome: Outcome): boolean {
    record.outcome = outcome;
    if (outcome === "aborted") {
      for (const key of record.writes.keys()) {
        const dirty = this.uncommitted.get(key);
        if (dirty?.txn === record.id) this.uncommitted.delete(key);
      }
    }
    this.finished.push({
      id: record.id,
      ops: [...record.ops],
      outcome,
      startedAt: record.startTs,
      endedAt: record.commitTs ?? ++this.clock,
    });
    return outcome === "committed";
  }
}
