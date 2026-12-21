import { Hasher, webCryptoHasher } from "@pokus/application";
import {
  AgentUnavailable,
  Cursor,
  CursorInvalid,
  defaultSettleTimeout,
  Forbidden,
  IdempotencyKey,
  IdempotencyKeyInFlight,
  IdempotencyKeyReused,
  PokusApi,
  ServiceFailure,
  Unauthenticated,
  type CorrelationId,
} from "@pokus/contracts";
import {
  AgentMode,
  EventSeq,
  FinishedTurn,
  HistoryEvent,
  RunId,
  Seed,
  WorkspaceDeleted,
  WorkspaceEntry,
  WorkspaceNotFound,
  type Principal,
  type WorkspaceId,
} from "@pokus/domain";
import { Context, Duration, Effect, Layer, Option, Random, Result, Schema } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { AccessIdentity, Caller, type Deployment } from "./access.ts";
import { permits, reaches, type Operation } from "./authorization.ts";
import { Ledger, ledgerOverObjects, type LedgerScope, type StoredReply } from "./ledger.ts";
import {
  ask,
  callEncoder,
  Objects,
  type ObjectUnreachable,
  type ReplyUnreadable,
} from "./objects.ts";
import { RegistryCall, RegistryRefusal } from "./registry-object.ts";
import {
  ArtifactBytesJson,
  EditOutcomeSchema,
  HistoryPageSchema,
  WorkspaceCall,
  WorkspaceRefusal,
} from "./workspace-object.ts";
import {
  ChartResponse,
  DatasetPreview,
  GraphView,
  NodeDetail,
  RunLogView,
  RunView,
  WorkspaceSummary,
} from "@pokus/contracts";

/** The deployment this server runs in, which decides what automation may do. */
export class ServedDeployment extends Context.Service<ServedDeployment, Deployment>()(
  "pokus/server/ServedDeployment",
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
const declaring =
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

// ---------------------------------------------------------------------------------------------
// Objects

const encodeWorkspaceCall = callEncoder(WorkspaceCall);
const encodeRegistryCall = callEncoder(RegistryCall);

const onWorkspace = <A, I>(id: WorkspaceId, call: WorkspaceCall, success: Schema.Codec<A, I>) =>
  Effect.flatMap(Objects, (objects) =>
    ask(objects.workspace(id, encodeWorkspaceCall(call)), success, WorkspaceRefusal),
  );

const onRegistry = <A, I>(call: RegistryCall, success: Schema.Codec<A, I>) =>
  Effect.flatMap(Objects, (objects) =>
    ask(objects.registry(encodeRegistryCall(call)), success, RegistryRefusal),
  );

// ---------------------------------------------------------------------------------------------
// Authorization

/** The caller's principal, if it may use this operation here. */
const authorize = (operation: Operation) =>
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
const entryFor = (principal: Principal, id: WorkspaceId) =>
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
const authorizeOn = (operation: Operation, id: WorkspaceId) =>
  Effect.gen(function* () {
    const principal = yield* authorize(operation);
    const entry = yield* entryFor(principal, id);
    if (entry._tag === "deleted")
      return yield* Effect.fail(new WorkspaceDeleted({ workspace: id }));
    return principal;
  });

/** The entry after a registry change, which the change's endpoint answers with. */
const entryAfter = (id: WorkspaceId) =>
  Effect.flatMap(
    declaring(
      [],
      true,
    )(onRegistry({ _tag: "entry", workspace: id }, Schema.Option(WorkspaceEntry))),
    Option.match({
      onNone: () => Effect.fail(new WorkspaceNotFound({ workspace: id })),
      onSome: Effect.succeed,
    }),
  );

// ---------------------------------------------------------------------------------------------
// Pages

const defaultPageSize = 50;

/** A page of `items`, after the item whose id the cursor holds. */
const pageOf = <T>(
  items: ReadonlyArray<T>,
  idOf: (item: T) => string,
  cursor: Option.Option<Cursor>,
  limit: Option.Option<number>,
) => {
  const size = Option.getOrElse(limit, () => defaultPageSize);
  const start = Option.match(cursor, {
    onNone: () => 0,
    onSome: (after) => items.findIndex((item) => idOf(item) === after) + 1,
  });
  if (start === 0 && Option.isSome(cursor)) return Effect.fail(new CursorInvalid());
  const page = items.slice(start, start + size);
  const last = page.at(-1);
  return Effect.succeed({
    items: page,
    next:
      start + size < items.length && last !== undefined
        ? Option.some(Cursor.make(idOf(last)))
        : Option.none<Cursor>(),
  });
};

const historyCursor = /^h([0-9]{1,9})$/;
const decodeSeq = Schema.decodeUnknownResult(EventSeq);

/** The event a history cursor continues before. */
const beforeOf = (cursor: Option.Option<Cursor>) =>
  Option.match(cursor, {
    onNone: () => Effect.succeed(Option.none<EventSeq>()),
    onSome: (text) => {
      const seq = decodeSeq(Number(historyCursor.exec(text)?.[1] ?? Number.NaN));
      return Result.isSuccess(seq)
        ? Effect.succeed(Option.some(seq.success))
        : Effect.fail(new CursorInvalid());
    },
  });

// ---------------------------------------------------------------------------------------------
// Handlers

const WorkspacesLive = HttpApiBuilder.group(PokusApi, "workspaces", (handlers) =>
  handlers
    .handle("list", ({ query }) =>
      Effect.gen(function* () {
        const principal = yield* authorize("workspaces.list");
        const status = Option.getOrElse(query.status, () => "live" as const);
        const entries = yield* declaring(
          [],
          false,
        )(onRegistry({ _tag: "entries" }, Schema.Array(WorkspaceEntry)));
        const listed = entries
          .filter((entry) => entry._tag === status && reaches(principal, entry))
          .toSorted((a, b) => {
            const at = (entry: WorkspaceEntry) =>
              entry._tag === "deleted"
                ? entry.deletedAt.epochMilliseconds
                : entry.createdAt.epochMilliseconds;
            return at(b) - at(a);
          });
        return yield* pageOf(listed, (entry) => entry.id, query.cursor, query.limit);
      }),
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const principal = yield* authorize("workspaces.create");
        // The agent's first turn does not exist yet, so a domain prompt cannot be honoured.
        if (Option.isSome(payload.prompt))
          return yield* Effect.fail(new AgentUnavailable({ reason: "not_configured" }));
        const seed = yield* Option.match(payload.seed, {
          onSome: Effect.succeed,
          onNone: () => Effect.map(Random.nextIntBetween(0, 2 ** 31), (each) => Seed.make(each)),
        });
        const entry = yield* declaring(
          ["TitleTaken"],
          true,
        )(onRegistry({ _tag: "create", title: payload.title, by: principal }, WorkspaceEntry));
        yield* declaring(
          [],
          true,
        )(onWorkspace(entry.id, { _tag: "create", seed, mode: "manual" }, Schema.Null));
        return entry;
      }),
    )
    .handle("rename", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* authorizeOn("workspaces.rename", params.id);
        yield* declaring(
          ["TitleTaken", "WorkspaceNotFound", "WorkspaceDeleted"],
          true,
        )(onRegistry({ _tag: "rename", workspace: params.id, title: payload.title }, Schema.Null));
        return yield* entryAfter(params.id);
      }),
    )
    .handle("delete", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* authorizeOn("workspaces.delete", params.id);
        yield* declaring(
          ["ConfirmationMismatch", "WorkspaceNotFound", "WorkspaceDeleted"],
          true,
        )(
          onRegistry(
            { _tag: "delete", workspace: params.id, confirmation: payload.confirmation },
            Schema.Null,
          ),
        );
        return yield* entryAfter(params.id);
      }),
    )
    .handle("restore", ({ params }) =>
      Effect.gen(function* () {
        const principal = yield* authorize("workspaces.restore");
        yield* entryFor(principal, params.id);
        yield* declaring(
          ["WorkspaceNotFound", "WorkspaceNotDeleted", "RecoveryExpired", "TitleTaken"],
          true,
        )(onRegistry({ _tag: "restore", workspace: params.id }, Schema.Null));
        return yield* entryAfter(params.id);
      }),
    )
    .handle("purge", ({ params }) =>
      Effect.gen(function* () {
        const principal = yield* authorize("workspaces.purge");
        yield* entryFor(principal, params.id);
        yield* declaring(
          ["WorkspaceNotFound", "WorkspaceNotDeleted", "NotDueForPurge"],
          true,
        )(onRegistry({ _tag: "purge", workspace: params.id }, Schema.Null));
      }),
    ),
);

const editRefused = [
  "EditLocked",
  "NotFound",
  "NameTaken",
  "NodeRejected",
  "CodeChangedSince",
  "InputCycle",
  "WorkspaceSeedProtected",
  "ParamValueRejected",
  "ParamConfigRejected",
  "LibModuleRejected",
  "LibCodeChangedSince",
  "DependencyRejected",
] as const;

const EditsLive = HttpApiBuilder.group(PokusApi, "edits", (handlers) =>
  handlers
    .handle("command", ({ params, payload }) =>
      Effect.gen(function* () {
        const by = yield* authorizeOn("edits.command", params.id);
        return yield* declaring(
          editRefused,
          true,
        )(
          onWorkspace(
            params.id,
            { _tag: "edit", actor: { _tag: "user", by }, input: payload },
            EditOutcomeSchema,
          ),
        );
      }),
    )
    .handle("undo", ({ params, payload }) =>
      Effect.gen(function* () {
        const by = yield* authorizeOn("edits.undo", params.id);
        return yield* declaring(
          ["EditLocked", "NotUndoable", "ChangedSince"],
          true,
        )(onWorkspace(params.id, { _tag: "undo", unit: payload.unit, by }, EditOutcomeSchema));
      }),
    )
    .handle("redo", ({ params }) =>
      Effect.gen(function* () {
        const by = yield* authorizeOn("edits.redo", params.id);
        return yield* declaring(
          ["EditLocked", "NothingToRedo", "ChangedSince"],
          true,
        )(onWorkspace(params.id, { _tag: "redo", by }, EditOutcomeSchema));
      }),
    )
    .handle("revert", ({ params, payload }) =>
      Effect.gen(function* () {
        const by = yield* authorizeOn("edits.revert", params.id);
        return yield* declaring(
          ["EditLocked", "EventNotFound", "NothingToRevert"],
          true,
        )(onWorkspace(params.id, { _tag: "revert", to: payload.seq, by }, EditOutcomeSchema));
      }),
    )
    .handle("mode", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* authorizeOn("edits.mode", params.id);
        const mode = yield* declaring(
          ["TurnInProgress"],
          true,
        )(onWorkspace(params.id, { _tag: "set_mode", mode: payload.mode }, AgentMode));
        return { mode };
      }),
    ),
);

const RunsLive = HttpApiBuilder.group(PokusApi, "runs", (handlers) =>
  handlers
    .handle("request", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("runs.request", params.id);
        const run = yield* declaring(
          ["NotFound", "InputsMissing"],
          true,
        )(onWorkspace(params.id, { _tag: "request_run", node: params.node }, RunId));
        return { run };
      }),
    )
    .handle("stop", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("runs.stop", params.id);
        return yield* declaring(
          ["RunNotFound", "RunAlreadyFinished"],
          true,
        )(onWorkspace(params.id, { _tag: "stop_run", run: params.run }, RunView));
      }),
    ),
);

const TurnsLive = HttpApiBuilder.group(PokusApi, "turns", (handlers) =>
  handlers
    .handle("start", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("turns.start", params.id);
        // No agent loop drives a turn yet: one started now would hold your edits forever.
        return yield* Effect.fail(new AgentUnavailable({ reason: "not_configured" }));
      }),
    )
    .handle("stop", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("turns.stop", params.id);
        return yield* declaring(
          ["TurnNotFound", "TurnAlreadyFinished"],
          true,
        )(onWorkspace(params.id, { _tag: "stop_turn", turn: params.turn }, FinishedTurn));
      }),
    ),
);

const ReadsLive = HttpApiBuilder.group(PokusApi, "reads", (handlers) =>
  handlers
    .handle("summary", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.summary", params.id);
        return yield* declaring(
          [],
          false,
        )(onWorkspace(params.id, { _tag: "summary" }, WorkspaceSummary));
      }),
    )
    .handle("settled", ({ params, query }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.settled", params.id);
        const timeout = Duration.toMillis(
          Option.getOrElse(query.timeout, () => defaultSettleTimeout),
        );
        return yield* declaring(
          ["NotSettled"],
          false,
        )(onWorkspace(params.id, { _tag: "settled", timeout }, WorkspaceSummary));
      }),
    )
    .handle("node", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.node", params.id);
        return yield* declaring(
          ["NotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "node", node: params.node }, NodeDetail));
      }),
    )
    .handle("runLog", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.runLog", params.id);
        return yield* declaring(
          ["RunNotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "run_log", run: params.run }, RunLogView));
      }),
    )
    .handle("preview", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.preview", params.id);
        return yield* declaring(
          ["DatasetNotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "preview", dataset: params.name }, DatasetPreview));
      }),
    )
    .handle("chart", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.chart", params.id);
        return yield* declaring(
          ["NotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "chart", node: params.node }, ChartResponse));
      }),
    )
    .handle("artifact", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.artifact", params.id);
        return yield* declaring(
          ["ArtifactNotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "artifact", hash: params.hash }, ArtifactBytesJson));
      }),
    )
    .handle("graph", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.graph", params.id);
        return yield* declaring([], false)(onWorkspace(params.id, { _tag: "graph" }, GraphView));
      }),
    )
    .handle("history", ({ params, query }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.history", params.id);
        const before = yield* beforeOf(query.cursor);
        const page = yield* declaring(
          [],
          false,
        )(
          onWorkspace(
            params.id,
            {
              _tag: "history",
              node: query.node,
              actor: query.actor,
              turn: query.turn,
              before,
              limit: Option.getOrElse(query.limit, () => defaultPageSize),
            },
            HistoryPageSchema,
          ),
        );
        return {
          items: page.items,
          next: Option.map(page.next, (seq) => Cursor.make(`h${seq}`)),
        };
      }),
    )
    .handle("historyEvent", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeOn("reads.historyEvent", params.id);
        return yield* declaring(
          ["EventNotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "history_event", seq: params.seq }, HistoryEvent));
      }),
    ),
);

// ---------------------------------------------------------------------------------------------
// The guard: Access on every request, then idempotency on every write

const failureResponse = <A, I>(schema: Schema.Codec<A, I>, error: A, status: number) =>
  HttpServerResponse.jsonUnsafe(Schema.encodeSync(Schema.toCodecJson(schema))(error), { status });

const unauthenticated = failureResponse(Unauthenticated, new Unauthenticated(), 401);
const forbidden = (error: Forbidden) => failureResponse(Forbidden, error, 403);

const writeMethods: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const decodeKey = Schema.decodeUnknownResult(IdempotencyKey);
const textDecoder = new TextDecoder();

/** The reply to keep for a retry: any answer below 500 whose body is all in memory. */
const replyOf = (response: HttpServerResponse.HttpServerResponse): Option.Option<StoredReply> => {
  if (response.status < 200 || response.status >= 500) return Option.none();
  const { body } = response;
  const contentType = Option.fromNullishOr(response.headers["content-type"]);
  if (body._tag === "Empty") return Option.some({ status: response.status, contentType, body: "" });
  if (body._tag === "Uint8Array")
    return Option.some({
      status: response.status,
      contentType: Option.orElse(contentType, () => Option.some(body.contentType)),
      body: textDecoder.decode(body.body),
    });
  return Option.none();
};

const replay = (reply: StoredReply) =>
  reply.body === ""
    ? HttpServerResponse.empty({ status: reply.status })
    : HttpServerResponse.text(reply.body, {
        status: reply.status,
        contentType: Option.getOrElse(reply.contentType, () => "application/json"),
      });

/**
 * Runs a write once per key: a retry with the same body gets the first reply back, the same
 * key with another body is refused, and a key still in use is refused until its request ends.
 * A reply of 500 or more frees the key, so a retry runs the write again.
 */
const idempotent = <E, R>(
  principal: Principal,
  request: HttpServerRequest.HttpServerRequest,
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.gen(function* () {
    if (!writeMethods.has(request.method)) return yield* app;
    const key = decodeKey(request.headers["idempotency-key"]);
    // A write without a valid key is refused by the endpoint's own schema.
    if (Result.isFailure(key)) return yield* app;
    const ledger = yield* Ledger;
    const hasher = yield* Hasher;
    const body = yield* Effect.orElseSucceed(request.text, () => "");
    const digest = yield* hasher.sha256(body);
    const scope: LedgerScope = {
      principal,
      operation: `${request.method} ${new URL(request.url, "http://pokus").pathname}`,
      key: key.success,
    };
    const unavailable = (cause: Internal) =>
      Effect.flatMap(Effect.flip(serviceFailure("not_applied", cause)), (failure) =>
        Effect.succeed(failureResponse(ServiceFailure, failure, 500)),
      );
    const claim = yield* Effect.result(ledger.begin(scope, digest));
    if (Result.isFailure(claim)) return yield* unavailable(claim.failure);
    switch (claim.success._tag) {
      case "replay":
        return replay(claim.success.reply);
      case "reused":
        return failureResponse(
          IdempotencyKeyReused,
          new IdempotencyKeyReused({ key: key.success }),
          422,
        );
      case "in_flight":
        return failureResponse(
          IdempotencyKeyInFlight,
          new IdempotencyKeyInFlight({ key: key.success }),
          409,
        );
      case "fresh":
        break;
    }
    const release = Effect.ignore(ledger.release(scope));
    const response = yield* Effect.onError(app, () => release);
    yield* Option.match(replyOf(response), {
      onNone: () => release,
      onSome: (reply) =>
        Effect.catch(ledger.finish(scope, reply), (cause) =>
          Effect.andThen(Effect.logWarning("could not record an idempotent reply", cause), release),
        ),
    });
    return response;
  });

/**
 * Every request passes here before routing, whatever its path or method, WebSocket upgrades
 * included: Access proves who sent it, or it is refused with nothing run. Then a write runs at
 * most once per idempotency key, and the handler gets the caller as `Caller`.
 */
const guard = HttpRouter.middleware<{ provides: Caller | Objects | ServedDeployment }>()(
  Effect.gen(function* () {
    const identity = yield* AccessIdentity;
    const ledger = yield* Ledger;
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
        return yield* idempotent(principal, request, app).pipe(
          Effect.provideService(Caller, { principal }),
          Effect.provideService(Objects, objects),
          Effect.provideService(ServedDeployment, deployment),
          Effect.provideService(Ledger, ledger),
          Effect.provideService(Hasher, hasher),
        );
      });
  }),
  { global: true },
);

/**
 * HTTP routes of the pokus server: the `PokusApi` contract under `/api/v1`, behind the guard.
 *
 * Hosts turn this Layer into a handler, with `HttpRouter.toHttpEffect` or
 * `HttpRouter.toWebHandler`, and provide how requests are identified, the objects that hold
 * the state, and the deployment.
 */
export const routes = HttpApiBuilder.layer(PokusApi).pipe(
  Layer.provide(Layer.mergeAll(WorkspacesLive, EditsLive, RunsLive, TurnsLive, ReadsLive)),
  Layer.provide(guard),
  Layer.provide(Layer.mergeAll(ledgerOverObjects, webCryptoHasher)),
  Layer.provide(HttpServer.layerServices),
);
