import {
  createEntry,
  decodeRegistry,
  deleteEntry,
  dueForPurge,
  emptyRegistry,
  encodeRegistry,
  listWorkspaces,
  nextPurge,
  purgeEntry,
  renameEntry,
  restoreEntry,
  type Principal,
  type Registry,
  type WorkspaceEntry,
  type WorkspaceId,
  type WorkspaceTitle,
} from "@pokus/domain";
import { DateTime, Effect, Option, Result, Semaphore, SubscriptionRef } from "effect";
import {
  Alarm,
  Ids,
  noReceipt,
  RegistryStore,
  StorageFailure,
  WorkspacePurger,
  type Receipt,
  type Receipting,
} from "../ports.ts";

const corrupt = (error: { readonly reason: string }) =>
  new StorageFailure({ operation: "read the registry", reason: error.reason });

/**
 * Opens the registry: every workspace, outside any one of them. Its Durable Object holds one
 * session. Changes run one at a time, and each saves the whole registry before it takes
 * effect, then sets the alarm at the next purge.
 *
 * Creating a workspace here only adds its entry. The caller then creates the workspace's log
 * in its own object; until it does, the workspace answers `WorkspaceNotCreated`.
 */
export const openRegistry = Effect.gen(function* () {
  const store = yield* RegistryStore;
  const ids = yield* Ids;
  const alarmPort = yield* Alarm;
  const purger = yield* WorkspacePurger;

  const stored = yield* store.load;
  const initial = yield* Option.match(stored, {
    onNone: () => Effect.succeed(emptyRegistry),
    onSome: (json) => Effect.mapError(Effect.fromResult(decodeRegistry(json)), corrupt),
  });
  const state = yield* SubscriptionRef.make(initial);
  const lock = yield* Semaphore.make(1);
  const locked = lock.withPermits(1);

  const save = Effect.fn("RegistrySession.save")(function* (
    registry: Registry,
    receipt: Option.Option<Receipt> = Option.none(),
  ) {
    yield* store.save(yield* Effect.orDie(Effect.fromResult(encodeRegistry(registry))), receipt);
    yield* SubscriptionRef.set(state, registry);
    yield* alarmPort.set(nextPurge(registry));
  });

  /**
   * Applies a registry transition to one workspace and saves what it gave, with the receipt
   * made from the workspace's entry after it. A transition that succeeds always leaves the
   * entry, so a missing one is a defect.
   */
  const change = <E>(
    id: WorkspaceId,
    transition: (registry: Registry, at: DateTime.Utc) => Result.Result<Registry, E>,
    receipt: Receipting<WorkspaceEntry>,
  ) =>
    locked(
      Effect.gen(function* () {
        const at = yield* DateTime.now;
        const registry = yield* Effect.fromResult(
          transition(yield* SubscriptionRef.get(state), at),
        );
        const entry = registry.get(id);
        if (entry === undefined)
          return yield* Effect.die(`registry change left no entry for ${id}`);
        yield* save(registry, receipt(entry));
        return entry;
      }),
    );

  return {
    /**
     * Adds a live workspace under a new id for a principal, and answers with its entry. Each
     * change takes a `receipt`, saved with the registry, both or neither.
     */
    create: (
      title: WorkspaceTitle,
      by: Principal,
      receipt: Receipting<WorkspaceEntry> = noReceipt,
    ) =>
      Effect.flatMap(ids.workspace, (id) =>
        change(id, (registry, at) => createEntry(registry, { id, title, at, by }), receipt),
      ),
    /** The live workspaces, newest first. */
    list: Effect.map(SubscriptionRef.get(state), listWorkspaces),
    /** Every entry, deleted ones included, by id. */
    entries: SubscriptionRef.get(state),
    rename: (
      id: WorkspaceId,
      title: WorkspaceTitle,
      receipt: Receipting<WorkspaceEntry> = noReceipt,
    ) => change(id, (registry) => renameEntry(registry, id, title), receipt),
    /** Deletes a workspace once its title is typed back. It can be restored for 7 days. */
    delete: (
      id: WorkspaceId,
      confirmation: string,
      receipt: Receipting<WorkspaceEntry> = noReceipt,
    ) => change(id, (registry, at) => deleteEntry(registry, id, confirmation, at), receipt),
    restore: (id: WorkspaceId, receipt: Receipting<WorkspaceEntry> = noReceipt) =>
      change(id, (registry, at) => restoreEntry(registry, id, at), receipt),
    /**
     * Purges one deleted workspace whose recovery period is over, before the alarm does: its
     * storage first, then its entry.
     */
    purge: (id: WorkspaceId, receipt: Receipting<void> = noReceipt) =>
      locked(
        Effect.gen(function* () {
          const at = yield* DateTime.now;
          const purged = yield* Effect.fromResult(
            purgeEntry(yield* SubscriptionRef.get(state), id, at),
          );
          yield* purger.purge(id);
          yield* save(purged, receipt());
        }),
      ),
    /**
     * What the registry's alarm does: purges every workspace whose recovery period is over.
     * Each one's storage goes first, then its entry, so a purge that fails is retried by the
     * next alarm.
     */
    alarm: locked(
      Effect.gen(function* () {
        const at = yield* DateTime.now;
        for (const id of dueForPurge(yield* SubscriptionRef.get(state), at)) {
          yield* purger.purge(id);
          const purged = purgeEntry(yield* SubscriptionRef.get(state), id, at);
          if (Result.isSuccess(purged)) yield* save(purged.success);
        }
        yield* alarmPort.set(nextPurge(yield* SubscriptionRef.get(state)));
      }),
    ),
  };
});

export type RegistrySession = Effect.Success<typeof openRegistry>;
