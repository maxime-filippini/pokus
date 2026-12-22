import { Array, DateTime, Option, Order, Result, Schema } from "effect";
import type { Principal } from "../principal.ts";
import {
  addPackage,
  Dependencies,
  DependencyRejected,
  PackageName,
  removePackage,
} from "./dependencies.ts";
import { PayloadKey, Projection } from "./freshness.ts";
import {
  affectedBy,
  checkInputs,
  claimDatasets,
  InputCycle,
  removeNode,
  type DatasetWriters,
  type Graph,
} from "./graph.ts";
import {
  applyEvent,
  ChangedSince,
  emptyHistory,
  EventNotFound,
  EventSeq,
  HistoryEvent,
  NotUndoable,
  NothingToRedo,
  NothingToRevert,
  recordEdit,
  redo,
  revertTo,
  undo,
  type Actor,
  type Change,
  type History,
  type Recorded,
  type UndoUnit,
  type Update,
} from "./history.ts";
import { createLibModule, LibCodeChangedSince, LibModuleRejected, saveLibCode } from "./lib.ts";
import { RunLimits } from "./limits.ts";
import {
  ContentHash,
  DatasetName,
  LibModulePath,
  NodeKey,
  NodeName,
  ParamKey,
  ParamName,
  RunId,
  TurnId,
} from "./names.ts";
import { cancelRun, FinishedRun, RunningRun, type RunReads } from "./runs.ts";
import {
  CodeChangedSince,
  createNode,
  declareInputs,
  NodeKind,
  NodeRejected,
  RebuildPolicy,
  renameNode,
  resetLimits,
  Revision,
  saveCode,
  setLimits,
  setRebuildPolicy,
  type Node,
} from "./nodes.ts";
import {
  isWorkspaceSeed,
  Param,
  ParamConfig,
  ParamConfigRejected,
  ParamSetting,
  ParamValue,
  ParamValueRejected,
  reconfigure,
  retype,
  setValue,
  workspaceSeedName,
  WorkspaceSeedProtected,
} from "./params.ts";
import {
  addCost,
  AgentMode,
  checkYourEdit,
  completeTurn,
  EditLocked,
  failTurn,
  recordToolCall,
  startTurn,
  stopTurn,
  switchMode,
  ToolCall,
  Turn,
  TurnAlreadyFinished,
  TurnFailure,
  TurnInProgress,
  Microdollars,
  type TurnStart,
} from "./turns.ts";

/** What a workspace starts with: the seed param, the golden image's dependencies, a mode. */
export const WorkspaceGenesis = Schema.Struct({
  seed: Param,
  dependencies: Dependencies,
  mode: AgentMode,
}).check(
  Schema.makeFilter(
    ({ seed }) =>
      (isWorkspaceSeed(seed) && seed.setting._tag === "seed") ||
      `the workspace seed is a seed param named ${workspaceSeedName}`,
  ),
);
export type WorkspaceGenesis = typeof WorkspaceGenesis.Type;

/**
 * The one aggregate: everything a workspace holds, kept consistent as a whole. Its Durable
 * Object stores the genesis and the events, and rebuilds this by replaying them.
 */
export interface Workspace {
  /** Nodes, params, lib modules and dependencies, with the edit log and undo. */
  readonly history: History;
  readonly writers: DatasetWriters;
  /** Every turn, oldest first. Only the latest can be running. */
  readonly turns: ReadonlyArray<Turn>;
  readonly mode: AgentMode;
  /** Each node's finished runs, in the order they finished. A reused run appears again. */
  readonly runs: ReadonlyMap<NodeKey, ReadonlyArray<FinishedRun>>;
  /** The run in flight for each node, if any. A new run of a node supersedes its last. */
  readonly inFlight: ReadonlyMap<NodeKey, RunningRun>;
  /**
   * What projecting each chart payload gave, by `payloadId`. Payloads are shared between
   * charts and never change, so a projection is recorded once.
   */
  readonly projections: ReadonlyMap<string, Projection>;
}

/** One entry in the workspace's append-only log. */
export const WorkspaceEvent = Schema.Union([
  Schema.TaggedStruct("history", { event: HistoryEvent }),
  /** A turn as it is after a change: started, costed, a tool call, or ended. */
  Schema.TaggedStruct("turn", { turn: Turn }),
  Schema.TaggedStruct("mode", { mode: AgentMode, at: Schema.DateTimeUtc }),
  Schema.TaggedStruct("run_started", { run: RunningRun }),
  /** A run ended, however it ended. A succeeded run's datasets become the current ones. */
  Schema.TaggedStruct("run_finished", { run: FinishedRun }),
  /** An earlier run that matches the workspace now became the node's latest again. */
  Schema.TaggedStruct("run_reused", { node: NodeKey, run: RunId, at: Schema.DateTimeUtc }),
  /** The worker service projected some columns of a dataset version for charts. */
  Schema.TaggedStruct("payload_projected", { key: PayloadKey, projection: Projection }),
]);
export type WorkspaceEvent = typeof WorkspaceEvent.Type;

/** The workspace after a command, and the events to append to its log. */
export interface Applied {
  readonly workspace: Workspace;
  readonly events: ReadonlyArray<WorkspaceEvent>;
}

const Thing = Schema.Literals(["node", "param", "lib_module"]);

/** The node, param or lib module a command names does not exist. Nothing changed. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  what: Thing,
  id: Schema.String,
}) {}

/** Another node, param or lib module already has that name. Nothing changed. */
export class NameTaken extends Schema.TaggedError<NameTaken>()("NameTaken", {
  what: Thing,
  name: Schema.String,
}) {}

/** A generated key was used twice. It is a bug in the caller, never a user's mistake. */
export class KeyTaken extends Schema.TaggedError<KeyTaken>()("KeyTaken", {
  key: Schema.String,
}) {}

/** The agent edited outside its running turn. Nothing changed. */
export class TurnNotRunning extends Schema.TaggedError<TurnNotRunning>()("TurnNotRunning", {
  turn: TurnId,
}) {}

export class TurnNotFound extends Schema.TaggedError<TurnNotFound>()("TurnNotFound", {
  turn: TurnId,
}) {}

/** Saved source with the revision it was edited from; the application adds its hash. */
const CodeEditSchema = Schema.Struct({
  baseRevision: Revision,
  source: Schema.String,
  hash: ContentHash,
});

/** Every edit you or the agent can make, as the UI and the agent's tools send it. */
export const WorkspaceCommand = Schema.Union([
  Schema.TaggedStruct("create_node", {
    key: NodeKey,
    name: NodeName,
    kind: NodeKind,
    inputs: Schema.ReadonlySet(DatasetName),
    source: Schema.String,
    hash: ContentHash,
  }),
  Schema.TaggedStruct("rename_node", { node: NodeKey, name: NodeName }),
  Schema.TaggedStruct("save_code", { node: NodeKey, edit: CodeEditSchema }),
  Schema.TaggedStruct("declare_inputs", { node: NodeKey, inputs: Schema.ReadonlySet(DatasetName) }),
  Schema.TaggedStruct("set_rebuild", { node: NodeKey, rebuild: RebuildPolicy }),
  /** None returns the node to the default limits. */
  Schema.TaggedStruct("set_limits", { node: NodeKey, limits: Schema.Option(RunLimits) }),
  Schema.TaggedStruct("delete_node", { node: NodeKey }),
  Schema.TaggedStruct("create_param", { key: ParamKey, name: ParamName, setting: ParamSetting }),
  Schema.TaggedStruct("rename_param", { param: ParamKey, name: ParamName }),
  Schema.TaggedStruct("set_param", { param: ParamKey, value: ParamValue }),
  Schema.TaggedStruct("reconfigure_param", { param: ParamKey, config: ParamConfig }),
  Schema.TaggedStruct("retype_param", { param: ParamKey, setting: ParamSetting }),
  Schema.TaggedStruct("delete_param", { param: ParamKey }),
  Schema.TaggedStruct("create_lib", {
    path: LibModulePath,
    source: Schema.String,
    hash: ContentHash,
  }),
  Schema.TaggedStruct("save_lib", { path: LibModulePath, edit: CodeEditSchema }),
  Schema.TaggedStruct("delete_lib", { path: LibModulePath }),
  /** `resolved` is what uv produced on the Sprite for this operation. */
  Schema.TaggedStruct("add_package", { package: PackageName, resolved: Dependencies }),
  Schema.TaggedStruct("remove_package", { package: PackageName, resolved: Dependencies }),
]);
export type WorkspaceCommand = typeof WorkspaceCommand.Type;

/** Why an edit was refused. Nothing changed. */
export type EditRefused =
  | EditLocked
  | TurnNotRunning
  | NotFound
  | NameTaken
  | KeyTaken
  | NodeRejected
  | CodeChangedSince
  | InputCycle
  | WorkspaceSeedProtected
  | ParamValueRejected
  | ParamConfigRejected
  | LibModuleRejected
  | LibCodeChangedSince
  | DependencyRejected;

export interface EditRequest {
  readonly actor: Actor;
  readonly at: DateTime.Utc;
  readonly command: WorkspaceCommand;
}

/** A change to a turn, from the agent loop or from you stopping it. */
export type TurnChange =
  | { readonly _tag: "cost"; readonly amount: Microdollars }
  | { readonly _tag: "tool_call"; readonly call: ToolCall }
  | { readonly _tag: "complete" }
  | { readonly _tag: "fail"; readonly reason: TurnFailure }
  | { readonly _tag: "stop" };

export const createWorkspace = (genesis: WorkspaceGenesis): Workspace => ({
  history: emptyHistory({
    nodes: new Map(),
    params: new Map([[genesis.seed.key, genesis.seed]]),
    lib: new Map(),
    dependencies: genesis.dependencies,
  }),
  writers: new Map(),
  turns: [],
  mode: genesis.mode,
  runs: new Map(),
  inFlight: new Map(),
  projections: new Map(),
});

/** The node graph, for queries such as what is upstream or downstream of a node. */
export const graphOf = (workspace: Workspace): Graph => ({
  nodes: workspace.history.contents.nodes,
  writers: workspace.writers,
});

/** The nodes that read a node's datasets, to list before it is deleted. */
export const readersOf = (workspace: Workspace, key: NodeKey): ReadonlyArray<NodeKey> =>
  removeNode(graphOf(workspace), key).readers;

/** A payload's identity: its dataset version and columns. */
export const payloadId = ({ dataset, hash, columns }: PayloadKey) =>
  `${dataset}@${hash}:${columns.join(",")}`;

/** The workspace's latest turn, the only one that can be running. */
export const latestTurn = (workspace: Workspace) => Array.last(workspace.turns);

/** A node's finished runs, oldest first. */
export const runsOf = (workspace: Workspace, key: NodeKey): ReadonlyArray<FinishedRun> =>
  workspace.runs.get(key) ?? [];

/** A node's latest successful run: its outputs are the node's current ones. */
export const latestSucceeded = (runs: ReadonlyArray<FinishedRun>) =>
  Array.findLast(runs, (run) => run.outcome._tag === "succeeded");

/** What a node's latest settled run read, which predicts what its next run will read. */
const latestReads = (runs: ReadonlyArray<FinishedRun>): Option.Option<RunReads> =>
  Array.findLast(runs, (run) =>
    run.outcome._tag === "cancelled" ? Option.none() : Option.some(run.outcome.reads),
  );

/** The datasets a run wrote, if it succeeded writing datasets. */
export const writtenBy = (run: FinishedRun): ReadonlySet<DatasetName> =>
  run.outcome._tag === "succeeded" && run.outcome.output._tag === "datasets"
    ? new Set(run.outcome.output.written.keys())
    : new Set();

/** Claims a run's datasets for its node, if the node still exists and the claim is allowed. */
const claimFor = (workspace: Workspace, run: FinishedRun): Workspace => {
  const written = writtenBy(run);
  const node = Option.fromNullishOr(workspace.history.contents.nodes.get(run.node));
  if (written.size === 0 || Option.isNone(node)) return workspace;
  return Result.match(claimDatasets(graphOf(workspace), node.value, written), {
    onFailure: () => workspace,
    onSuccess: (writers) => ({ ...workspace, writers }),
  });
};

const byName = Order.mapInput(Order.String, (node: Node) => node.name);

/**
 * Gives a restored node back the datasets its latest successful run wrote, where nobody else
 * claimed them in the meantime. Nothing changes for a node whose datasets are all claimed.
 */
const reclaim = (workspace: Workspace): Workspace =>
  Array.sort([...workspace.history.contents.nodes.values()], byName).reduce(
    (state, node) =>
      Option.match(latestSucceeded(runsOf(state, node.key)), {
        onNone: () => state,
        onSome: (run) =>
          [...writtenBy(run)].every((dataset) => state.writers.has(dataset))
            ? state
            : claimFor(state, run),
      }),
    workspace,
  );

const appendRun = (workspace: Workspace, run: FinishedRun): Workspace => ({
  ...workspace,
  runs: new Map([...workspace.runs, [run.node, [...runsOf(workspace, run.node), run]]]),
});

/** Applies one logged event. It never fails, so replaying the log rebuilds the workspace. */
export const applyWorkspaceEvent = (workspace: Workspace, event: WorkspaceEvent): Workspace => {
  switch (event._tag) {
    case "history": {
      const history = applyEvent(workspace.history, event.event);
      // A deleted node's datasets go with it, and come back with it when it is restored.
      return reclaim({
        ...workspace,
        history,
        writers: new Map(
          [...workspace.writers].filter(([, writer]) => history.contents.nodes.has(writer)),
        ),
      });
    }
    case "turn": {
      const { turn } = event;
      const known = workspace.turns.some((each) => each.id === turn.id);
      return {
        ...workspace,
        turns: known
          ? workspace.turns.map((each) => (each.id === turn.id ? turn : each))
          : [...workspace.turns, turn],
      };
    }
    case "mode":
      return { ...workspace, mode: event.mode };
    case "run_started":
      return {
        ...workspace,
        inFlight: new Map([...workspace.inFlight, [event.run.node, event.run]]),
      };
    case "run_finished": {
      const { run } = event;
      const ended: Workspace = {
        ...workspace,
        inFlight: new Map([...workspace.inFlight].filter(([, running]) => running.id !== run.id)),
      };
      return claimFor(appendRun(ended, run), run);
    }
    case "payload_projected":
      return {
        ...workspace,
        projections: new Map([...workspace.projections, [payloadId(event.key), event.projection]]),
      };
    case "run_reused":
      return Option.match(
        Array.findLast(runsOf(workspace, event.node), (run) => run.id === event.run),
        {
          onNone: () => workspace,
          onSome: (run) => claimFor(appendRun(workspace, run), run),
        },
      );
  }
};

/** Rebuilds a workspace from its genesis and log, as its Durable Object does when it wakes. */
export const replayWorkspace = (
  genesis: WorkspaceGenesis,
  events: ReadonlyArray<WorkspaceEvent>,
): Workspace => events.reduce(applyWorkspaceEvent, createWorkspace(genesis));

/** Applies new events, and returns them with the workspace they give. */
export const applied = (workspace: Workspace, events: ReadonlyArray<WorkspaceEvent>): Applied => ({
  workspace: events.reduce(applyWorkspaceEvent, workspace),
  events,
});

/**
 * The nodes an edit's changes reach: changed nodes, the nodes whose latest run read a changed
 * param or lib module, every node when the dependencies changed, and everything downstream.
 */
const reachedBy = (
  before: Workspace,
  after: Workspace,
  changes: ReadonlyArray<Change>,
): ReadonlySet<NodeKey> => {
  const nodes = [...before.history.contents.nodes.keys()];
  const readers = (read: (reads: RunReads) => boolean) =>
    nodes.filter((key) => Option.exists(latestReads(runsOf(before, key)), read));
  const touched = new Set(
    changes.flatMap((change): ReadonlyArray<NodeKey> => {
      switch (change._tag) {
        case "node":
          return [change.key];
        case "param": {
          const names = [change.before, change.after].flatMap((param) =>
            Option.toArray(Option.map(param, ({ name }) => name)),
          );
          return readers((reads) => names.some((name) => reads.params.has(name)));
        }
        case "lib":
          return readers((reads) => reads.lib.has(change.path));
        case "dependencies":
          return nodes;
      }
    }),
  );
  return new Set([...affectedBy(graphOf(before), touched), ...affectedBy(graphOf(after), touched)]);
};

/**
 * Records an edit, and cancels the runs in flight it reaches: they started from what the
 * edit just changed.
 */
const fromHistory = (workspace: Workspace, { event }: Recorded): Applied => {
  const edited = applied(workspace, [{ _tag: "history", event }]);
  const reached = reachedBy(workspace, edited.workspace, event.changes);
  const cancelled = [...edited.workspace.inFlight.values()]
    .filter((run) => reached.has(run.node))
    .flatMap((run): ReadonlyArray<WorkspaceEvent> =>
      Option.toArray(
        Option.map(Result.getSuccess(cancelRun(run, "superseded", event.at)), (ended) => ({
          _tag: "run_finished",
          run: ended,
        })),
      ),
    );
  return {
    workspace: cancelled.reduce(applyWorkspaceEvent, edited.workspace),
    events: [...edited.events, ...cancelled],
  };
};

/** Whether this actor may make this edit now. */
const checkActor = (
  workspace: Workspace,
  actor: Actor,
  scope: "code" | "other",
): Result.Result<void, EditLocked | TurnNotRunning> => {
  if (actor._tag === "user") return checkYourEdit(workspace.mode, latestTurn(workspace), scope);
  return Option.exists(
    latestTurn(workspace),
    (turn) => turn.id === actor.turn && turn._tag === "running",
  )
    ? Result.void
    : Result.fail(new TurnNotRunning({ turn: actor.turn }));
};

const found = <K extends string, V>(map: ReadonlyMap<K, V>, key: K, what: typeof Thing.Type) =>
  Option.match(Option.fromNullishOr(map.get(key)), {
    onNone: () => Result.fail(new NotFound({ what, id: key })),
    onSome: (value) => Result.succeed(value),
  });

const nameFree = <K, V extends { readonly name: string }>(
  map: ReadonlyMap<K, V>,
  name: string,
  self: Option.Option<K>,
  what: typeof Thing.Type,
): Result.Result<void, NameTaken> =>
  [...map].some(([key, each]) => each.name === name && !Option.contains(self, key))
    ? Result.fail(new NameTaken({ what, name }))
    : Result.void;

const keyFree = <K extends string>(map: ReadonlyMap<K, unknown>, key: K) =>
  map.has(key) ? Result.fail(new KeyTaken({ key })) : Result.void;

const putNode = (node: Node): ReadonlyArray<Update> => [
  { _tag: "node", key: node.key, after: Option.some(node) },
];
const putParam = (param: Param): ReadonlyArray<Update> => [
  { _tag: "param", key: param.key, after: Option.some(param) },
];

const decodeParam = Schema.decodeUnknownResult(Param);

/** The updates a command makes, after checking every rule that spans the workspace. */
const updatesFor = (
  workspace: Workspace,
  command: WorkspaceCommand,
): Result.Result<ReadonlyArray<Update>, EditRefused> => {
  const { nodes, params, lib, dependencies } = workspace.history.contents;
  const node = (key: NodeKey) => found(nodes, key, "node");
  const param = (key: ParamKey) => found(params, key, "param");
  switch (command._tag) {
    case "create_node":
      return Result.gen(function* () {
        yield* keyFree(nodes, command.key);
        yield* nameFree(nodes, command.name, Option.none(), "node");
        const { key, name, kind, inputs, source, hash } = command;
        const created = yield* createNode({ key, name, kind, inputs, source, hash });
        yield* checkInputs(graphOf(workspace), created, created.inputs);
        return putNode(created);
      });
    case "rename_node":
      return Result.gen(function* () {
        const current = yield* node(command.node);
        yield* nameFree(nodes, command.name, Option.some(current.key), "node");
        return putNode(renameNode(current, command.name));
      });
    case "save_code":
      return Result.gen(function* () {
        return putNode(yield* saveCode(yield* node(command.node), command.edit));
      });
    case "declare_inputs":
      return Result.gen(function* () {
        const current = yield* node(command.node);
        yield* checkInputs(graphOf(workspace), current, command.inputs);
        return putNode(yield* declareInputs(current, command.inputs));
      });
    case "set_rebuild":
      return Result.map(node(command.node), (current) =>
        putNode(setRebuildPolicy(current, command.rebuild)),
      );
    case "set_limits":
      return Result.gen(function* () {
        const current = yield* node(command.node);
        return putNode(
          Option.isSome(command.limits)
            ? yield* setLimits(current, command.limits.value)
            : resetLimits(current),
        );
      });
    case "delete_node":
      return Result.map(node(command.node), (current): ReadonlyArray<Update> => [
        { _tag: "node", key: current.key, after: Option.none() },
      ]);
    case "create_param":
      return Result.gen(function* () {
        yield* keyFree(params, command.key);
        yield* nameFree(params, command.name, Option.none(), "param");
        const created = yield* Result.mapError(
          decodeParam({ key: command.key, name: command.name, setting: command.setting }),
          (error) => new ParamConfigRejected({ param: command.name, reason: error.message }),
        );
        return putParam(created);
      });
    case "rename_param":
      return Result.gen(function* () {
        const current = yield* param(command.param);
        if (isWorkspaceSeed(current))
          return yield* Result.fail(new WorkspaceSeedProtected({ operation: "rename" }));
        yield* nameFree(params, command.name, Option.some(current.key), "param");
        return putParam({ ...current, name: command.name });
      });
    case "set_param":
      return Result.gen(function* () {
        return putParam(yield* setValue(yield* param(command.param), command.value));
      });
    case "reconfigure_param":
      return Result.gen(function* () {
        const { param: changed } = yield* reconfigure(yield* param(command.param), command.config);
        return putParam(changed);
      });
    case "retype_param":
      return Result.gen(function* () {
        return putParam(yield* retype(yield* param(command.param), command.setting));
      });
    case "delete_param":
      return Result.gen(function* () {
        const current = yield* param(command.param);
        if (isWorkspaceSeed(current))
          return yield* Result.fail(new WorkspaceSeedProtected({ operation: "delete" }));
        const update: Update = { _tag: "param", key: current.key, after: Option.none() };
        return [update];
      });
    case "create_lib":
      return Result.gen(function* () {
        if (lib.has(command.path))
          return yield* Result.fail(new NameTaken({ what: "lib_module", name: command.path }));
        const created = yield* createLibModule(command.path, command.source, command.hash);
        const update: Update = { _tag: "lib", path: created.path, after: Option.some(created) };
        return [update];
      });
    case "save_lib":
      return Result.gen(function* () {
        const saved = yield* saveLibCode(
          yield* found(lib, command.path, "lib_module"),
          command.edit,
        );
        const update: Update = { _tag: "lib", path: saved.path, after: Option.some(saved) };
        return [update];
      });
    case "delete_lib":
      return Result.map(
        found(lib, command.path, "lib_module"),
        (current): ReadonlyArray<Update> => [
          { _tag: "lib", path: current.path, after: Option.none() },
        ],
      );
    case "add_package":
      return Result.map(
        addPackage(dependencies, command.package, command.resolved),
        (after): ReadonlyArray<Update> => [{ _tag: "dependencies", after }],
      );
    case "remove_package":
      return Result.map(
        removePackage(dependencies, command.package, command.resolved),
        (after): ReadonlyArray<Update> => [{ _tag: "dependencies", after }],
      );
  }
};

/**
 * Makes one edit, by you or by the agent within its running turn. An edit that changes
 * nothing succeeds with no events.
 */
export const editWorkspace = (
  workspace: Workspace,
  { actor, at, command }: EditRequest,
): Result.Result<Applied, EditRefused> =>
  Result.gen(function* () {
    const scope = command._tag === "save_code" || command._tag === "save_lib" ? "code" : "other";
    yield* checkActor(workspace, actor, scope);
    const updates = yield* updatesFor(workspace, command);
    return Option.match(recordEdit(workspace.history, { at, actor, updates }), {
      onNone: () => ({ workspace, events: [] }),
      onSome: (recorded) => fromHistory(workspace, recorded),
    });
  });

/** Undo, redo and revert are yours, and wait for a running turn to end. */
const notDuringTurn = (workspace: Workspace): Result.Result<void, EditLocked> =>
  Option.exists(latestTurn(workspace), (turn) => turn._tag === "running")
    ? Result.fail(new EditLocked({ reason: "turn_running" }))
    : Result.void;

/** Undoes one of your edits, or one agent turn, including in Agent mode. */
export const undoWorkspace = (
  workspace: Workspace,
  unit: UndoUnit,
  at: DateTime.Utc,
  by: Principal,
): Result.Result<Applied, EditLocked | NotUndoable | ChangedSince> =>
  Result.gen(function* () {
    yield* notDuringTurn(workspace);
    return fromHistory(workspace, yield* undo(workspace.history, unit, at, by));
  });

export const redoWorkspace = (
  workspace: Workspace,
  at: DateTime.Utc,
  by: Principal,
): Result.Result<Applied, EditLocked | NothingToRedo | ChangedSince> =>
  Result.gen(function* () {
    yield* notDuringTurn(workspace);
    return fromHistory(workspace, yield* redo(workspace.history, at, by));
  });

/** "Revert to here" from the History view. */
export const revertWorkspace = (
  workspace: Workspace,
  to: EventSeq,
  at: DateTime.Utc,
  by: Principal,
): Result.Result<Applied, EditLocked | EventNotFound | NothingToRevert> =>
  Result.gen(function* () {
    yield* notDuringTurn(workspace);
    return fromHistory(workspace, yield* revertTo(workspace.history, to, at, by));
  });

/** Starts an agent turn, from the chat or from ⌘K. */
export const startWorkspaceTurn = (
  workspace: Workspace,
  start: TurnStart,
): Result.Result<Applied, TurnInProgress> =>
  Result.map(startTurn(latestTurn(workspace), start), (turn) =>
    applied(workspace, [{ _tag: "turn", turn }]),
  );

/** Records a change to a turn: a cost, a tool call, or its end. */
export const changeTurn = (
  workspace: Workspace,
  id: TurnId,
  change: TurnChange,
  at: DateTime.Utc,
): Result.Result<Applied, TurnNotFound | TurnAlreadyFinished> =>
  Result.gen(function* () {
    const turn = yield* Option.match(
      Array.findFirst(workspace.turns, (each) => each.id === id),
      {
        onNone: () => Result.fail(new TurnNotFound({ turn: id })),
        onSome: (each) => Result.succeed(each),
      },
    );
    const changed: Turn = yield* turnAfter(turn, change, at);
    return applied(workspace, [{ _tag: "turn", turn: changed }]);
  });

const turnAfter = (
  turn: Turn,
  change: TurnChange,
  at: DateTime.Utc,
): Result.Result<Turn, TurnAlreadyFinished> => {
  switch (change._tag) {
    case "cost":
      return Result.succeed(addCost(turn, change.amount));
    case "tool_call":
      return recordToolCall(turn, change.call);
    case "complete":
      return completeTurn(turn, at);
    case "fail":
      return failTurn(turn, change.reason, at);
    case "stop":
      return stopTurn(turn, at);
  }
};

/** Switches between Agent and Manual mode, between turns. */
export const setMode = (
  workspace: Workspace,
  mode: AgentMode,
  at: DateTime.Utc,
): Result.Result<Applied, TurnInProgress> =>
  Result.map(switchMode(mode, latestTurn(workspace)), (next) =>
    next === workspace.mode
      ? { workspace, events: [] }
      : applied(workspace, [{ _tag: "mode", mode: next, at }]),
  );
