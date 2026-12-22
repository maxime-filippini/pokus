import { Hasher } from "@pokus/application";
import { Forbidden, IdempotencyKey, Unauthenticated } from "@pokus/contracts";
import type { Principal } from "@pokus/domain";
import { Effect, Option, Result, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AccessIdentity, Caller } from "../access.ts";
import { Objects } from "../objects.ts";
import type { CallKey } from "../receipts.ts";
import { RequestKey, ServedDeployment } from "./handling.ts";

const failureResponse = <A, I>(schema: Schema.Codec<A, I>, error: A, status: number) =>
  HttpServerResponse.jsonUnsafe(Schema.encodeSync(Schema.toCodecJson(schema))(error), { status });

const unauthenticated = failureResponse(Unauthenticated, new Unauthenticated(), 401);
const forbidden = (error: Forbidden) => failureResponse(Forbidden, error, 403);

const writeMethods: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const decodeKey = Schema.decodeUnknownResult(IdempotencyKey);

/**
 * A write's idempotency key for the object that makes the change: the caller's key on this
 * method and path, with the digest of the body. Reads, and writes without a valid key, which
 * the endpoint's own schema refuses, have none.
 */
const callKeyOf = (principal: Principal, request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    if (!writeMethods.has(request.method)) return Option.none<CallKey>();
    const key = decodeKey(request.headers["idempotency-key"]);
    if (Result.isFailure(key)) return Option.none<CallKey>();
    const hasher = yield* Hasher;
    const body = yield* Effect.orElseSucceed(request.text, () => "");
    return Option.some<CallKey>({
      principal,
      operation: `${request.method} ${new URL(request.url, "http://pokus").pathname}`,
      key: key.success,
      digest: yield* hasher.sha256(body),
    });
  });

/**
 * Every request passes here before routing, whatever its path or method, WebSocket upgrades
 * included: Access proves who sent it, or it is refused with nothing run. The handler gets
 * the caller as `Caller`, and a write's idempotency key as `RequestKey`, which it passes to
 * the object that makes the change.
 */
export const guard = HttpRouter.middleware<{
  provides: Caller | Objects | ServedDeployment | RequestKey;
}>()(
  Effect.gen(function* () {
    const identity = yield* AccessIdentity;
    const hasher = yield* Hasher;
    const objects = yield* Objects;
    const deployment = yield* ServedDeployment;
    return (app) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const proved = yield* Effect.result(identity.identify(request));
        if (Result.isFailure(proved))
          return proved.failure._tag === "Unauthenticated"
            ? unauthenticated
            : forbidden(proved.failure);
        const principal = proved.success;
        const key = yield* Effect.provideService(callKeyOf(principal, request), Hasher, hasher);
        return yield* app.pipe(
          Effect.provideService(Caller, { principal }),
          Effect.provideService(Objects, objects),
          Effect.provideService(ServedDeployment, deployment),
          Effect.provideService(RequestKey, key),
        );
      });
  }),
  { global: true },
);
