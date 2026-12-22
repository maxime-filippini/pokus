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
import { HttpApi, HttpApiClient, HttpApiEndpoint, HttpApiSchema } from "effect/http-api";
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
} from "./errors.ts";
import { destructive, nonDestructive, operationGroup } from "./operations.ts";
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
export class WorkspacesGroup extends operationGroup(
  "workspaces",
  /** Live workspaces newest first, or deleted ones still recoverable. */
  HttpApiEndpoint.get("list", "/workspaces", {
    query: {
      status: Schema.OptionFromOptionalKey(Schema.Literals(["live", "deleted"])),
      ...pageQuery,
    },
    success: Page(WorkspaceEntry),
    error: [...anyRequest, CursorInvalid],
  }).pipe(nonDestructive),
  /**
   * Creates a workspace, in Manual mode. Without a seed the server picks one. A prompt is refused
   * with `AgentUnavailable` until the agent exists.
   */
  HttpApiEndpoint.post("create", "/workspaces", {
    headers: writeHeaders,
    payload: CreateWorkspace,
    success: WorkspaceEntry.pipe(HttpApiSchema.status(201)),
    error: [...anyRequest, ...anyWrite, ApiTitleTaken, AgentUnavailable],
  }).pipe(nonDestructive),
  /** Changes a workspace's title, which no other live workspace may have. */
  HttpApiEndpoint.patch("rename", "/workspaces/:id", {
    params: workspace,
    headers: writeHeaders,
    payload: RenameWorkspace,
    success: WorkspaceEntry,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiTitleTaken],
  }).pipe(nonDestructive),
  /** Deletes a workspace, given its title typed back. Recoverable for 7 days, then purged. */
  HttpApiEndpoint.delete("delete", "/workspaces/:id", {
    params: workspace,
    headers: writeHeaders,
    payload: DeleteWorkspace,
    success: WorkspaceEntry,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiConfirmationMismatch],
  }).pipe(destructive),
  /** Brings a deleted workspace back within its 7 days, if no live workspace took its title. */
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
  }).pipe(destructive),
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
  }).pipe(destructive),
) {}

/** Edits, by you. The agent edits through its tools, inside a turn. */
export class EditsGroup extends operationGroup(
  "edits",
  /**
   * Makes one edit to the nodes, params, lib modules or packages. Refused with `EditLocked`
   * while a turn runs, and in Agent mode when it saves code.
   */
  HttpApiEndpoint.post("command", "/workspaces/:id/commands", {
    params: workspace,
    headers: writeHeaders,
    payload: CommandRequest,
    success: EditResult,
    error: [...anyWorkspaceRequest, ...anyWrite, ...editRefused],
  }).pipe(nonDestructive),
  /**
   * Undoes one of your edits or one agent turn, by default the latest. Refused with
   * `ChangedSince` when a later change touched the same thing.
   */
  HttpApiEndpoint.post("undo", "/workspaces/:id/undo", {
    params: workspace,
    headers: writeHeaders,
    payload: UndoRequest,
    success: EditResult,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiEditLocked, ApiNotUndoable, ApiChangedSince],
  }).pipe(nonDestructive),
  /** Redoes what was undone last. A new edit leaves nothing to redo. */
  HttpApiEndpoint.post("redo", "/workspaces/:id/redo", {
    params: workspace,
    headers: writeHeaders,
    success: EditResult,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiEditLocked, ApiNothingToRedo, ApiChangedSince],
  }).pipe(nonDestructive),
  /**
   * Puts everything back to how it was just after one history event. The later events stay in
   * the history, and undo reverses the revert.
   */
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
  }).pipe(nonDestructive),
  /** Switches between Agent and Manual mode, between turns. */
  HttpApiEndpoint.put("mode", "/workspaces/:id/mode", {
    params: workspace,
    headers: writeHeaders,
    payload: ModeRequest,
    success: ModeView,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiTurnInProgress],
  }).pipe(nonDestructive),
) {}

/** Runs you ask for or stop. Every other run starts by itself when something changes. */
export class RunsGroup extends operationGroup(
  "runs",
  /** Runs a node now, pinned or not, superseding its run in flight. */
  HttpApiEndpoint.post("request", "/workspaces/:id/nodes/:node/runs", {
    params: { ...workspace, node: NodeKey },
    headers: writeHeaders,
    success: RunAccepted.pipe(HttpApiSchema.status(202)),
    error: [...anyWorkspaceRequest, ...anyWrite, ApiNotFound, ApiInputsMissing],
  }).pipe(nonDestructive),
  /** Stops a run in flight. Its node then waits until you ask for a run or edit again. */
  HttpApiEndpoint.delete("stop", "/workspaces/:id/runs/:run", {
    params: { ...workspace, run: RunId },
    headers: writeHeaders,
    success: RunView,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiRunNotFound, ApiRunAlreadyFinished],
  }).pipe(nonDestructive),
) {}

/** Agent turns. The turn's tool calls and cost show in the workspace summary as it runs. */
export class TurnsGroup extends operationGroup(
  "turns",
  /**
   * Gives the agent a prompt, from the chat or on one node. Refused with `AgentUnavailable`
   * until the agent exists.
   */
  HttpApiEndpoint.post("start", "/workspaces/:id/turns", {
    params: workspace,
    headers: writeHeaders,
    payload: StartTurn,
    success: RunningTurn.pipe(HttpApiSchema.status(202)),
    error: [...anyWorkspaceRequest, ...anyWrite, ApiTurnInProgress, ApiNotFound, AgentUnavailable],
  }).pipe(nonDestructive),
  /** Stops a turn. Its edits so far stay, as one unit you can undo. */
  HttpApiEndpoint.delete("stop", "/workspaces/:id/turns/:turn", {
    params: { ...workspace, turn: TurnId },
    headers: writeHeaders,
    success: FinishedTurn,
    error: [...anyWorkspaceRequest, ...anyWrite, ApiTurnNotFound, ApiTurnAlreadyFinished],
  }).pipe(nonDestructive),
) {}

/** Everything a client reads about one workspace. */
export class ReadsGroup extends operationGroup(
  "reads",
  /** The workspace at a glance: its mode, nodes, params, runs in flight and latest turn. */
  HttpApiEndpoint.get("summary", "/workspaces/:id", {
    params: workspace,
    success: WorkspaceSummary,
    error: anyWorkspaceRequest,
  }).pipe(nonDestructive),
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
  }).pipe(nonDestructive),
  /** One node in full: its code, whether it is fresh, what it writes and its last 20 runs. */
  HttpApiEndpoint.get("node", "/workspaces/:id/nodes/:node", {
    params: { ...workspace, node: NodeKey },
    success: NodeDetail,
    error: [...anyWorkspaceRequest, ApiNotFound],
  }).pipe(nonDestructive),
  /** The end of a run's log, at most 64 KiB. A run in flight or cancelled has none. */
  HttpApiEndpoint.get("runLog", "/workspaces/:id/runs/:run/log", {
    params: { ...workspace, run: RunId },
    success: RunLogView,
    error: [...anyWorkspaceRequest, ApiRunNotFound],
  }).pipe(nonDestructive),
  /** The first rows of a dataset's current version, at most 200, with its columns and writer. */
  HttpApiEndpoint.get("preview", "/workspaces/:id/datasets/:name/preview", {
    params: { ...workspace, name: DatasetName },
    success: DatasetPreview,
    error: [...anyWorkspaceRequest, DatasetNotFound],
  }).pipe(nonDestructive),
  /**
   * What a chart is drawn from: the hash of its option and, once ready, of its data, to fetch
   * with `artifact`. Empty until the chart has succeeded once.
   */
  HttpApiEndpoint.get("chart", "/workspaces/:id/charts/:node", {
    params: { ...workspace, node: NodeKey },
    success: ChartResponse,
    error: [...anyWorkspaceRequest, ApiNotFound],
  }).pipe(nonDestructive),
  /**
   * A chart option, chart payload or preview, by the hash a view gave. Content never changes
   * under a hash, so clients may cache it for good. Whole datasets are not served here.
   */
  HttpApiEndpoint.get("artifact", "/workspaces/:id/artifacts/:hash", {
    params: { ...workspace, hash: ContentHash },
    success: ArtifactBytes.pipe(HttpApiSchema.asUint8Array()),
    error: [...anyWorkspaceRequest, ArtifactNotFound],
  }).pipe(nonDestructive),
  /** Every node with the datasets it reads and writes, which are the edges of the graph. */
  HttpApiEndpoint.get("graph", "/workspaces/:id/graph", {
    params: workspace,
    success: GraphView,
    error: anyWorkspaceRequest,
  }).pipe(nonDestructive),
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
  }).pipe(nonDestructive),
  /** One history event in full, with each change's before and after for its diff. */
  HttpApiEndpoint.get("historyEvent", "/workspaces/:id/history/:seq", {
    params: { ...workspace, seq: EventSeq },
    success: HistoryEvent,
    error: [...anyWorkspaceRequest, ApiEventNotFound],
  }).pipe(nonDestructive),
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
  .prefix(apiVersionPrefix) {}

/**
 * A typed client of the API, for the CLI, the web app and end-to-end tests. It needs an
 * `HttpClient`, which is where a caller adds its credentials.
 */
export const pokusClient = (options: { readonly baseUrl: URL | string }) =>
  HttpApiClient.make(PokusApi, options);

export type PokusClient = HttpApiClient.ForApi<typeof PokusApi>;
