import type { WorkspaceId } from "@pokus/domain";
import { Context, Effect, Result, Schema } from "effect";
import { decodeReply } from "./workspace-object.ts";

/** The host could not reach an object, or the object failed outside its own refusals. */
export class ObjectUnreachable extends Schema.TaggedError<ObjectUnreachable>()(
  "ObjectUnreachable",
  { reason: Schema.String },
) {}

/** An object answered with something its caller cannot read. It is a bug on one side. */
export class ReplyUnreadable extends Schema.TaggedError<ReplyUnreadable>()("ReplyUnreadable", {
  reason: Schema.String,
}) {}

/**
 * The objects that hold pokus's state, as the server reaches them: one per workspace, the
 * registry and the idempotency ledger. Each takes a call as JSON text and answers with an
 * `ObjectReply` as JSON text. The Worker reaches them over Durable Object RPC; tests hold
 * them in memory.
 */
export class Objects extends Context.Service<
  Objects,
  {
    readonly workspace: (id: WorkspaceId, call: string) => Effect.Effect<string, ObjectUnreachable>;
    readonly registry: (call: string) => Effect.Effect<string, ObjectUnreachable>;
    readonly ledger: (call: string) => Effect.Effect<string, ObjectUnreachable>;
  }
>()("pokus/server/Objects") {}

/** Encodes a call to JSON text, in its schema's JSON form. */
export const callEncoder = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(schema)));

/**
 * Sends a call and reads the answer: the value in `success`'s JSON form, or a refusal in
 * `refusal`'s, which fails the effect.
 */
export const ask = <A, I, E, EI>(
  sent: Effect.Effect<string, ObjectUnreachable>,
  success: Schema.Codec<A, I>,
  refusal: Schema.Codec<E, EI>,
): Effect.Effect<A, E | ObjectUnreachable | ReplyUnreadable> =>
  Effect.flatMap(sent, (text): Effect.Effect<A, E | ReplyUnreadable> => {
    const reply = decodeReply(text);
    if (Result.isFailure(reply))
      return Effect.fail(new ReplyUnreadable({ reason: reply.failure.message }));
    if (reply.success._tag === "done") {
      const value = Schema.decodeUnknownResult(Schema.toCodecJson(success))(reply.success.value);
      return Result.isSuccess(value)
        ? Effect.succeed(value.success)
        : Effect.fail(new ReplyUnreadable({ reason: value.failure.message }));
    }
    const error = Schema.decodeUnknownResult(Schema.toCodecJson(refusal))(reply.success.error);
    return Result.isSuccess(error)
      ? Effect.fail(error.success)
      : Effect.fail(new ReplyUnreadable({ reason: error.failure.message }));
  });
