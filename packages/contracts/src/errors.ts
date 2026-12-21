import {
  ChangedSince,
  CodeChangedSince,
  ConfirmationMismatch,
  DependencyRejected,
  EditLocked,
  EventNotFound,
  InputCycle,
  InputsMissing,
  LibCodeChangedSince,
  LibModuleRejected,
  NameTaken,
  NodeRejected,
  NotDueForPurge,
  NotFound,
  NothingToRedo,
  NothingToRevert,
  NotUndoable,
  ParamConfigRejected,
  ParamValueRejected,
  RecoveryExpired,
  RunAlreadyFinished,
  RunNotFound,
  TitleTaken,
  TurnAlreadyFinished,
  TurnInProgress,
  TurnNotFound,
  WorkspaceDeleted,
  WorkspaceNotDeleted,
  WorkspaceNotFound,
  WorkspaceSeedProtected,
  ContentHash,
  DatasetName,
  NodeKey,
  RunId,
  TurnId,
} from "@pokus/domain";
import { Schema } from "effect";
import { HttpApiSchema } from "effect/http-api";
import { IdempotencyKey } from "./primitives.ts";

/*
 * The domain's failures keep their tags and fields on the wire, so a client matches on the
 * same `_tag` the domain uses. Each gets one HTTP status here, and only here:
 *
 * - 404: what the request names does not exist.
 * - 409: the request conflicts with the workspace as it is now. Reload, then retry or not.
 * - 410: it existed, and its time is up.
 * - 422: the request is well formed but breaks a rule. Change it before retrying.
 *
 * Failures that only a bug can cause, such as a generated key used twice, never reach the
 * wire: the server reports them as `ServiceFailure`.
 */

export const ApiNotFound = NotFound.pipe(HttpApiSchema.status(404));
export const ApiWorkspaceNotFound = WorkspaceNotFound.pipe(HttpApiSchema.status(404));
export const ApiRunNotFound = RunNotFound.pipe(HttpApiSchema.status(404));
export const ApiTurnNotFound = TurnNotFound.pipe(HttpApiSchema.status(404));
export const ApiEventNotFound = EventNotFound.pipe(HttpApiSchema.status(404));

export const ApiNameTaken = NameTaken.pipe(HttpApiSchema.status(409));
export const ApiTitleTaken = TitleTaken.pipe(HttpApiSchema.status(409));
export const ApiCodeChangedSince = CodeChangedSince.pipe(HttpApiSchema.status(409));
export const ApiLibCodeChangedSince = LibCodeChangedSince.pipe(HttpApiSchema.status(409));
export const ApiChangedSince = ChangedSince.pipe(HttpApiSchema.status(409));
export const ApiEditLocked = EditLocked.pipe(HttpApiSchema.status(409));
export const ApiTurnInProgress = TurnInProgress.pipe(HttpApiSchema.status(409));
export const ApiTurnAlreadyFinished = TurnAlreadyFinished.pipe(HttpApiSchema.status(409));
export const ApiRunAlreadyFinished = RunAlreadyFinished.pipe(HttpApiSchema.status(409));
export const ApiWorkspaceDeleted = WorkspaceDeleted.pipe(HttpApiSchema.status(409));
export const ApiWorkspaceNotDeleted = WorkspaceNotDeleted.pipe(HttpApiSchema.status(409));
export const ApiNotDueForPurge = NotDueForPurge.pipe(HttpApiSchema.status(409));
export const ApiNotUndoable = NotUndoable.pipe(HttpApiSchema.status(409));
export const ApiNothingToRedo = NothingToRedo.pipe(HttpApiSchema.status(409));
export const ApiNothingToRevert = NothingToRevert.pipe(HttpApiSchema.status(409));

export const ApiRecoveryExpired = RecoveryExpired.pipe(HttpApiSchema.status(410));

export const ApiNodeRejected = NodeRejected.pipe(HttpApiSchema.status(422));
export const ApiInputCycle = InputCycle.pipe(HttpApiSchema.status(422));
export const ApiInputsMissing = InputsMissing.pipe(HttpApiSchema.status(422));
export const ApiWorkspaceSeedProtected = WorkspaceSeedProtected.pipe(HttpApiSchema.status(422));
export const ApiParamValueRejected = ParamValueRejected.pipe(HttpApiSchema.status(422));
export const ApiParamConfigRejected = ParamConfigRejected.pipe(HttpApiSchema.status(422));
export const ApiLibModuleRejected = LibModuleRejected.pipe(HttpApiSchema.status(422));
export const ApiDependencyRejected = DependencyRejected.pipe(HttpApiSchema.status(422));
export const ApiConfirmationMismatch = ConfirmationMismatch.pipe(HttpApiSchema.status(422));

/** An id the server gives a failed request, to find it in the logs. It names nothing private. */
export const CorrelationId = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z_-]{8,64}$/)).pipe(
  Schema.brand("CorrelationId"),
);
export type CorrelationId = typeof CorrelationId.Type;

/**
 * The server failed for a reason the caller cannot fix: storage, the runner, or a bug.
 * `outcome` says whether the request may have taken effect. A write that may have taken
 * effect is safe to retry with the same `Idempotency-Key`, which returns its first answer.
 */
export class ServiceFailure extends Schema.TaggedError<ServiceFailure>()(
  "ServiceFailure",
  {
    correlation: CorrelationId,
    outcome: Schema.Literals(["not_applied", "unknown"]),
  },
  { httpApiStatus: 500 },
) {}

/**
 * The key was used before for the same operation with a different payload. Nothing changed.
 * Use a new key for a new request.
 */
export class IdempotencyKeyReused extends Schema.TaggedError<IdempotencyKeyReused>()(
  "IdempotencyKeyReused",
  { key: IdempotencyKey },
  { httpApiStatus: 422 },
) {}

/** A request with the same key is still being processed. Retry it once that one answers. */
export class IdempotencyKeyInFlight extends Schema.TaggedError<IdempotencyKeyInFlight>()(
  "IdempotencyKeyInFlight",
  { key: IdempotencyKey },
  { httpApiStatus: 409 },
) {}

/** The cursor did not come from this list, or the list changed shape. Start from the top. */
export class CursorInvalid extends Schema.TaggedError<CursorInvalid>()(
  "CursorInvalid",
  {},
  { httpApiStatus: 400 },
) {}

/** No node writes that dataset now, so it has no preview. */
export class DatasetNotFound extends Schema.TaggedError<DatasetNotFound>()(
  "DatasetNotFound",
  { dataset: DatasetName },
  { httpApiStatus: 404 },
) {}

/** The workspace holds no such chart option, payload or preview. */
export class ArtifactNotFound extends Schema.TaggedError<ArtifactNotFound>()(
  "ArtifactNotFound",
  { hash: ContentHash },
  { httpApiStatus: 404 },
) {}

/**
 * The agent cannot take a turn: it is not set up yet, or the gateway's monthly spend limit
 * was reached. Manual mode keeps working.
 */
export class AgentUnavailable extends Schema.TaggedError<AgentUnavailable>()(
  "AgentUnavailable",
  { reason: Schema.Literals(["not_configured", "spend_limit"]) },
  { httpApiStatus: 503 },
) {}

/** What a workspace still waits for before it is settled. */
export const Pending = Schema.Struct({
  /** Runs in flight. */
  running: Schema.Array(RunId),
  /** Nodes that rebuild automatically and are about to run. */
  ready: Schema.Array(NodeKey),
  /** The agent turn still running, if any. */
  turn: Schema.Option(TurnId),
  /** Chart payloads still to project. */
  projections: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type Pending = typeof Pending.Type;

/** The workspace did not settle within the timeout. Poll again, or look at what is pending. */
export class NotSettled extends Schema.TaggedError<NotSettled>()(
  "NotSettled",
  { pending: Pending },
  { httpApiStatus: 408 },
) {}

/**
 * The request carries no valid Cloudflare Access proof: none at all, or one that is expired,
 * signed by another key, or meant for another application. Nothing ran. Sign in again, or
 * check the service token.
 */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()(
  "Unauthenticated",
  {},
  { httpApiStatus: 401 },
) {}

/**
 * The caller may not do this. `identity`: Access let in someone pokus does not know.
 * `operation`: this caller may not use this operation on this stage, such as automation
 * deleting a workspace in production. Nothing changed.
 */
export class Forbidden extends Schema.TaggedError<Forbidden>()(
  "Forbidden",
  { reason: Schema.Literals(["identity", "operation"]) },
  { httpApiStatus: 403 },
) {}

/** What any request can fail with, whatever it asks. */
export const anyRequest = [ServiceFailure, Unauthenticated, Forbidden] as const;

/** What any request about one workspace can fail with. */
export const anyWorkspaceRequest = [
  ...anyRequest,
  ApiWorkspaceNotFound,
  ApiWorkspaceDeleted,
] as const;

/** What any write can fail with, on top of what the request itself can. */
export const anyWrite = [IdempotencyKeyReused, IdempotencyKeyInFlight] as const;

/** Every way an edit can be refused, as `editWorkspace` refuses it. */
export const editRefused = [
  ApiEditLocked,
  ApiNotFound,
  ApiNameTaken,
  ApiNodeRejected,
  ApiCodeChangedSince,
  ApiInputCycle,
  ApiWorkspaceSeedProtected,
  ApiParamValueRejected,
  ApiParamConfigRejected,
  ApiLibModuleRejected,
  ApiLibCodeChangedSince,
  ApiDependencyRejected,
] as const;
