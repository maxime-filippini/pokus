import { Array, DateTime, Duration, Option, Order, Result, Schema } from "effect";
import { RecordedPrincipal, type Principal } from "../principal.ts";
import { WorkspaceId } from "../workspace/names.ts";

/** A workspace's display name: free text, trimmed, 1 to 80 characters. */
export const WorkspaceTitle = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80)).pipe(
  Schema.brand("WorkspaceTitle"),
);
export type WorkspaceTitle = typeof WorkspaceTitle.Type;

/** How long a deleted workspace can be restored before it is purged for good. */
export const recoveryPeriod = Duration.days(7);

const entryFields = {
  id: WorkspaceId,
  title: WorkspaceTitle,
  createdAt: Schema.DateTimeUtc,
  /** The principal that created it. Automation reaches only the workspaces it created. */
  createdBy: RecordedPrincipal,
};

/**
 * One workspace in the registry. A deleted one keeps its Durable Object and R2 objects until
 * `purgeAt`, so it can be restored until then.
 */
export const WorkspaceEntry = Schema.Union([
  Schema.TaggedStruct("live", entryFields),
  Schema.TaggedStruct("deleted", {
    ...entryFields,
    deletedAt: Schema.DateTimeUtc,
    purgeAt: Schema.DateTimeUtc,
  }),
]).annotate({ identifier: "WorkspaceEntry" });
export type WorkspaceEntry = typeof WorkspaceEntry.Type;
export type LiveWorkspace = Extract<WorkspaceEntry, { readonly _tag: "live" }>;

/**
 * Every workspace, outside any one of them. It lives in its own small store, so listing
 * workspaces never wakes their Durable Objects.
 */
export const Registry = Schema.ReadonlyMap(WorkspaceId, WorkspaceEntry);
export type Registry = typeof Registry.Type;

export const emptyRegistry: Registry = new Map();

export class WorkspaceNotFound extends Schema.TaggedError<WorkspaceNotFound>()(
  "WorkspaceNotFound",
  { workspace: WorkspaceId },
) {}

/** Another live workspace has that title. Nothing changed. */
export class TitleTaken extends Schema.TaggedError<TitleTaken>()("TitleTaken", {
  title: WorkspaceTitle,
}) {}

/** The id was used twice. It is a bug in the caller, never a user's mistake. */
export class WorkspaceIdTaken extends Schema.TaggedError<WorkspaceIdTaken>()("WorkspaceIdTaken", {
  workspace: WorkspaceId,
}) {}

/** The typed confirmation is not the workspace's title. Nothing changed. */
export class ConfirmationMismatch extends Schema.TaggedError<ConfirmationMismatch>()(
  "ConfirmationMismatch",
  { workspace: WorkspaceId },
) {}

/** The workspace is deleted, so it must be restored first. Nothing changed. */
export class WorkspaceDeleted extends Schema.TaggedError<WorkspaceDeleted>()("WorkspaceDeleted", {
  workspace: WorkspaceId,
}) {}

/** The workspace is not deleted, so there is nothing to restore or purge. */
export class WorkspaceNotDeleted extends Schema.TaggedError<WorkspaceNotDeleted>()(
  "WorkspaceNotDeleted",
  { workspace: WorkspaceId },
) {}

/** Its 7 days are up: the workspace is gone, or about to be. */
export class RecoveryExpired extends Schema.TaggedError<RecoveryExpired>()("RecoveryExpired", {
  workspace: WorkspaceId,
  purgeAt: Schema.DateTimeUtc,
}) {}

export class NotDueForPurge extends Schema.TaggedError<NotDueForPurge>()("NotDueForPurge", {
  workspace: WorkspaceId,
  purgeAt: Schema.DateTimeUtc,
}) {}

const find = (registry: Registry, id: WorkspaceId) =>
  Option.match(Option.fromNullishOr(registry.get(id)), {
    onNone: () => Result.fail(new WorkspaceNotFound({ workspace: id })),
    onSome: (entry) => Result.succeed(entry),
  });

const findLive = (registry: Registry, id: WorkspaceId) =>
  Result.flatMap(find(registry, id), (entry) =>
    entry._tag === "live"
      ? Result.succeed(entry)
      : Result.fail(new WorkspaceDeleted({ workspace: id })),
  );

const findDeleted = (registry: Registry, id: WorkspaceId) =>
  Result.flatMap(find(registry, id), (entry) =>
    entry._tag === "deleted"
      ? Result.succeed(entry)
      : Result.fail(new WorkspaceNotDeleted({ workspace: id })),
  );

const titleFree = (registry: Registry, title: WorkspaceTitle, self: Option.Option<WorkspaceId>) =>
  [...registry.values()].some(
    (entry) => entry._tag === "live" && entry.title === title && !Option.contains(self, entry.id),
  )
    ? Result.fail(new TitleTaken({ title }))
    : Result.void;

const put = (registry: Registry, entry: WorkspaceEntry): Registry =>
  new Map([...registry, [entry.id, entry]]);

/** The live workspaces, newest first. */
export const listWorkspaces = (registry: Registry): ReadonlyArray<LiveWorkspace> =>
  Array.sort(
    [...registry.values()].filter((entry): entry is LiveWorkspace => entry._tag === "live"),
    Order.flip(Order.mapInput(DateTime.Order, (entry: LiveWorkspace) => entry.createdAt)),
  );

export interface NewEntry {
  readonly id: WorkspaceId;
  readonly title: WorkspaceTitle;
  readonly at: DateTime.Utc;
  readonly by: Principal;
}

/**
 * Adds a new workspace. Whether it starts from a domain prompt or empty is up to the caller:
 * the prompt goes to the workspace's first agent turn, and empty is the only choice while the
 * agent is unavailable.
 */
export const createEntry = (
  registry: Registry,
  entry: NewEntry,
): Result.Result<Registry, TitleTaken | WorkspaceIdTaken> =>
  Result.gen(function* () {
    if (registry.has(entry.id))
      return yield* Result.fail(new WorkspaceIdTaken({ workspace: entry.id }));
    yield* titleFree(registry, entry.title, Option.none());
    return put(registry, {
      _tag: "live",
      id: entry.id,
      title: entry.title,
      createdAt: entry.at,
      createdBy: entry.by,
    });
  });

export const renameEntry = (
  registry: Registry,
  id: WorkspaceId,
  title: WorkspaceTitle,
): Result.Result<Registry, WorkspaceNotFound | WorkspaceDeleted | TitleTaken> =>
  Result.gen(function* () {
    const entry = yield* findLive(registry, id);
    yield* titleFree(registry, title, Option.some(id));
    return put(registry, { ...entry, title });
  });

/**
 * Deletes a workspace once its title is typed back exactly. It stays recoverable for
 * `recoveryPeriod`, then `dueForPurge` lists it.
 */
export const deleteEntry = (
  registry: Registry,
  id: WorkspaceId,
  confirmation: string,
  at: DateTime.Utc,
): Result.Result<Registry, WorkspaceNotFound | WorkspaceDeleted | ConfirmationMismatch> =>
  Result.gen(function* () {
    const entry = yield* findLive(registry, id);
    if (confirmation !== entry.title)
      return yield* Result.fail(new ConfirmationMismatch({ workspace: id }));
    return put(registry, {
      ...entry,
      _tag: "deleted",
      deletedAt: at,
      purgeAt: DateTime.addDuration(at, recoveryPeriod),
    });
  });

/** Restores a deleted workspace before its purge time, if its title is still free. */
export const restoreEntry = (
  registry: Registry,
  id: WorkspaceId,
  at: DateTime.Utc,
): Result.Result<
  Registry,
  WorkspaceNotFound | WorkspaceNotDeleted | RecoveryExpired | TitleTaken
> =>
  Result.gen(function* () {
    const entry = yield* findDeleted(registry, id);
    if (DateTime.isGreaterThanOrEqualTo(at, entry.purgeAt))
      return yield* Result.fail(new RecoveryExpired({ workspace: id, purgeAt: entry.purgeAt }));
    yield* titleFree(registry, entry.title, Option.some(id));
    return put(registry, {
      _tag: "live",
      id: entry.id,
      title: entry.title,
      createdAt: entry.createdAt,
      createdBy: entry.createdBy,
    });
  });

/** The deleted workspaces whose recovery period is over, for an alarm to purge. */
export const dueForPurge = (registry: Registry, now: DateTime.Utc): ReadonlyArray<WorkspaceId> =>
  [...registry.values()]
    .filter((entry) => entry._tag === "deleted" && DateTime.isLessThanOrEqualTo(entry.purgeAt, now))
    .map((entry) => entry.id);

/** When the next purge is due, to set the registry's alarm. */
export const nextPurge = (registry: Registry): Option.Option<DateTime.Utc> =>
  Array.match(
    [...registry.values()].flatMap((entry) => (entry._tag === "deleted" ? [entry.purgeAt] : [])),
    {
      onEmpty: () => Option.none(),
      onNonEmpty: (times) => Option.some(Array.min(times, DateTime.Order)),
    },
  );

/**
 * Removes a deleted workspace whose recovery period is over, once its Durable Object and R2
 * objects are gone.
 */
export const purgeEntry = (
  registry: Registry,
  id: WorkspaceId,
  at: DateTime.Utc,
): Result.Result<Registry, WorkspaceNotFound | WorkspaceNotDeleted | NotDueForPurge> =>
  Result.gen(function* () {
    const entry = yield* findDeleted(registry, id);
    if (DateTime.isLessThan(at, entry.purgeAt))
      return yield* Result.fail(new NotDueForPurge({ workspace: id, purgeAt: entry.purgeAt }));
    return new Map([...registry].filter(([key]) => key !== id));
  });
