import {
  ContentHash,
  DatasetName,
  EventSeq,
  FinishedTurn,
  HistoryEvent,
  NodeKey,
  RunId,
  RunningTurn,
  TurnId,
  WorkspaceEntry,
  WorkspaceId,
} from "@pokus/domain";
import { Schema } from "effect";
import {
  HttpApi,
  HttpApiClient,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
import {
  AgentUnavailable,
  ApiChangedSince,
  ApiConfirmationMismatch,
  ApiEditLocked,
  ApiEventNotFound,
  ApiInputsMissing,
  ApiNotDueForPurge,
  ApiNotFound,
  ApiNothingToRedo,
  ApiNothingToRevert,
  ApiNotUndoable,
  ApiRecoveryExpired,
  ApiRunAlreadyFinished,
  ApiRunNotFound,
  ApiTitleTaken,
  ApiTurnAlreadyFinished,
  ApiTurnInProgress,
  ApiTurnNotFound,
  ApiWorkspaceNotDeleted,
  ApiWorkspaceNotFound,
  anyRequest,
  anyWorkspaceRequest,
  anyWrite,
  ArtifactNotFound,
  CursorInvalid,
  DatasetNotFound,
  editRefused,
  NotSettled,
  ServiceFailure,
} from "./errors.ts";
import { Page, pageQuery, SettleTimeout, writeHeaders } from "./primitives.ts";
import {
  CommandRequest,
  CreateWorkspace,
  DeleteWorkspace,
  ModeRequest,
  RenameWorkspace,
  RevertRequest,
  StartTurn,
  UndoRequest,
} from "./requests.ts";
import {
  ArtifactBytes,
  ChartResponse,
  DatasetPreview,
  EditResult,
  GraphView,
  HistoryEntry,
  ModeView,
  NodeDetail,
  RunAccepted,
  RunLogView,
  RunView,
  WorkspaceSummary,
} from "./views.ts";

/** Every route of the API starts with this. The server serves it under its `/api` prefix. */
export const apiVersionPrefix = "/api/v1";

const workspace = { id: WorkspaceId };

/** Workspaces as the registry lists them, outside any one of them. */
export class WorkspacesGroup extends HttpApiGroup.make("workspaces").add(
  /** Live workspaces newest first, or deleted ones still recoverable. */
  HttpApiEndpoint.get("list", "/workspaces", {
    query: {
      status: Schema.OptionFromOptionalKey(Schema.Literals(["live", "deleted"])),
      ...pageQuery,
    },
    success: Page(WorkspaceEntry),
    error: [...anyRequest, CursorInvalid],
  }),
  HttpApiEndpoint.post("create", "/workspaces", {
    headers: writeHeaders,
    payload: CreateWorkspace,
    success: WorkspaceEntry.pipe(HttpApiSchema.status(201)),
    error: [...anyRequest, ...anyWrite, ApiTitleTaken, AgentUnavailable],
  }),
  HttpApiEndpoint.patch("rename", "/workspaces/:id", {
    params: workspace,
    headers: writeHeaders,
    payload: RenameWorkspace,
    success: WorkspaceEntry,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiTitleTaken],
  }),
  /** Recoverable for 7 days, then purged. */
  HttpApiEndpoint.delete("delete", "/workspaces/:id", {
    params: workspace,
    headers: writeHeaders,
    payload: DeleteWorkspace,
    success: WorkspaceEntry,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiConfirmationMismatch],
  }),
  HttpApiEndpoint.post("restore", "/workspaces/:id/restore", {
    params: workspace,
    headers: writeHeaders,
    success: WorkspaceEntry,
    error: [
      ...anyRequest,
      ...anyWrite,
      ApiWorkspaceNotFound,
      ApiWorkspaceNotDeleted,
      ApiRecoveryExpired,
      ApiTitleTaken,
    ],
  }),
  /** Removes a deleted workspace whose 7 days are up, before the alarm does. */
  HttpApiEndpoint.delete("purge", "/workspaces/:id/purge", {
    params: workspace,
    headers: writeHeaders,
    error: [
      ...anyRequest,
      ...anyWrite,
      ApiWorkspaceNotFound,
      ApiWorkspaceNotDeleted,
      ApiNotDueForPurge,
    ],
  }),
) {}

/** Edits, by you. The agent edits through its tools, inside a turn. */
export class EditsGroup extends HttpApiGroup.make("edits").add(
  HttpApiEndpoint.post("command", "/workspaces/:id/commands", {
    params: workspace,
    headers: writeHeaders,
    payload: CommandRequest,
    success: EditResult,
    error: [...anyWorkspaceRequest, ...anyWrite, ...editRefused],
  }),
  HttpApiEndpoint.post("undo", "/workspaces/:id/undo", {
    params: workspace,
    headers: writeHeaders,
    payload: UndoRequest,
    success: EditResult,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiEditLocked, ApiNotUndoable, ApiChangedSince],
  }),
  HttpApiEndpoint.post("redo", "/workspaces/:id/redo", {
    params: workspace,
    headers: writeHeaders,
    success: EditResult,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiEditLocked, ApiNothingToRedo, ApiChangedSince],
  }),
  HttpApiEndpoint.post("revert", "/workspaces/:id/revert", {
    params: workspace,
    headers: writeHeaders,
    payload: RevertRequest,
    success: EditResult,
    error: [
      ...anyWorkspaceRequest,
      ...anyWrite,
      ApiEditLocked,
      ApiEventNotFound,
      ApiNothingToRevert,
    ],
  }),
  /** Switches between Agent and Manual mode, between turns. */
  HttpApiEndpoint.put("mode", "/workspaces/:id/mode", {
    params: workspace,
    headers: writeHeaders,
    payload: ModeRequest,
    success: ModeView,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiTurnInProgress],
  }),
) {}

/** Runs you ask for or stop. Every other run starts by itself when something changes. */
export class RunsGroup extends HttpApiGroup.make("runs").add(
  /** Runs a node now, pinned or not, superseding its run in flight. */
  HttpApiEndpoint.post("request", "/workspaces/:id/nodes/:node/runs", {
    params: { ...workspace, node: NodeKey },
    headers: writeHeaders,
    success: RunAccepted.pipe(HttpApiSchema.status(202)),
    error: [...anyWorkspaceRequest, ...anyWrite, ApiNotFound, ApiInputsMissing],
  }),
  HttpApiEndpoint.delete("stop", "/workspaces/:id/runs/:run", {
    params: { ...workspace, run: RunId },
    headers: writeHeaders,
    success: RunView,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiRunNotFound, ApiRunAlreadyFinished],
  }),
) {}

/** Agent turns. The turn's tool calls and cost show in the workspace summary as it runs. */
export class TurnsGroup extends HttpApiGroup.make("turns").add(
  HttpApiEndpoint.post("start", "/workspaces/:id/turns", {
    params: workspace,
    headers: writeHeaders,
    payload: StartTurn,
    success: RunningTurn.pipe(HttpApiSchema.status(202)),
    error: [...anyWorkspaceRequest, ...anyWrite, ApiTurnInProgress, ApiNotFound, AgentUnavailable],
  }),
  /** Stops a turn. Its edits so far stay, as one unit you can undo. */
  HttpApiEndpoint.delete("stop", "/workspaces/:id/turns/:turn", {
    params: { ...workspace, turn: TurnId },
    headers: writeHeaders,
    success: FinishedTurn,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiTurnNotFound, ApiTurnAlreadyFinished],
  }),
) {}

/** Everything a client reads about one workspace. */
export class ReadsGroup extends HttpApiGroup.make("reads").add(
  HttpApiEndpoint.get("summary", "/workspaces/:id", {
    params: workspace,
    success: WorkspaceSummary,
    error: anyWorkspaceRequest,
  }),
  /**
   * Waits until the workspace is settled, then returns its summary. Fails with `NotSettled`,
   * listing what is still pending, when the timeout (default 10s, at most 30s) passes first.
   * End-to-end tests call it after every change.
   */
  HttpApiEndpoint.get("settled", "/workspaces/:id/settled", {
    params: workspace,
    query: { timeout: Schema.OptionFromOptionalKey(SettleTimeout) },
    success: WorkspaceSummary,
    error: [...anyWorkspaceRequest, NotSettled],
  }),
  HttpApiEndpoint.get("node", "/workspaces/:id/nodes/:node", {
    params: { ...workspace, node: NodeKey },
    success: NodeDetail,
    error: [...anyWorkspaceRequest, ApiNotFound],
  }),
  HttpApiEndpoint.get("runLog", "/workspaces/:id/runs/:run/log", {
    params: { ...workspace, run: RunId },
    success: RunLogView,
    error: [...anyWorkspaceRequest, ApiRunNotFound],
  }),
  HttpApiEndpoint.get("preview", "/workspaces/:id/datasets/:name/preview", {
    params: { ...workspace, name: DatasetName },
    success: DatasetPreview,
    error: [...anyWorkspaceRequest, DatasetNotFound],
  }),
  HttpApiEndpoint.get("chart", "/workspaces/:id/charts/:node", {
    params: { ...workspace, node: NodeKey },
    success: ChartResponse,
    error: [...anyWorkspaceRequest, ApiNotFound],
  }),
  /**
   * A chart option, chart payload or preview, by the hash a view gave. Content never changes
   * under a hash, so clients may cache it for good. Whole datasets are not served here.
   */
  HttpApiEndpoint.get("artifact", "/workspaces/:id/artifacts/:hash", {
    params: { ...workspace, hash: ContentHash },
    success: ArtifactBytes.pipe(HttpApiSchema.asUint8Array()),
    error: [...anyWorkspaceRequest, ArtifactNotFound],
  }),
  HttpApiEndpoint.get("graph", "/workspaces/:id/graph", {
    params: workspace,
    success: GraphView,
    error: anyWorkspaceRequest,
  }),
  /** The history, newest first, filtered by node, actor and turn. */
  HttpApiEndpoint.get("history", "/workspaces/:id/history", {
    params: workspace,
    query: {
      node: Schema.OptionFromOptionalKey(NodeKey),
      actor: Schema.OptionFromOptionalKey(Schema.Literals(["user", "agent"])),
      turn: Schema.OptionFromOptionalKey(TurnId),
      ...pageQuery,
    },
    success: Page(HistoryEntry),
    error: [...anyWorkspaceRequest, CursorInvalid],
  }),
  /** One history event in full, with each change's before and after for its diff. */
  HttpApiEndpoint.get("historyEvent", "/workspaces/:id/history/:seq", {
    params: { ...workspace, seq: EventSeq },
    success: HistoryEvent,
    error: [...anyWorkspaceRequest, ApiEventNotFound],
  }),
) {}

/** What a client needs to find its way around the API. */
export class DiscoveryGroup extends HttpApiGroup.make("discovery").add(
  /** This API as OpenAPI 3.1, generated from the same definition as the handlers. */
  HttpApiEndpoint.get("openapi", "/openapi.json", {
    success: Schema.Json,
    error: [ServiceFailure],
  }),
) {}

/**
 * The pokus HTTP API, version 1: the one way into pokus for the web app, the `pokus` CLI and
 * agents running end-to-end tests, in every stage.
 */
export class PokusApi extends HttpApi.make("pokus")
  .add(WorkspacesGroup)
  .add(EditsGroup)
  .add(RunsGroup)
  .add(TurnsGroup)
  .add(ReadsGroup)
  .add(DiscoveryGroup)
  .prefix(apiVersionPrefix)
  .annotate(OpenApi.Title, "Pokus")
  .annotate(OpenApi.Version, "1") {}

const toJson = Schema.decodeUnknownSync(Schema.Json);

/**
 * The API as an OpenAPI 3.1 document, as `GET /api/v1/openapi.json` serves it. It is plain
 * JSON by construction, so reading it as JSON cannot fail.
 */
export const openApiDocument = (): Schema.Json => toJson(OpenApi.fromApi(PokusApi));

/**
 * A typed client of the API, for the CLI, the web app and end-to-end tests. It needs an
 * `HttpClient`, which is where a caller adds its credentials.
 */
export const pokusClient = (options: { readonly baseUrl: URL | string }) =>
  HttpApiClient.make(PokusApi, options);

export type PokusClient = HttpApiClient.ForApi<typeof PokusApi>;
