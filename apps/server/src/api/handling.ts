import { Forbidden, ServiceFailure, type CorrelationId } from "@pokus/contracts";
import {
  WorkspaceDeleted,
  WorkspaceEntry,
  WorkspaceNotFound,
  type Principal,
  type WorkspaceId,
} from "@pokus/domain";
import { Context, Effect, Option, Schema } from "effect";
import { Caller, type Deployment } from "../access.ts";
import { permits, reaches, type Operation } from "../authorization.ts";
import {
  ask,
  callEncoder,
  Objects,
  type ObjectUnreachable,
  type ReplyUnreadable,
} from "../objects.ts";
import type { CallKey } from "../receipts.ts";
import { RegistryCall, RegistryRefusal } from "../registry-object.ts";
import { WorkspaceCall, WorkspaceRefusal } from "../workspace-object.ts";

/*
 * What the handlers of every group share: what the guard gives them, which failures they let
 * through, how they call the objects, and how they authorize the caller.
 */

/** The deployment this server runs in, which decides what automation may do. */
export class ServedDeployment extends Context.Service<ServedDeployment, Deployment>()(
  "pokus/server/ServedDeployment",
) {}

/** The idempotency key of the request being handled, if it is a write that carries one. */
export class RequestKey extends Context.Service<RequestKey, Option.Option<CallKey>>()(
  "pokus/server/RequestKey",
) {}

// ---------------------------------------------------------------------------------------------
// Failures

const newCorrelation = Effect.sync((): CorrelationId =>
  Schema.decodeSync(ServiceFailureCorrelation)(crypto.randomUUID().replaceAll("-", "")),
);
const ServiceFailureCorrelation = ServiceFailure.fields.correlation;

type Internal = ObjectUnreachable | ReplyUnreadable | { readonly _tag: string };

/**
 * Reports a failure the caller cannot fix as a `ServiceFailure`, and logs its cause under the
 * correlation id the caller gets. Only the id crosses the wire.
 */
const serviceFailure = (outcome: ServiceFailure["outcome"], cause: Internal) =>
  Effect.flatMap(newCorrelation, (correlation) =>
    Effect.andThen(
      Effect.logError(`request failed [${correlation}]`, cause),
      Effect.fail(new ServiceFailure({ correlation, outcome })),
    ),
  );

/**
 * Keeps the failures an endpoint declares, by tag, and reports every other one as a
 * `ServiceFailure`. A write whose outcome is unknown says so: storage failed, or the object
 * could not be reached after the call left.
 */
export const declaring =
  <const Tags extends ReadonlyArray<string>>(tags: Tags, write: boolean) =>
  <A, E extends Internal, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, Extract<E, { readonly _tag: Tags[number] }> | ServiceFailure, R> =>
    Effect.catch(
      effect,
      (
        error,
      ): Effect.Effect<never, Extract<E, { readonly _tag: Tags[number] }> | ServiceFailure> => {
        const declared = (each: E): each is Extract<E, { readonly _tag: Tags[number] }> =>
          tags.includes(each._tag);
        if (declared(error)) return Effect.fail(error);
        const uncertain =
          write && (error._tag === "StorageFailure" || error._tag === "ObjectUnreachable");
        return serviceFailure(uncertain ? "unknown" : "not_applied", error);
      },
    );

/**
 * As `declaring`, for a write that carries the request's idempotency key: it also keeps
 * `IdempotencyKeyReused`, which every such write may answer.
 */
export const keyedWrite = <const Tags extends ReadonlyArray<string>>(...tags: Tags) =>
  declaring([...tags, "IdempotencyKeyReused"] as const, true);

// ---------------------------------------------------------------------------------------------
// Objects

const encodeWorkspaceCall = callEncoder(WorkspaceCall);
const encodeRegistryCall = callEncoder(RegistryCall);

export const onWorkspace = <A, I>(
  id: WorkspaceId,
  call: WorkspaceCall,
  success: Schema.Codec<A, I>,
) =>
  Effect.flatMap(Objects, (objects) =>
    ask(objects.workspace(id, encodeWorkspaceCall(call)), success, WorkspaceRefusal),
  );

export const onRegistry = <A, I>(call: RegistryCall, success: Schema.Codec<A, I>) =>
  Effect.flatMap(Objects, (objects) =>
    ask(objects.registry(encodeRegistryCall(call)), success, RegistryRefusal),
  );

// ---------------------------------------------------------------------------------------------
// Authorization

/** The caller's principal, if it may use this operation here. */
export const authorize = (operation: Operation) =>
  Effect.gen(function* () {
    const { principal } = yield* Caller;
    const deployment = yield* ServedDeployment;
    if (!permits(principal, operation, deployment))
      return yield* Effect.fail(new Forbidden({ reason: "operation" }));
    return principal;
  });

/**
 * The workspace's entry, if it exists and the caller reaches it. A workspace out of reach is
 * `WorkspaceNotFound`, exactly as one that does not exist.
 */
export const entryFor = (principal: Principal, id: WorkspaceId) =>
  Effect.gen(function* () {
    const entry = yield* declaring(
      [],
      false,
    )(onRegistry({ _tag: "entry", workspace: id }, Schema.Option(WorkspaceEntry)));
    if (Option.isNone(entry) || !reaches(principal, entry.value))
      return yield* Effect.fail(new WorkspaceNotFound({ workspace: id }));
    return entry.value;
  });

/** The caller's principal, once it may use this operation on this live workspace. */
export const authorizeOn = (operation: Operation, id: WorkspaceId) =>
  Effect.gen(function* () {
    const principal = yield* authorize(operation);
    const entry = yield* entryFor(principal, id);
    if (entry._tag === "deleted")
      return yield* Effect.fail(new WorkspaceDeleted({ workspace: id }));
    return principal;
  });
