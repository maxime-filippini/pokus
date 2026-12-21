import {
  Alarm,
  Created,
  EditInput,
  fakeRunner,
  fakeSource,
  openWorkspace,
  RunnerUnavailable,
  RuntimeImage,
  StorageFailure,
  ulidIds,
  webCryptoHasher,
  WorkspaceAlreadyCreated,
  WorkspaceLog,
  WorkspaceNotCreated,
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
  HistoryEvent,
  InputCycle,
  InputsMissing,
  KeyTaken,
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
import { Duration, Effect, Layer, Order, Schema, Array as Arr } from "effect";

/**
 * One call to a workspace's object. Durable Object RPC carries it as JSON text, so domain
 * values cross it in their schema's JSON form and never by structured clone.
 */
export const WorkspaceCall = Schema.Union([
  Schema.TaggedStruct("create", { seed: Seed, mode: AgentMode }),
  Schema.TaggedStruct("edit", { actor: Actor, input: EditInput }),
  Schema.TaggedStruct("undo", { unit: UndoUnit, by: Principal }),
  Schema.TaggedStruct("redo", { by: Principal }),
  Schema.TaggedStruct("revert", { to: EventSeq, by: Principal }),
  Schema.TaggedStruct("set_mode", { mode: AgentMode }),
  Schema.TaggedStruct("start_turn", { origin: TurnOrigin, by: Principal }),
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
  Schema.TaggedStruct("request_run", { node: NodeKey }),
  Schema.TaggedStruct("stop_run", { run: RunId }),
  Schema.TaggedStruct("receive_report", { run: RunId, report: RunReport }),
  Schema.TaggedStruct("pending", {}),
  Schema.TaggedStruct("fingerprint", {}),
]);
export type WorkspaceCall = typeof WorkspaceCall.Type;

/** Why a workspace refused a call. Nothing changed, except perhaps for `StorageFailure`. */
export const WorkspaceRefusal = Schema.Union([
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

/** Runs a call and answers with the JSON form of `schema`. */
const answer = <A, I, E extends WorkspaceRefusal>(
  schema: Schema.Codec<A, I>,
  effect: Effect.Effect<A, E>,
) =>
  Effect.match(effect, {
    onSuccess: (value) =>
      encodeReply({ _tag: "done", value: Schema.encodeSync(Schema.toCodecJson(schema))(value) }),
    onFailure: (error) => encodeReply({ _tag: "refused", error: encodeRefusal(error) }),
  });

const nothing = Schema.Null;
const asNull = <A, E>(effect: Effect.Effect<A, E>) => Effect.as(effect, null);

/** Answers one call to a workspace, as its object receives it. */
export const handleWorkspaceCall = (
  session: WorkspaceSession,
  json: string,
): Effect.Effect<string> => {
  const decoded = decodeCall(json);
  if (decoded._tag === "Failure")
    return Effect.succeed(
      encodeReply({
        _tag: "refused",
        error: encodeInvalid(new CallInvalid({ reason: decoded.failure.message })),
      }),
    );
  const call = decoded.success;
  switch (call._tag) {
    case "create":
      return answer(nothing, asNull(session.create(call.seed, call.mode)));
    case "edit":
      return answer(EditOutcomeSchema, session.edit(call.actor, call.input));
    case "undo":
      return answer(EditOutcomeSchema, session.undo(call.unit, call.by));
    case "redo":
      return answer(EditOutcomeSchema, session.redo(call.by));
    case "revert":
      return answer(EditOutcomeSchema, session.revert(call.to, call.by));
    case "set_mode":
      return answer(AgentMode, session.setMode(call.mode));
    case "start_turn":
      return answer(TurnId, session.startTurn(call.origin, call.by));
    case "change_turn":
      return answer(nothing, asNull(session.changeTurn(call.turn, call.change)));
    case "request_run":
      return answer(RunId, session.requestRun(call.node));
    case "stop_run":
      return answer(nothing, asNull(session.stopRun(call.run)));
    case "receive_report":
      return answer(nothing, asNull(session.receiveReport(call.run, call.report)));
    case "pending":
      return answer(PendingSchema, session.pending);
    case "fingerprint":
      return answer(Schema.String, Effect.map(session.current, fingerprint));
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

/** Everything a workspace needs besides its storage and alarm, on local stages. */
export const localWorkspaceServices = Layer.mergeAll(
  fakeRunner({ delay: Duration.seconds(1) }),
  ulidIds,
  webCryptoHasher,
  Layer.succeed(RuntimeImage, localRuntimeImage),
).pipe(Layer.provideMerge(webCryptoHasher));

const decodeWorkspaceId = Schema.decodeUnknownSync(WorkspaceId);

/**
 * Opens the workspace an object is named after, on the log and alarm its host provides.
 * The object answers `call` with an `ObjectReply`, and runs `alarm` when its alarm fires.
 */
export const openWorkspaceObject = (name: string) =>
  Effect.gen(function* () {
    const session = yield* openWorkspace(decodeWorkspaceId(name)).pipe(
      Effect.provide(localWorkspaceServices),
    );
    return {
      session,
      call: (json: string) => handleWorkspaceCall(session, json),
      /** A failure here fails the alarm, which the platform retries. */
      alarm: Effect.orDie(session.alarm),
    };
  });

/** Node sources that script the local stage's fake runner. */
export { Alarm, fakeSource, StorageFailure, WorkspaceLog };
