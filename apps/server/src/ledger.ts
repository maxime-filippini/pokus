import { IdempotencyKey } from "@pokus/contracts";
import { Principal } from "@pokus/domain";
import { StorageFailure } from "@pokus/application";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { ask, callEncoder, Objects, ObjectUnreachable, ReplyUnreadable } from "./objects.ts";
import { CallInvalid, encodeReply } from "./workspace-object.ts";

/**
 * How long a key is remembered after its first use. A retry after that runs the request
 * again.
 */
export const keyLifetime = Duration.hours(24);

/**
 * How long a request may hold its key while it runs. A key held longer belongs to a request
 * whose Worker went away, and the next retry takes it over.
 */
export const keyLease = Duration.minutes(1);

/** One key, as one principal used it on one operation. */
export const LedgerScope = Schema.Struct({
  principal: Principal,
  /** The method and path, such as `POST /api/v1/workspaces/w_…/commands`. */
  operation: Schema.String.check(Schema.isMaxLength(512)),
  key: IdempotencyKey,
});
export type LedgerScope = typeof LedgerScope.Type;

/** A response as the ledger replays it. Writes answer JSON or nothing, so the body is text. */
export const StoredReply = Schema.Struct({
  status: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 499 })),
  contentType: Schema.Option(Schema.String),
  body: Schema.String,
});
export type StoredReply = typeof StoredReply.Type;

/** SHA-256 of a request body, in hex. */
export const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const LedgerRow = Schema.Union([
  Schema.TaggedStruct("in_flight", {
    digest: Digest,
    until: Schema.Number,
    expires: Schema.Number,
  }),
  Schema.TaggedStruct("done", { digest: Digest, reply: StoredReply, expires: Schema.Number }),
]);
type LedgerRow = typeof LedgerRow.Type;
const rowJson = Schema.fromJsonString(Schema.toCodecJson(LedgerRow));
const encodeRow = Schema.encodeSync(rowJson);
const decodeRow = Schema.decodeUnknownResult(rowJson);

/** What a request may do with its key. */
export const Claim = Schema.Union([
  /** Run the request, then `finish` or `release` the key. */
  Schema.TaggedStruct("fresh", {}),
  /** The request ran already: answer with its reply. */
  Schema.TaggedStruct("replay", { reply: StoredReply }),
  /** The key was used with another body. */
  Schema.TaggedStruct("reused", {}),
  /** A request with this key is still running. */
  Schema.TaggedStruct("in_flight", {}),
]);
export type Claim = typeof Claim.Type;

/**
 * The ledger's rows as stored, by id: one per scope, each with the time it expires in epoch
 * milliseconds. Rows are text, so storage never depends on the ledger's types.
 */
export class LedgerRows extends Context.Service<
  LedgerRows,
  {
    readonly get: (id: string) => Effect.Effect<Option.Option<string>, StorageFailure>;
    readonly put: (id: string, row: string, expires: number) => Effect.Effect<void, StorageFailure>;
    readonly remove: (id: string) => Effect.Effect<void, StorageFailure>;
    /** Removes every row that expired before this time. */
    readonly sweep: (now: number) => Effect.Effect<void, StorageFailure>;
  }
>()("pokus/server/LedgerRows") {}

const idOf = (scope: LedgerScope) => JSON.stringify([scope.principal, scope.operation, scope.key]);

/**
 * Opens the idempotency ledger: which keys each principal used on each operation, with the
 * digest of the body and, once it answered, the reply. Calls run one at a time, so two
 * requests with the same key never both run.
 */
export const openLedger = Effect.gen(function* () {
  const rows = yield* LedgerRows;
  const lock = yield* Semaphore.make(1);
  const locked = lock.withPermits(1);

  const read = (id: string) =>
    Effect.map(rows.get(id), (row) =>
      Option.flatMap(row, (json) => Result.getSuccess(decodeRow(json))),
    );
  const write = (id: string, row: LedgerRow) => rows.put(id, encodeRow(row), row.expires);

  return {
    /** Claims the key for a request with this body. */
    begin: (scope: LedgerScope, digest: string) =>
      locked(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          yield* rows.sweep(now);
          const id = idOf(scope);
          const row = yield* read(id);
          const take = Effect.as(
            write(id, {
              _tag: "in_flight",
              digest,
              until: now + Duration.toMillis(keyLease),
              expires: now + Duration.toMillis(keyLifetime),
            }),
            { _tag: "fresh" } as const,
          );
          if (Option.isNone(row)) return yield* take;
          const held = row.value;
          if (held.digest !== digest) return { _tag: "reused" } as const;
          if (held._tag === "done") return { _tag: "replay", reply: held.reply } as const;
          return held.until > now ? ({ _tag: "in_flight" } as const) : yield* take;
        }),
      ),
    /** Records the reply of the request that holds the key. */
    finish: (scope: LedgerScope, reply: StoredReply) =>
      locked(
        Effect.gen(function* () {
          const id = idOf(scope);
          const row = yield* read(id);
          for (const held of Option.toArray(row))
            if (held._tag === "in_flight")
              yield* write(id, { _tag: "done", digest: held.digest, reply, expires: held.expires });
        }),
      ),
    /** Frees the key: the request failed in a way a retry should run again. */
    release: (scope: LedgerScope) =>
      locked(
        Effect.gen(function* () {
          const id = idOf(scope);
          const row = yield* read(id);
          if (Option.exists(row, (held) => held._tag === "in_flight")) yield* rows.remove(id);
        }),
      ),
  };
});

export type LedgerSession = Effect.Success<typeof openLedger>;

/** One call to the ledger's object, as JSON text over Durable Object RPC. */
export const LedgerCall = Schema.Union([
  Schema.TaggedStruct("begin", { scope: LedgerScope, digest: Digest }),
  Schema.TaggedStruct("finish", { scope: LedgerScope, reply: StoredReply }),
  Schema.TaggedStruct("release", { scope: LedgerScope }),
]);
export type LedgerCall = typeof LedgerCall.Type;

/** Why the ledger refused a call: only storage can fail it. */
export const LedgerRefusal = StorageFailure;

const encodeLedgerCall = callEncoder(LedgerCall);
const encodeLedgerRefusal = Schema.encodeSync(Schema.toCodecJson(LedgerRefusal));
const encodeInvalid = Schema.encodeSync(Schema.toCodecJson(CallInvalid));
const decodeLedgerCall = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.toCodecJson(LedgerCall)),
);

const answer = <A, I>(schema: Schema.Codec<A, I>, effect: Effect.Effect<A, StorageFailure>) =>
  Effect.match(effect, {
    onSuccess: (value) =>
      encodeReply({ _tag: "done", value: Schema.encodeSync(Schema.toCodecJson(schema))(value) }),
    onFailure: (error) => encodeReply({ _tag: "refused", error: encodeLedgerRefusal(error) }),
  });

/** Answers one call to the ledger, as its object receives it. */
export const handleLedgerCall = (ledger: LedgerSession, json: string): Effect.Effect<string> => {
  const decoded = decodeLedgerCall(json);
  if (Result.isFailure(decoded))
    return Effect.succeed(
      encodeReply({
        _tag: "refused",
        error: encodeInvalid(new CallInvalid({ reason: decoded.failure.message })),
      }),
    );
  const call = decoded.success;
  switch (call._tag) {
    case "begin":
      return answer(Claim, ledger.begin(call.scope, call.digest));
    case "finish":
      return answer(Schema.Null, Effect.as(ledger.finish(call.scope, call.reply), null));
    case "release":
      return answer(Schema.Null, Effect.as(ledger.release(call.scope), null));
  }
};

/** Opens the ledger on the rows its host stores. Its object answers `call`. */
export const openLedgerObject = Effect.map(openLedger, (ledger) => ({
  call: (json: string) => handleLedgerCall(ledger, json),
}));

/** The ledger as the server uses it. */
export class Ledger extends Context.Service<
  Ledger,
  {
    readonly begin: (
      scope: LedgerScope,
      digest: string,
    ) => Effect.Effect<Claim, StorageFailure | ObjectUnreachable | ReplyUnreadable>;
    readonly finish: (
      scope: LedgerScope,
      reply: StoredReply,
    ) => Effect.Effect<void, StorageFailure | ObjectUnreachable | ReplyUnreadable>;
    readonly release: (
      scope: LedgerScope,
    ) => Effect.Effect<void, StorageFailure | ObjectUnreachable | ReplyUnreadable>;
  }
>()("pokus/server/Ledger") {}

/** The ledger, reached through its object. */
export const ledgerOverObjects = Layer.effect(
  Ledger,
  Effect.map(Objects, (objects) => {
    const send = (call: LedgerCall) => objects.ledger(encodeLedgerCall(call));
    return Ledger.of({
      begin: (scope, digest) => ask(send({ _tag: "begin", scope, digest }), Claim, LedgerRefusal),
      finish: (scope, reply) =>
        Effect.asVoid(ask(send({ _tag: "finish", scope, reply }), Schema.Null, LedgerRefusal)),
      release: (scope) =>
        Effect.asVoid(ask(send({ _tag: "release", scope }), Schema.Null, LedgerRefusal)),
    });
  }),
);

/** Ledger rows kept in memory, for tests. */
export const memoryLedgerRows = Layer.effect(
  LedgerRows,
  Effect.map(
    Ref.make<ReadonlyMap<string, { readonly row: string; readonly expires: number }>>(new Map()),
    (rows) =>
      LedgerRows.of({
        get: (id) =>
          Effect.map(Ref.get(rows), (all) =>
            Option.map(Option.fromNullishOr(all.get(id)), (each) => each.row),
          ),
        put: (id, row, expires) =>
          Ref.update(rows, (all) => new Map([...all, [id, { row, expires }]])),
        remove: (id) => Ref.update(rows, (all) => new Map([...all].filter(([key]) => key !== id))),
        sweep: (now) =>
          Ref.update(rows, (all) => new Map([...all].filter(([, each]) => each.expires > now))),
      }),
  ),
);
