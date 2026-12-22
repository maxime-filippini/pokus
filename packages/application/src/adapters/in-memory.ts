import type { ContentHash, WorkspaceId } from "@pokus/domain";
import { DateTime, Effect, Layer, Option, Ref } from "effect";
import {
  Alarm,
  ArtifactStore,
  Receipts,
  RegistryStore,
  WorkspaceLog,
  WorkspacePurger,
  type Receipt,
  type StoredLog,
} from "../ports.ts";
import { contentHashOf } from "./web-crypto-hasher.ts";

/**
 * Storage that outlives the sessions opened on it, as a Durable Object's storage outlives its
 * isolate. Open a new session on the same storage to see what a restart replays.
 */
export interface MemoryStorage {
  readonly logs: Ref.Ref<ReadonlyMap<WorkspaceId, StoredLog>>;
  readonly registry: Ref.Ref<Option.Option<string>>;
  readonly artifacts: Ref.Ref<ReadonlyMap<ContentHash, Uint8Array>>;
  readonly receipts: Ref.Ref<ReadonlyMap<string, Receipt>>;
}

export const memoryStorage: Effect.Effect<MemoryStorage> = Effect.gen(function* () {
  return {
    logs: yield* Ref.make<ReadonlyMap<WorkspaceId, StoredLog>>(new Map()),
    registry: yield* Ref.make(Option.none<string>()),
    artifacts: yield* Ref.make<ReadonlyMap<ContentHash, Uint8Array>>(new Map()),
    receipts: yield* Ref.make<ReadonlyMap<string, Receipt>>(new Map()),
  };
});

/** Stores a receipt, if any, beside a change. Memory cannot fail between the two. */
const keepIn = (storage: MemoryStorage, receipt: Option.Option<Receipt>) =>
  Option.match(receipt, {
    onNone: () => Effect.void,
    onSome: (each) =>
      Ref.update(storage.receipts, (receipts) => new Map([...receipts, [each.id, each]])),
  });

const withLog = (logs: ReadonlyMap<WorkspaceId, StoredLog>, id: WorkspaceId, log: StoredLog) =>
  new Map([...logs, [id, log]]);

/** One workspace's log, kept in memory. */
export const memoryWorkspaceLog = (storage: MemoryStorage, id: WorkspaceId) =>
  Layer.succeed(WorkspaceLog, {
    load: Effect.map(Ref.get(storage.logs), (logs) => Option.fromNullishOr(logs.get(id))),
    create: (genesis) =>
      Ref.update(storage.logs, (logs) => withLog(logs, id, { genesis, events: [] })),
    append: (events, receipt) =>
      Effect.andThen(
        Ref.update(storage.logs, (logs) =>
          Option.match(Option.fromNullishOr(logs.get(id)), {
            onNone: () => logs,
            onSome: (log) =>
              withLog(logs, id, { genesis: log.genesis, events: [...log.events, ...events] }),
          }),
        ),
        keepIn(storage, receipt),
      ),
  });

export const memoryRegistryStore = (storage: MemoryStorage) =>
  Layer.succeed(RegistryStore, {
    load: Ref.get(storage.registry),
    save: (registry, receipt) =>
      Effect.andThen(Ref.set(storage.registry, Option.some(registry)), keepIn(storage, receipt)),
  });

/** Receipts, kept in memory. */
export const memoryReceipts = (storage: MemoryStorage) =>
  Layer.succeed(Receipts, {
    get: (id) =>
      Effect.map(Ref.get(storage.receipts), (receipts) =>
        Option.map(Option.fromNullishOr(receipts.get(id)), (receipt) => receipt.body),
      ),
    keep: (receipt) => keepIn(storage, Option.some(receipt)),
    sweep: (now) =>
      Ref.update(
        storage.receipts,
        (receipts) => new Map([...receipts].filter(([, receipt]) => receipt.expires > now)),
      ),
  });

/** Content-addressed blobs, kept in memory. */
export const memoryArtifactStore = (storage: MemoryStorage) =>
  Layer.succeed(ArtifactStore, {
    put: (content) =>
      Effect.gen(function* () {
        const hash = yield* contentHashOf(content);
        yield* Ref.update(
          storage.artifacts,
          (artifacts) => new Map([...artifacts, [hash, content]]),
        );
        return hash;
      }),
    get: (hash) =>
      Effect.map(Ref.get(storage.artifacts), (artifacts) =>
        Option.fromNullishOr(artifacts.get(hash)),
      ),
  });

/** Purges a workspace by dropping its log. */
export const memoryPurger = (storage: MemoryStorage) =>
  Layer.succeed(WorkspacePurger, {
    purge: (id) =>
      Ref.update(storage.logs, (logs) => new Map([...logs].filter(([key]) => key !== id))),
  });

/** An alarm that only records when it is due. Whoever holds it fires it. */
export interface ManualAlarm {
  readonly layer: Layer.Layer<Alarm>;
  readonly next: Effect.Effect<Option.Option<DateTime.Utc>>;
  /** Whether the alarm is due now, by the clock. Clears it when it is. */
  readonly takeDue: Effect.Effect<boolean>;
}

export const manualAlarm: Effect.Effect<ManualAlarm> = Effect.gen(function* () {
  const at = yield* Ref.make(Option.none<DateTime.Utc>());
  return {
    layer: Layer.succeed(Alarm, { set: (next) => Ref.set(at, next) }),
    next: Ref.get(at),
    takeDue: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const due = Option.exists(yield* Ref.get(at), (time) =>
        DateTime.isLessThanOrEqualTo(time, now),
      );
      if (due) yield* Ref.set(at, Option.none());
      return due;
    }),
  };
});
