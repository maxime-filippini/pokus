import { ContentHash, type WorkspaceId } from "@pokus/domain";
import { DateTime, Effect, Layer, Option, Ref, Schema } from "effect";
import {
  Alarm,
  ArtifactStore,
  RegistryStore,
  WorkspaceLog,
  WorkspacePurger,
  type StoredLog,
} from "../ports.ts";

/**
 * Storage that outlives the sessions opened on it, as a Durable Object's storage outlives its
 * isolate. Open a new session on the same storage to see what a restart replays.
 */
export interface MemoryStorage {
  readonly logs: Ref.Ref<ReadonlyMap<WorkspaceId, StoredLog>>;
  readonly registry: Ref.Ref<Option.Option<string>>;
  readonly artifacts: Ref.Ref<ReadonlyMap<ContentHash, Uint8Array>>;
}

export const memoryStorage: Effect.Effect<MemoryStorage> = Effect.gen(function* () {
  return {
    logs: yield* Ref.make<ReadonlyMap<WorkspaceId, StoredLog>>(new Map()),
    registry: yield* Ref.make(Option.none<string>()),
    artifacts: yield* Ref.make<ReadonlyMap<ContentHash, Uint8Array>>(new Map()),
  };
});

const withLog = (logs: ReadonlyMap<WorkspaceId, StoredLog>, id: WorkspaceId, log: StoredLog) =>
  new Map([...logs, [id, log]]);

/** One workspace's log, kept in memory. */
export const memoryWorkspaceLog = (storage: MemoryStorage, id: WorkspaceId) =>
  Layer.succeed(WorkspaceLog, {
    load: Effect.map(Ref.get(storage.logs), (logs) => Option.fromNullishOr(logs.get(id))),
    create: (genesis) =>
      Ref.update(storage.logs, (logs) => withLog(logs, id, { genesis, events: [] })),
    append: (events) =>
      Ref.update(storage.logs, (logs) =>
        Option.match(Option.fromNullishOr(logs.get(id)), {
          onNone: () => logs,
          onSome: (log) =>
            withLog(logs, id, { genesis: log.genesis, events: [...log.events, ...events] }),
        }),
      ),
  });

export const memoryRegistryStore = (storage: MemoryStorage) =>
  Layer.succeed(RegistryStore, {
    load: Ref.get(storage.registry),
    save: (registry) => Ref.set(storage.registry, Option.some(registry)),
  });

const decodeHash = Schema.decodeUnknownSync(ContentHash);

/** Content-addressed blobs, kept in memory. */
export const memoryArtifactStore = (storage: MemoryStorage) =>
  Layer.succeed(ArtifactStore, {
    put: (content) =>
      Effect.gen(function* () {
        const digest = yield* Effect.promise(() =>
          crypto.subtle.digest("SHA-256", new Uint8Array(content)),
        );
        const hash = decodeHash(
          Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
        );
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
