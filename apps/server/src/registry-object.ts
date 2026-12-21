import {
  openRegistry,
  RegistryStore,
  StorageFailure,
  ulidIds,
  WorkspacePurger,
  type RegistrySession,
} from "@pokus/application";
import {
  ConfirmationMismatch,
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
import { Effect, Schema } from "effect";
import { CallInvalid, encodeReply } from "./workspace-object.ts";

/** One call to the registry's object, as JSON text over Durable Object RPC. */
export const RegistryCall = Schema.Union([
  Schema.TaggedStruct("create", { title: WorkspaceTitle, by: Principal }),
  Schema.TaggedStruct("list", {}),
  Schema.TaggedStruct("rename", { workspace: WorkspaceId, title: WorkspaceTitle }),
  Schema.TaggedStruct("delete", { workspace: WorkspaceId, confirmation: Schema.String }),
  Schema.TaggedStruct("restore", { workspace: WorkspaceId }),
]);
export type RegistryCall = typeof RegistryCall.Type;

export const RegistryRefusal = Schema.Union([
  TitleTaken,
  WorkspaceIdTaken,
  WorkspaceNotFound,
  WorkspaceDeleted,
  ConfirmationMismatch,
  Principal,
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

const answer = <A, I, E extends RegistryRefusal>(
  schema: Schema.Codec<A, I>,
  effect: Effect.Effect<A, E>,
) =>
  Effect.match(effect, {
    onSuccess: (value) =>
      encodeReply({ _tag: "done", value: Schema.encodeSync(Schema.toCodecJson(schema))(value) }),
    onFailure: (error) => encodeReply({ _tag: "refused", error: encodeRefusal(error) }),
  });

const asNull = <A, E>(effect: Effect.Effect<A, E>) => Effect.as(effect, null);

/** Answers one call to the registry, as its object receives it. */
export const handleRegistryCall = (
  registry: RegistrySession,
  json: string,
): Effect.Effect<string> => {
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
      return answer(WorkspaceId, registry.create(call.title, call.by));
    case "list":
      return answer(Schema.Array(WorkspaceEntry), registry.list);
    case "rename":
      return answer(Schema.Null, asNull(registry.rename(call.workspace, call.title)));
    case "delete":
      return answer(Schema.Null, asNull(registry.delete(call.workspace, call.confirmation)));
    case "restore":
      return answer(Schema.Null, asNull(registry.restore(call.workspace)));
  }
};

/**
 * Opens the registry on the store, alarm and purger its host provides. Creating a workspace
 * adds its entry; the caller then sends `create` to the workspace's own object.
 */
export const openRegistryObject = Effect.gen(function* () {
  const registry = yield* Effect.provide(openRegistry, ulidIds);
  return {
    call: (json: string) => handleRegistryCall(registry, json),
    /** A failure here fails the alarm, which the platform retries. */
    alarm: Effect.orDie(registry.alarm),
  };
});

export { RegistryStore, WorkspacePurger };
