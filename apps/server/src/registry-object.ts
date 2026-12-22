import {
  openRegistry,
  Receipts,
  RegistryStore,
  StorageFailure,
  ulidIds,
  WorkspacePurger,
  type Receipting,
  type RegistrySession,
} from "@pokus/application";
import { IdempotencyKeyReused } from "@pokus/contracts";
import {
  ConfirmationMismatch,
  NotDueForPurge,
  Principal,
  RecoveryExpired,
  TitleTaken,
  WorkspaceDeleted,
  WorkspaceEntry,
  WorkspaceId,
  WorkspaceIdTaken,
  WorkspaceNotDeleted,
  WorkspaceNotFound,
  WorkspaceTitle,
} from "@pokus/domain";
import { Effect, Option, Schema, Semaphore } from "effect";
import { answerOnce, type CallKey, type Replies } from "./receipts.ts";
import { CallInvalid, encodeReply, keyed } from "./workspace-object.ts";

/**
 * One call to the registry's object, as JSON text over Durable Object RPC. Each change
 * answers with the workspace's entry after it, and keeps its idempotency key with it.
 */
export const RegistryCall = Schema.Union([
  /** Adds a live workspace. */
  Schema.TaggedStruct("create", { title: WorkspaceTitle, by: Principal, key: keyed }),
  Schema.TaggedStruct("list", {}),
  /** Every entry, deleted ones included. */
  Schema.TaggedStruct("entries", {}),
  /** One entry, or none. */
  Schema.TaggedStruct("entry", { workspace: WorkspaceId }),
  /** Purges a deleted workspace whose 7 days are up, and answers with nothing. */
  Schema.TaggedStruct("purge", { workspace: WorkspaceId, key: keyed }),
  Schema.TaggedStruct("rename", { workspace: WorkspaceId, title: WorkspaceTitle, key: keyed }),
  Schema.TaggedStruct("delete", {
    workspace: WorkspaceId,
    confirmation: Schema.String,
    key: keyed,
  }),
  Schema.TaggedStruct("restore", { workspace: WorkspaceId, key: keyed }),
]);
export type RegistryCall = typeof RegistryCall.Type;

export const RegistryRefusal = Schema.Union([
  IdempotencyKeyReused,
  TitleTaken,
  WorkspaceIdTaken,
  WorkspaceNotFound,
  WorkspaceDeleted,
  ConfirmationMismatch,
  NotDueForPurge,
  WorkspaceNotDeleted,
  RecoveryExpired,
  StorageFailure,
]);
export type RegistryRefusal = typeof RegistryRefusal.Type;

const encodeRefusal = Schema.encodeSync(Schema.toCodecJson(RegistryRefusal));
const encodeInvalid = Schema.encodeSync(Schema.toCodecJson(CallInvalid));
const decodeCall = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.toCodecJson(RegistryCall)),
);

const repliesOf = <A, I>(schema: Schema.Codec<A, I>): Replies<A, RegistryRefusal> => ({
  done: (value) =>
    encodeReply({ _tag: "done", value: Schema.encodeSync(Schema.toCodecJson(schema))(value) }),
  refused: (error) => encodeReply({ _tag: "refused", error: encodeRefusal(error) }),
});

const answer = <A, I, E extends RegistryRefusal>(
  schema: Schema.Codec<A, I>,
  effect: Effect.Effect<A, E>,
) => {
  const replies = repliesOf(schema);
  return Effect.match(effect, { onSuccess: replies.done, onFailure: replies.refused });
};

/** What the registry's object answers from. */
export interface RegistryHost {
  readonly registry: RegistrySession;
  readonly receipts: Receipts["Service"];
  /** Held by each keyed change, so duplicates wait for the first. */
  readonly keyedWrites: Semaphore.Semaphore;
}

/** Answers one call to the registry, as its object receives it. */
export const handleRegistryCall = (host: RegistryHost, json: string): Effect.Effect<string> => {
  const { registry } = host;
  /** Runs a change at most once per key, and answers with the JSON form of `schema`. */
  const once = <A, I>(
    schema: Schema.Codec<A, I>,
    key: Option.Option<CallKey>,
    write: (receipt: Receipting<A>) => Effect.Effect<A, RegistryRefusal>,
  ) => answerOnce(host.receipts, host.keyedWrites, key, write, repliesOf(schema));
  const decoded = decodeCall(json);
  if (decoded._tag === "Failure")
    return Effect.succeed(
      encodeReply({
        _tag: "refused",
        error: encodeInvalid(new CallInvalid({ reason: decoded.failure.message })),
      }),
    );
  const call = decoded.success;
  switch (call._tag) {
    case "create":
      return once(WorkspaceEntry, call.key, (receipt) =>
        registry.create(call.title, call.by, receipt),
      );
    case "list":
      return answer(Schema.Array(WorkspaceEntry), registry.list);
    case "entries":
      return answer(
        Schema.Array(WorkspaceEntry),
        Effect.map(registry.entries, (entries) => [...entries.values()]),
      );
    case "entry":
      return answer(
        Schema.Option(WorkspaceEntry),
        Effect.map(registry.entries, (entries) =>
          Option.fromNullishOr(entries.get(call.workspace)),
        ),
      );
    case "purge":
      return once(Schema.Void, call.key, (receipt) => registry.purge(call.workspace, receipt));
    case "rename":
      return once(WorkspaceEntry, call.key, (receipt) =>
        registry.rename(call.workspace, call.title, receipt),
      );
    case "delete":
      return once(WorkspaceEntry, call.key, (receipt) =>
        registry.delete(call.workspace, call.confirmation, receipt),
      );
    case "restore":
      return once(WorkspaceEntry, call.key, (receipt) => registry.restore(call.workspace, receipt));
  }
};

/**
 * Opens the registry on the store, receipts, alarm and purger its host provides. Creating a
 * workspace adds its entry; the caller then sends `create` to the workspace's own object.
 */
export const openRegistryObject = Effect.gen(function* () {
  const registry = yield* Effect.provide(openRegistry, ulidIds);
  const host: RegistryHost = {
    registry,
    receipts: yield* Receipts,
    keyedWrites: yield* Semaphore.make(1),
  };
  return {
    call: (json: string) => handleRegistryCall(host, json),
    /** A failure here fails the alarm, which the platform retries. */
    alarm: Effect.orDie(registry.alarm),
  };
});

export { RegistryStore, WorkspacePurger };
