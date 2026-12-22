import {
  noReceipt,
  StorageFailure,
  type Receipt,
  type Receipting,
  type Receipts,
} from "@pokus/application";
import { IdempotencyKey, IdempotencyKeyReused } from "@pokus/contracts";
import { Principal } from "@pokus/domain";
import { Clock, Duration, Effect, Option, Result, Schema, type Semaphore } from "effect";

/**
 * How long a key is remembered after its first use. A retry after that runs the request
 * again.
 */
export const keyLifetime = Duration.hours(24);

/** SHA-256 of a request body, in hex. */
export const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/**
 * A write's idempotency key, as the server hands it to the object that makes the change: one
 * key, as one principal used it on one operation, and the digest of the body it came with.
 */
export const CallKey = Schema.Struct({
  principal: Principal,
  /** The method and path, such as `POST /api/v1/workspaces/w_…/commands`. */
  operation: Schema.String.check(Schema.isMaxLength(512)),
  key: IdempotencyKey,
  digest: Digest,
});
export type CallKey = typeof CallKey.Type;

const receiptId = (key: CallKey) => JSON.stringify([key.principal, key.operation, key.key]);

/** What a receipt holds: the body's digest and the object's reply to it. */
const Answered = Schema.Struct({ digest: Digest, reply: Schema.String });
const answeredJson = Schema.fromJsonString(Answered);
const encodeAnswered = Schema.encodeSync(answeredJson);
const decodeAnswered = Schema.decodeUnknownResult(answeredJson);

/**
 * Refusals that say nothing about the request, only that the object could not serve it now.
 * They are never kept, so a retry runs the write again, as the API's 5xx promises.
 */
const transient: ReadonlySet<string> = new Set([
  "StorageFailure",
  "RunnerUnavailable",
  "WorkspaceNotCreated",
]);

/** How an object turns a write's outcome into its reply, in `ObjectReply` JSON. */
export interface Replies<A, E> {
  readonly done: (value: A) => string;
  /** Also replies to the refusals this module adds: a reused key, or storage failing. */
  readonly refused: (error: E | IdempotencyKeyReused | StorageFailure) => string;
}

/**
 * Answers a write at most once per key, inside the object that makes the change.
 *
 * - With no key, the write runs.
 * - A key seen with the same body answers with the reply it got then.
 * - A key seen with another body is refused with `IdempotencyKeyReused`.
 * - A new key runs the write. A write that changes something stores its reply in the same
 *   storage write as the change, so a change never exists without its reply, and a retry
 *   never applies it twice. A refusal stores its reply on its own, since nothing changed.
 *   A transient refusal stores nothing.
 *
 * Keyed writes run one at a time under `lock`, so a duplicate sent while the first runs waits
 * for it and then gets its reply.
 */
export const answerOnce = <A, E extends { readonly _tag: string }>(
  receipts: Receipts["Service"],
  lock: Semaphore.Semaphore,
  key: Option.Option<CallKey>,
  write: (receipt: Receipting<A>) => Effect.Effect<A, E>,
  replies: Replies<A, E>,
): Effect.Effect<string> =>
  Option.match(key, {
    onNone: () =>
      Effect.match(write(noReceipt), { onSuccess: replies.done, onFailure: replies.refused }),
    onSome: (each) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const id = receiptId(each);
          const now = yield* Clock.currentTimeMillis;
          const receiptOf = (reply: string): Receipt => ({
            id,
            body: encodeAnswered({ digest: each.digest, reply }),
            expires: now + Duration.toMillis(keyLifetime),
          });

          const found = yield* Effect.result(Effect.andThen(receipts.sweep(now), receipts.get(id)));
          if (Result.isFailure(found)) return replies.refused(found.failure);
          if (Option.isSome(found.success)) {
            const answered = decodeAnswered(found.success.value);
            if (Result.isSuccess(answered) && answered.success.digest === each.digest)
              return answered.success.reply;
            if (Result.isSuccess(answered))
              return replies.refused(new IdempotencyKeyReused({ key: each.key }));
            // The write may have run: refuse rather than risk running it twice.
            return replies.refused(
              new StorageFailure({ operation: "read a receipt", reason: answered.failure.message }),
            );
          }

          const outcome = yield* Effect.result(
            write((value) => Option.some(receiptOf(replies.done(value)))),
          );
          if (Result.isSuccess(outcome)) return replies.done(outcome.success);
          const reply = replies.refused(outcome.failure);
          if (!transient.has(outcome.failure._tag))
            yield* Effect.catch(receipts.keep(receiptOf(reply)), (cause) =>
              Effect.logWarning("could not keep the receipt of a refusal", cause),
            );
          return reply;
        }),
      ),
  });
