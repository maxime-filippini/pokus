import {
  ArtifactBytes,
  ArtifactNotFound,
  ChartResponse,
  DatasetNotFound as ApiDatasetNotFound,
  DatasetPreview,
  GraphView,
  HistoryEntry,
  IdempotencyKeyReused,
  maxArtifactSize,
  maxPageSize,
  NodeDetail,
  NotSettled,
  PreviewTable,
  RunLogView,
  RunView,
  WorkspaceSummary,
} from "@pokus/contracts";
import {
  Alarm,
  ArtifactStore,
  contentHashOf,
  Created,
  EditInput,
  fakeRunner,
  fakeSource,
  openWorkspace,
  Receipts,
  RunnerUnavailable,
  RuntimeImage,
  StorageFailure,
  ulidIds,
  webCryptoHasher,
  WorkspaceAlreadyCreated,
  WorkspaceLog,
  WorkspaceNotCreated,
  type Receipt,
  type Receipting,
  type WorkspaceSession,
} from "@pokus/application";
import {
  Actor,
  AgentMode,
  ChangedSince,
  ChangeSummary,
  CodeChangedSince,
  ContentHash,
  DatasetName,
  DependencyRejected,
  Dependencies,
  EditLocked,
  EventNotFound,
  EventSeq,
  FinishedRun,
  FinishedTurn,
  HistoryEvent,
  InputCycle,
  InputsMissing,
  KeyTaken,
  latestUndoable,
  LibCodeChangedSince,
  LibModule,
  LibModuleRejected,
  Microdollars,
  NameTaken,
  Node,
  NodeKey,
  NodeRejected,
  NothingToRedo,
  NothingToRevert,
  NotFound,
  NotUndoable,
  Param,
  ParamConfigRejected,
  Principal,
  ParamValueRejected,
  RunAlreadyFinished,
  RunId,
  RunningRun,
  RunNotFound,
  RunReport,
  RuntimeVersion,
  Seed,
  servesArtifact,
  ToolCall,
  Turn,
  TurnAlreadyFinished,
  TurnFailure,
  TurnId,
  TurnInProgress,
  TurnNotFound,
  TurnNotRunning,
  TurnOrigin,
  UndoUnit,
  WorkspaceId,
  WorkspaceSeedProtected,
  type Workspace,
} from "@pokus/domain";
import {
  Array as Arr,
  Duration,
  Effect,
  Layer,
  Option,
  Order,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { answerOnce, CallKey, type Replies } from "./receipts.ts";
import { graphOf, historyEntryOf, nodeDetailOf, runView, summaryOf } from "./views.ts";

/** A write's idempotency key, absent for calls that come from inside pokus. */
export const keyed = Schema.OptionFromOptionalKey(CallKey);

/**
 * One call to a workspace's object. Durable Object RPC carries it as JSON text, so domain
 * values cross it in their schema's JSON form and never by structured clone.
 *
 * Writes carry the principal behind them, and the API's writes their idempotency key, which
 * the object keeps with the change: see `answerOnce`. Reads answer with the API's views, so
 * the object reads its workspace once per request and only the view crosses RPC.
 */
export const WorkspaceCall = Schema.Union([
  Schema.TaggedStruct("create", { seed: Seed, mode: AgentMode }),
  Schema.TaggedStruct("edit", { actor: Actor, input: EditInput, key: keyed }),
  /** None undoes the latest unit, or changes nothing when there is none. */
  Schema.TaggedStruct("undo", { unit: Schema.Option(UndoUnit), by: Principal, key: keyed }),
  Schema.TaggedStruct("redo", { by: Principal, key: keyed }),
  Schema.TaggedStruct("revert", { to: EventSeq, by: Principal, key: keyed }),
  Schema.TaggedStruct("set_mode", { mode: AgentMode, key: keyed }),
  Schema.TaggedStruct("start_turn", { origin: TurnOrigin, by: Principal, key: keyed }),
  Schema.TaggedStruct("change_turn", {
    turn: TurnId,
    change: Schema.Union([
      Schema.TaggedStruct("cost", { amount: Microdollars }),
      Schema.TaggedStruct("tool_call", { call: ToolCall }),
      Schema.TaggedStruct("complete", {}),
      Schema.TaggedStruct("fail", { reason: TurnFailure }),
      Schema.TaggedStruct("stop", {}),
    ]),
  }),
  /** Stops a running turn and answers with it, finished. */
  Schema.TaggedStruct("stop_turn", { turn: TurnId, key: keyed }),
  Schema.TaggedStruct("request_run", { node: NodeKey, key: keyed }),
  /** Stops a run and answers with it, finished. */
  Schema.TaggedStruct("stop_run", { run: RunId, key: keyed }),
  Schema.TaggedStruct("receive_report", { run: RunId, report: RunReport }),
  Schema.TaggedStruct("pending", {}),
  Schema.TaggedStruct("fingerprint", {}),
  Schema.TaggedStruct("summary", {}),
  /** Waits up to `timeout` milliseconds for the workspace to settle. */
  Schema.TaggedStruct("settled", {
    timeout: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30_000 })),
  }),
  Schema.TaggedStruct("node", { node: NodeKey }),
  Schema.TaggedStruct("run_log", { run: RunId }),
  Schema.TaggedStruct("preview", { dataset: DatasetName }),
  Schema.TaggedStruct("chart", { node: NodeKey }),
  Schema.TaggedStruct("artifact", { hash: ContentHash }),
  Schema.TaggedStruct("graph", {}),
  Schema.TaggedStruct("history", {
    node: Schema.Option(NodeKey),
    actor: Schema.Option(Schema.Literals(["user", "agent"])),
    turn: Schema.Option(TurnId),
    before: Schema.Option(EventSeq),
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxPageSize })),
  }),
  Schema.TaggedStruct("history_event", { seq: EventSeq }),
]);
export type WorkspaceCall = typeof WorkspaceCall.Type;

/** Why a workspace refused a call. Nothing changed, except perhaps for `StorageFailure`. */
export const WorkspaceRefusal = Schema.Union([
  IdempotencyKeyReused,
  EditLocked,
  TurnNotRunning,
  NotFound,
  NameTaken,
  KeyTaken,
  NodeRejected,
  CodeChangedSince,
  InputCycle,
  WorkspaceSeedProtected,
  ParamValueRejected,
  ParamConfigRejected,
  LibModuleRejected,
  LibCodeChangedSince,
  DependencyRejected,
  NotUndoable,
  ChangedSince,
  NothingToRedo,
  EventNotFound,
  NothingToRevert,
  TurnInProgress,
  TurnNotFound,
  TurnAlreadyFinished,
  InputsMissing,
  RunNotFound,
  RunAlreadyFinished,
  ApiDatasetNotFound,
  ArtifactNotFound,
  NotSettled,
  WorkspaceNotCreated,
  WorkspaceAlreadyCreated,
  RunnerUnavailable,
  StorageFailure,
]);
export type WorkspaceRefusal = typeof WorkspaceRefusal.Type;

/** A call the object could not read. It is a bug in the caller. */
export class CallInvalid extends Schema.TaggedError<CallInvalid>()("CallInvalid", {
  reason: Schema.String,
}) {}

/** An object's answer: the call's value, or why it was refused, each in its JSON form. */
export const ObjectReply = Schema.Union([
  Schema.TaggedStruct("done", { value: Schema.Json }),
  Schema.TaggedStruct("refused", { error: Schema.Json }),
]);
export type ObjectReply = typeof ObjectReply.Type;

const replyJson = Schema.fromJsonString(ObjectReply);
export const encodeReply = Schema.encodeSync(replyJson);
export const decodeReply = Schema.decodeUnknownResult(replyJson);

export const EditOutcomeSchema = Schema.Struct({
  seq: Schema.Option(EventSeq),
  changes: Schema.Array(ChangeSummary),
  created: Schema.Option(Created),
});

export const PendingSchema = Schema.Struct({
  running: Schema.Array(RunId),
  ready: Schema.Array(NodeKey),
  turn: Schema.Option(TurnId),
  projections: Schema.Int,
});

/**
 * Everything a workspace holds, in a stable JSON form. Two workspaces with the same
 * fingerprint hold the same: the integration test compares one before and after a restart.
 */
const Fingerprint = Schema.Struct({
  nodes: Schema.Array(Node),
  params: Schema.Array(Param),
  lib: Schema.Array(LibModule),
  dependencies: Dependencies,
  history: Schema.Array(HistoryEvent),
  turns: Schema.Array(Turn),
  mode: AgentMode,
  runs: Schema.Array(FinishedRun),
  inFlight: Schema.Array(RunningRun),
  writers: Schema.Array(Schema.Tuple([DatasetName, NodeKey])),
  projections: Schema.Array(Schema.String),
});

const sortedValues = <K extends string, V>(map: ReadonlyMap<K, V>) =>
  Arr.sort(
    [...map],
    Order.mapInput(Order.String, ([key]: readonly [K, V]) => key),
  ).map(([, value]) => value);

export const fingerprint = (workspace: Workspace): string => {
  const { contents, events } = workspace.history;
  return JSON.stringify(
    Schema.encodeSync(Schema.toCodecJson(Fingerprint))({
      nodes: sortedValues(contents.nodes),
      params: sortedValues(contents.params),
      lib: sortedValues(contents.lib),
      dependencies: contents.dependencies,
      history: events,
      turns: workspace.turns,
      mode: workspace.mode,
      runs: sortedValues(workspace.runs).flat(),
      inFlight: sortedValues(workspace.inFlight),
      writers: Arr.sort(
        [...workspace.writers],
        Order.mapInput(Order.String, (entry: readonly [DatasetName, NodeKey]) => entry[0]),
      ),
      projections: Arr.sort([...workspace.projections.keys()], Order.String),
    }),
  );
};

const encodeRefusal = Schema.encodeSync(Schema.toCodecJson(WorkspaceRefusal));
const encodeInvalid = Schema.encodeSync(Schema.toCodecJson(CallInvalid));
const decodeCall = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.toCodecJson(WorkspaceCall)),
);

/** How a workspace object replies to a call answered with the JSON form of `schema`. */
const repliesOf = <A, I>(schema: Schema.Codec<A, I>): Replies<A, WorkspaceRefusal> => ({
  done: (value) =>
    encodeReply({ _tag: "done", value: Schema.encodeSync(Schema.toCodecJson(schema))(value) }),
  refused: (error) => encodeReply({ _tag: "refused", error: encodeRefusal(error) }),
});

/**
 * How a workspace object replies to a write that answers with what it found: its view in the
 * JSON form of `schema`, or `missing` when it found nothing.
 */
const repliesFound = <F, A, I>(
  schema: Schema.Codec<A, I>,
  view: (found: F) => A,
  missing: WorkspaceRefusal,
): Replies<Option.Option<F>, WorkspaceRefusal> => {
  const replies = repliesOf(schema);
  return {
    done: Option.match({
      onNone: () => replies.refused(missing),
      onSome: (found) => replies.done(view(found)),
    }),
    refused: replies.refused,
  };
};

/** Runs a call and answers with the JSON form of `schema`. */
const answer = <A, I, E extends WorkspaceRefusal>(
  schema: Schema.Codec<A, I>,
  effect: Effect.Effect<A, E>,
) => {
  const replies = repliesOf(schema);
  return Effect.match(effect, { onSuccess: replies.done, onFailure: replies.refused });
};

const nothing = Schema.Null;
const asNull = <A, E>(effect: Effect.Effect<A, E>) => Effect.as(effect, null);

/** An artifact's bytes in JSON, as base64 text. */
export const ArtifactBytesJson = ArtifactBytes;

/** One page of the history, newest first, and the event to continue before. */
export const HistoryPageSchema = Schema.Struct({
  items: Schema.Array(HistoryEntry),
  next: Schema.Option(EventSeq),
});

/** What a workspace object answers from, besides its session. */
export interface WorkspaceHost {
  readonly id: WorkspaceId;
  readonly session: WorkspaceSession;
  readonly runtime: RuntimeVersion;
  readonly artifacts: ArtifactStore["Service"];
  readonly receipts: Receipts["Service"];
  /** Held by each keyed write, so duplicates wait for the first. */
  readonly keyedWrites: Semaphore.Semaphore;
}

const decodePreview = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.toCodecJson(PreviewTable)),
);
const textDecoder = new TextDecoder();

const unreadable = (operation: string, reason: string) => new StorageFailure({ operation, reason });

/** The preview of a dataset as the workspace holds it now. */
const previewOf = ({ session, artifacts }: WorkspaceHost, dataset: DatasetName) =>
  Effect.gen(function* () {
    const reference = yield* Effect.catchTag(session.dataset(dataset), "DatasetNotFound", () =>
      Effect.fail(new ApiDatasetNotFound({ dataset })),
    );
    const bytes = yield* artifacts.get(reference.written.preview);
    if (Option.isNone(bytes))
      return yield* Effect.fail(
        unreadable("read a preview", `no artifact ${reference.written.preview}`),
      );
    const table = decodePreview(textDecoder.decode(bytes.value));
    if (Result.isFailure(table))
      return yield* Effect.fail(unreadable("read a preview", table.failure.message));
    return {
      dataset,
      writer: reference.writer,
      version: reference.written,
      table: table.success,
    };
  });

/** An artifact the workspace serves, by hash. */
const artifactOf = ({ session, artifacts }: WorkspaceHost, hash: ContentHash) =>
  Effect.gen(function* () {
    const missing = Effect.fail(new ArtifactNotFound({ hash }));
    if (!servesArtifact(yield* session.current, hash)) return yield* missing;
    const bytes = yield* artifacts.get(hash);
    if (Option.isNone(bytes) || bytes.value.byteLength > maxArtifactSize) return yield* missing;
    return bytes.value;
  });

/** Answers one call to a workspace, as its object receives it. */
export const handleWorkspaceCall = (host: WorkspaceHost, json: string): Effect.Effect<string> => {
  const decoded = decodeCall(json);
  if (decoded._tag === "Failure")
    return Effect.succeed(
      encodeReply({
        _tag: "refused",
        error: encodeInvalid(new CallInvalid({ reason: decoded.failure.message })),
      }),
    );
  const { session, runtime } = host;
  const call = decoded.success;
  /** Runs a write at most once per key, and answers with the JSON form of `schema`. */
  const once = <A, I>(
    schema: Schema.Codec<A, I>,
    key: Option.Option<CallKey>,
    write: (receipt: Receipting<A>) => Effect.Effect<A, WorkspaceRefusal>,
  ) => answerOnce(host.receipts, host.keyedWrites, key, write, repliesOf(schema));
  /** As `once`, for a write that answers with what it found, or `missing`. */
  const onceFound = <F, A, I>(
    schema: Schema.Codec<A, I>,
    view: (found: F) => A,
    missing: WorkspaceRefusal,
    key: Option.Option<CallKey>,
    write: (
      receipt: Receipting<Option.Option<F>>,
    ) => Effect.Effect<Option.Option<F>, WorkspaceRefusal>,
  ) => answerOnce(host.receipts, host.keyedWrites, key, write, repliesFound(schema, view, missing));
  switch (call._tag) {
    case "create":
      return answer(nothing, asNull(session.create(call.seed, call.mode)));
    case "edit":
      return once(EditOutcomeSchema, call.key, (receipt) =>
        session.edit(call.actor, call.input, receipt),
      );
    case "undo":
      return once(EditOutcomeSchema, call.key, (receipt) =>
        Effect.flatMap(
          Option.match(call.unit, {
            onSome: (unit) => Effect.succeed(Option.some(unit)),
            onNone: () => Effect.map(session.current, (each) => latestUndoable(each.history)),
          }),
          Option.match({
            onNone: () =>
              Effect.succeed({ seq: Option.none(), changes: [], created: Option.none() }),
            onSome: (unit) => session.undo(unit, call.by, receipt),
          }),
        ),
      );
    case "redo":
      return once(EditOutcomeSchema, call.key, (receipt) => session.redo(call.by, receipt));
    case "revert":
      return once(EditOutcomeSchema, call.key, (receipt) =>
        session.revert(call.to, call.by, receipt),
      );
    case "set_mode":
      return once(AgentMode, call.key, (receipt) => session.setMode(call.mode, receipt));
    case "start_turn":
      return once(TurnId, call.key, (receipt) => session.startTurn(call.origin, call.by, receipt));
    case "change_turn":
      return answer(nothing, asNull(session.changeTurn(call.turn, call.change)));
    case "stop_turn":
      return onceFound(
        FinishedTurn,
        (turn: FinishedTurn) => turn,
        new TurnNotFound({ turn: call.turn }),
        call.key,
        (receipt) => session.stopTurn(call.turn, receipt),
      );
    case "request_run":
      return once(RunId, call.key, (receipt) => session.requestRun(call.node, receipt));
    case "stop_run":
      return onceFound(RunView, runView, new RunNotFound({ run: call.run }), call.key, (receipt) =>
        session.stopRun(call.run, receipt),
      );
    case "receive_report":
      return answer(nothing, asNull(session.receiveReport(call.run, call.report)));
    case "pending":
      return answer(PendingSchema, session.pending);
    case "fingerprint":
      return answer(Schema.String, Effect.map(session.current, fingerprint));
    case "summary":
      return answer(
        WorkspaceSummary,
        Effect.map(session.current, (workspace) => summaryOf(host.id, workspace, runtime)),
      );
    case "settled":
      return answer(
        WorkspaceSummary,
        Effect.flatMap(
          session.awaitSettled(Duration.millis(call.timeout)),
          (settled): Effect.Effect<WorkspaceSummary, NotSettled> =>
            Result.isSuccess(settled)
              ? Effect.succeed(summaryOf(host.id, settled.success, runtime))
              : Effect.fail(new NotSettled({ pending: settled.failure })),
        ),
      );
    case "node":
      return answer(NodeDetail, Effect.map(session.node(call.node), nodeDetailOf));
    case "run_log":
      return answer(
        RunLogView,
        Effect.map(session.runLog(call.run), (log) => ({ run: call.run, log })),
      );
    case "preview":
      return answer(DatasetPreview, previewOf(host, call.dataset));
    case "chart":
      return answer(
        ChartResponse,
        Effect.map(session.chart(call.node), (view) => ({ node: call.node, view })),
      );
    case "artifact":
      return answer(ArtifactBytesJson, artifactOf(host, call.hash));
    case "graph":
      return answer(
        GraphView,
        Effect.map(session.current, (workspace) => ({ nodes: graphOf(workspace, runtime) })),
      );
    case "history":
      return answer(
        HistoryPageSchema,
        Effect.gen(function* () {
          const workspace = yield* session.current;
          const page = yield* session.history({
            filter: { node: call.node, actor: call.actor, turn: call.turn },
            before: call.before,
            limit: call.limit,
          });
          return {
            items: page.entries.map(({ event }) => historyEntryOf(workspace, event)),
            next: page.next,
          };
        }),
      );
    case "history_event":
      return answer(
        HistoryEvent,
        Effect.flatMap(session.current, (workspace) =>
          Option.match(
            Arr.findFirst(workspace.history.events, (event) => event.seq === call.seq),
            {
              onNone: () => Effect.fail(new EventNotFound({ seq: call.seq })),
              onSome: Effect.succeed,
            },
          ),
        ),
      );
  }
};

/** SHA-256 of the empty file, for the local image's synthetic `pyproject.toml` and lockfile. */
const emptyFile = ContentHash.make(
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
);

/**
 * The runtime image of local stages. Its runner is the fake runner: no Python runs until the
 * Sprite runner is approved and replaces it.
 */
export const localRuntimeImage = RuntimeImage.of({
  version: RuntimeVersion.make("local-fake-1"),
  dependencies: { packages: new Map(), pyproject: emptyFile, lockfile: emptyFile },
});

/**
 * Everything a workspace needs besides its storage, alarm and artifact store, on local
 * stages.
 */
export const localWorkspaceServices = Layer.mergeAll(
  fakeRunner({ delay: Duration.seconds(1) }),
  ulidIds,
  webCryptoHasher,
  Layer.succeed(RuntimeImage, localRuntimeImage),
).pipe(Layer.provideMerge(webCryptoHasher));

const decodeWorkspaceId = Schema.decodeUnknownSync(WorkspaceId);

/**
 * Opens the workspace an object is named after, on the log, receipts, alarm and artifact
 * store its host provides. The object answers `call` with an `ObjectReply`, and runs `alarm` when its
 * alarm fires.
 */
export const openWorkspaceObject = (name: string) =>
  Effect.gen(function* () {
    const id = decodeWorkspaceId(name);
    const artifacts = yield* ArtifactStore;
    const receipts = yield* Receipts;
    const session = yield* openWorkspace(id).pipe(Effect.provide(localWorkspaceServices));
    const host: WorkspaceHost = {
      id,
      session,
      runtime: localRuntimeImage.version,
      artifacts,
      receipts,
      keyedWrites: yield* Semaphore.make(1),
    };
    return {
      session,
      call: (json: string) => handleWorkspaceCall(host, json),
      /** A failure here fails the alarm, which the platform retries. */
      alarm: Effect.orDie(session.alarm),
    };
  });

/** Node sources that script the local stage's fake runner. */
export {
  Alarm,
  ArtifactStore,
  contentHashOf,
  fakeSource,
  Receipts,
  StorageFailure,
  WorkspaceLog,
  type Receipt,
};
