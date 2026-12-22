import {
  cancelNodeRun,
  changeTurn,
  chartView,
  createWorkspace,
  DatasetName,
  datasetsNow,
  decodeGenesis,
  decodeWorkspaceEvent,
  editWorkspace,
  encodeGenesis,
  encodeWorkspaceEvent,
  filterHistory,
  finishNodeRun,
  latestTurn,
  lostRuns,
  nextRunDeadline,
  nodeFreshness,
  NotFound,
  paramsAffecting,
  payloadId,
  payloadsToProject,
  readersOf,
  readyToRun,
  recordProjection,
  redoWorkspace,
  replayWorkspace,
  reuseRun,
  revertWorkspace,
  RunNotFound,
  runsOf,
  setMode,
  startNodeRun,
  startWorkspaceTurn,
  summarize,
  undoWorkspace,
  WorkspaceId,
  workspaceSeedName,
  type Actor,
  type AgentMode,
  type Applied,
  type ChangeSummary,
  type DatasetWritten,
  type EventSeq,
  type FinishedRun,
  type FinishedTurn,
  type Freshness,
  type HistoryEvent,
  type HistoryFilter,
  type Node,
  type NodeKey,
  type Param,
  type PayloadKey,
  type Principal,
  type Run,
  type RunId,
  type RunningRun,
  type RunReport,
  type Seed,
  type TurnChange,
  type TurnId,
  type TurnOrigin,
  type UndoUnit,
  type Workspace,
  type WorkspaceGenesis,
} from "@pokus/domain";
import {
  Array as Arr,
  DateTime,
  Duration,
  Effect,
  FiberMap,
  Option,
  Order,
  Result,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import {
  Alarm,
  Hasher,
  Ids,
  noReceipt,
  Runner,
  RuntimeImage,
  StorageFailure,
  WorkspaceLog,
  type Receipt,
  type Receipting,
  type RunJob,
} from "../ports.ts";
import { toCommand, type Created, type EditInput } from "./edit-input.ts";

/** The workspace has no log yet: create it first. */
export class WorkspaceNotCreated extends Schema.TaggedError<WorkspaceNotCreated>()(
  "WorkspaceNotCreated",
  { workspace: WorkspaceId },
) {}

/** The workspace was created already. Nothing changed. */
export class WorkspaceAlreadyCreated extends Schema.TaggedError<WorkspaceAlreadyCreated>()(
  "WorkspaceAlreadyCreated",
  { workspace: WorkspaceId },
) {}

/** No node writes that dataset now. */
export class DatasetNotFound extends Schema.TaggedError<DatasetNotFound>()("DatasetNotFound", {
  dataset: DatasetName,
}) {}

/** What an edit, undo, redo or revert did. An edit that changed nothing has no `seq`. */
export interface EditOutcome {
  readonly seq: Option.Option<EventSeq>;
  readonly changes: ReadonlyArray<ChangeSummary>;
  readonly created: Option.Option<Created>;
}

/** What a workspace still waits for before it is settled. */
export interface Pending {
  readonly running: ReadonlyArray<RunId>;
  readonly ready: ReadonlyArray<NodeKey>;
  readonly turn: Option.Option<TurnId>;
  readonly projections: number;
}

/** One node with everything its panel shows. */
export interface NodeState {
  readonly node: Node;
  readonly freshness: Freshness;
  readonly writes: ReadonlyArray<DatasetName>;
  readonly readers: ReadonlyArray<NodeKey>;
  readonly running: Option.Option<RunningRun>;
  /** Newest first. */
  readonly runs: ReadonlyArray<FinishedRun>;
  readonly params: ReadonlyArray<Param>;
}

export interface HistoryQuery {
  readonly filter: HistoryFilter;
  /** Only events before this one. None starts from the newest. */
  readonly before: Option.Option<EventSeq>;
  readonly limit: number;
}

/** History events newest first, each with its readable summary. */
export interface HistoryPage {
  readonly entries: ReadonlyArray<{
    readonly event: HistoryEvent;
    readonly summary: ReadonlyArray<ChangeSummary>;
  }>;
  /** Pass it as `before` for the next page. None on the last page. */
  readonly next: Option.Option<EventSeq>;
}

/** The current version of a dataset, the node that writes it, and where its preview is. */
export interface DatasetReference {
  readonly dataset: DatasetName;
  readonly writer: NodeKey;
  readonly written: DatasetWritten;
}

const runningTurn = (workspace: Workspace) =>
  Option.flatMap(latestTurn(workspace), (turn) =>
    turn._tag === "running" ? Option.some(turn.id) : Option.none(),
  );

/**
 * What the workspace still waits for: runs in flight, nodes ready to run, a running turn and
 * chart payloads to project.
 */
export const pendingIn = (
  workspace: Workspace,
  runtime: RuntimeImage["Service"]["version"],
): Pending => ({
  running: [...workspace.inFlight.values()].map((run) => run.id),
  ready: readyToRun(workspace, runtime),
  turn: runningTurn(workspace),
  projections: payloadsToProject(workspace).length,
});

/** Whether the workspace has caught up with every change: nothing left to run or project. */
export const isSettled = (pending: Pending) =>
  pending.running.length === 0 &&
  pending.ready.length === 0 &&
  Option.isNone(pending.turn) &&
  pending.projections === 0;

const findRun = (workspace: Workspace, id: RunId): Option.Option<Run> =>
  Option.orElse(
    Arr.findFirst([...workspace.inFlight.values()], (run) => run.id === id),
    () => Arr.findFirst([...workspace.runs.values()].flat(), (run) => run.id === id),
  );

const outcomeOf = (applied: Applied, created: Option.Option<Created>): EditOutcome =>
  Option.match(
    Arr.findFirst(applied.events, (event) =>
      event._tag === "history" ? Option.some(event.event) : Option.none(),
    ),
    {
      onNone: () => ({ seq: Option.none(), changes: [], created: Option.none() }),
      onSome: (event) => ({
        seq: Option.some(event.seq),
        changes: event.changes.flatMap(summarize),
        created,
      }),
    },
  );

const sameInstant = Option.makeEquivalence((a: number, b: number) => a === b);

const corrupt = (error: { readonly reason: string }) =>
  new StorageFailure({ operation: "read the workspace log", reason: error.reason });

/** Rebuilds a workspace from its stored log, as it is after every event in it. */
const replayStored = Effect.fn("replayStored")(function* (
  genesis: string,
  events: ReadonlyArray<string>,
) {
  const decoded = yield* Effect.mapError(Effect.fromResult(decodeGenesis(genesis)), corrupt);
  const replayed = yield* Effect.forEach(events, (event) =>
    Effect.mapError(Effect.fromResult(decodeWorkspaceEvent(event)), corrupt),
  );
  return replayWorkspace(decoded, replayed);
});

/**
 * Opens one workspace from its log. Its Durable Object holds one session; tests hold as many
 * as they like.
 *
 * Every change runs alone, in the order it arrived. Each appends its events to the log before
 * the workspace moves on, then brings the workspace up to date: it stops the runner on runs
 * that ended, reuses or starts runs of the nodes that are ready, projects chart payloads and
 * sets the alarm at the next run deadline. Runs and projections finish in the background, as
 * changes of their own.
 *
 * A run in flight when the session closed has no one waiting for its report. Unless its runner
 * reports through `receiveReport`, the alarm ends it as lost after its deadline.
 */
export const openWorkspace = Effect.fn("openWorkspace")(function* (id: WorkspaceId) {
  const log = yield* WorkspaceLog;
  const runner = yield* Runner;
  const ids = yield* Ids;
  const hasher = yield* Hasher;
  const image = yield* RuntimeImage;
  const alarmPort = yield* Alarm;
  const scope = yield* Effect.scope;
  const runtime = image.version;
  const editServices = (effect: ReturnType<typeof toCommand>) =>
    effect.pipe(
      Effect.provideService(Ids, ids),
      Effect.provideService(Hasher, hasher),
      Effect.provideService(Runner, runner),
    );

  const stored = yield* log.load;
  const initial = yield* Option.match(stored, {
    onNone: () => Effect.succeed(Option.none<Workspace>()),
    onSome: ({ genesis, events }) => Effect.map(replayStored(genesis, events), Option.some),
  });

  const state = yield* SubscriptionRef.make(initial);
  const lock = yield* Semaphore.make(1);
  const locked = lock.withPermits(1);
  const runs = yield* FiberMap.make<RunId>();
  /** Payloads being projected now, by `payloadId`. */
  const projecting = new Set<string>();
  let armedAt = Option.none<number>();

  const current = Effect.flatMap(
    SubscriptionRef.get(state),
    Option.match({
      onNone: () => Effect.fail(new WorkspaceNotCreated({ workspace: id })),
      onSome: Effect.succeed,
    }),
  );

  /**
   * Appends the events, with the change's receipt if it has one, then makes their workspace
   * the current one. A change with no events stores only its receipt.
   */
  const commit = Effect.fn("commit")(function* (
    applied: Applied,
    receipt: Option.Option<Receipt> = Option.none(),
  ) {
    if (applied.events.length === 0 && Option.isNone(receipt)) return applied;
    const encoded = yield* Effect.orDie(
      Effect.forEach(applied.events, (event) => Effect.fromResult(encodeWorkspaceEvent(event))),
    );
    yield* log.append(encoded, receipt);
    yield* SubscriptionRef.set(state, Option.some(applied.workspace));
    return applied;
  });

  /** Applies a domain transition to the current workspace and commits it. */
  const apply = <E>(transition: (workspace: Workspace) => Result.Result<Applied, E>) =>
    Effect.flatMap(current, (workspace) =>
      Effect.flatMap(Effect.fromResult(transition(workspace)), (applied) => commit(applied)),
    );

  /**
   * Applies a transition and commits it with the receipt made from its result, which is
   * worked out from the change before anything is stored.
   */
  const settle = <A, E>(
    transition: (workspace: Workspace) => Result.Result<Applied, E>,
    resultOf: (applied: Applied) => A,
    receipt: Receipting<A>,
  ) =>
    Effect.flatMap(current, (workspace) =>
      Effect.flatMap(Effect.fromResult(transition(workspace)), (applied) => {
        const result = resultOf(applied);
        return Effect.as(commit(applied, receipt(result)), { applied, result });
      }),
    );

  const rearm = Effect.fn("rearm")(function* (at: Option.Option<DateTime.Utc>) {
    const millis = Option.map(at, DateTime.toEpochMillis);
    if (sameInstant(millis, armedAt)) return;
    yield* alarmPort.set(at);
    armedAt = millis;
  });

  const inBackground = <A, E>(what: string, effect: Effect.Effect<A, E>) =>
    Effect.forkIn(
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => Effect.logWarning(`workspace ${id}: ${what} failed`, cause)),
      ),
      scope,
    );

  /** Hands a run to the runner. Its report is recorded later, as a change of its own. */
  const launch = Effect.fn("launch")(function* (run: RunningRun) {
    const { nodes, lib } = (yield* current).history.contents;
    for (const node of Option.toArray(Option.fromNullishOr(nodes.get(run.node)))) {
      const job: RunJob = {
        workspace: id,
        run,
        node: node.name,
        source: node.code.source,
        lib: new Map([...lib.values()].map((module) => [module.path, module.code.source])),
      };
      // The report is recorded outside the map: recording it ends the run, which removes the
      // run's fiber from the map, and a fiber must not interrupt itself.
      yield* FiberMap.run(
        runs,
        run.id,
        Effect.matchEffect(runner.run(job), {
          onSuccess: (report) => inBackground("recording a run", locked(finished(run.id, report))),
          onFailure: () => inBackground("ending a lost run", locked(lost(run.id))),
        }),
      );
    }
  });

  /** Reuses an earlier run of a ready node, or starts a new one. */
  const bringUpToDate = Effect.fn("bringUpToDate")(function* (key: NodeKey) {
    const workspace = yield* current;
    const at = yield* DateTime.now;
    const reused = reuseRun(workspace, key, at, runtime);
    if (Result.isSuccess(reused)) return yield* commit(reused.success);
    const started = startNodeRun(workspace, {
      id: yield* ids.run,
      node: key,
      trigger: { _tag: "auto" },
      at,
      runtime,
    });
    if (Result.isFailure(started))
      return yield* Effect.logWarning(
        `workspace ${id}: could not start node ${key}`,
        started.failure,
      );
    yield* commit(started.success);
    for (const run of Option.toArray(
      Option.fromNullishOr(started.success.workspace.inFlight.get(key)),
    ))
      yield* launch(run);
  });

  const projectPayload = (key: PayloadKey) =>
    runner.project(key).pipe(
      Effect.flatMap((projection) =>
        locked(
          Effect.andThen(
            Effect.flatMap(current, (workspace) =>
              commit(recordProjection(workspace, key, projection)),
            ),
            reconcile,
          ),
        ),
      ),
      Effect.ensuring(Effect.sync(() => projecting.delete(payloadId(key)))),
    );

  /**
   * Brings the workspace up to date after a change. It runs under the lock, at the end of
   * every change.
   */
  const reconcile: Effect.Effect<void, StorageFailure | WorkspaceNotCreated> = Effect.suspend(() =>
    Effect.gen(function* () {
      const before = yield* current;
      const ended = Arr.fromIterable(runs)
        .map(([run]) => run)
        .filter((run) => !Option.exists(findRun(before, run), (each) => each._tag === "running"));
      for (const run of ended) yield* FiberMap.remove(runs, run);

      // Each round settles at least one node, so the graph's size bounds the rounds.
      for (let round = 0; round <= before.history.contents.nodes.size; round++) {
        const ready = readyToRun(yield* current, runtime);
        if (ready.length === 0) break;
        for (const key of ready) yield* bringUpToDate(key);
      }

      const workspace = yield* current;
      for (const key of payloadsToProject(workspace)) {
        if (projecting.has(payloadId(key))) continue;
        projecting.add(payloadId(key));
        yield* inBackground("projecting a chart payload", projectPayload(key));
      }
      yield* rearm(nextRunDeadline(workspace));
    }),
  );

  /** Records a run's report. A late report changes nothing, and fails for the caller to log. */
  const finished = (run: RunId, report: RunReport) =>
    Effect.flatMap(DateTime.now, (at) =>
      Effect.andThen(
        apply((workspace) => finishNodeRun(workspace, run, report, at)),
        reconcile,
      ),
    );

  /** Ends a run the runner could not take or finish. */
  const lost = (run: RunId) =>
    Effect.flatMap(DateTime.now, (at) =>
      Effect.andThen(
        apply((workspace) => cancelNodeRun(workspace, run, "lost", at)),
        reconcile,
      ),
    );

  /** Runs one change under the lock, then brings the workspace up to date. */
  const change = <A, E, R>(body: (at: DateTime.Utc) => Effect.Effect<A, E, R>) =>
    locked(
      Effect.gen(function* () {
        const result = yield* body(yield* DateTime.now);
        yield* reconcile;
        return result;
      }),
    );

  /** Applies a transition as a change, and answers with what it did. */
  const edited = <E>(
    transition: (workspace: Workspace, at: DateTime.Utc) => Result.Result<Applied, E>,
    receipt: Receipting<EditOutcome>,
  ) =>
    change((at) =>
      Effect.map(
        settle(
          (workspace) => transition(workspace, at),
          (applied) => outcomeOf(applied, Option.none()),
          receipt,
        ),
        ({ result }) => result,
      ),
    );

  if (Option.isSome(initial)) yield* locked(reconcile);

  return {
    id,

    /** Starts the log with the workspace seed and the runtime image's dependencies. */
    create: Effect.fn("WorkspaceSession.create")(function* (seed: Seed, mode: AgentMode) {
      return yield* locked(
        Effect.gen(function* () {
          if (Option.isSome(yield* SubscriptionRef.get(state)))
            return yield* Effect.fail(new WorkspaceAlreadyCreated({ workspace: id }));
          const genesis: WorkspaceGenesis = {
            seed: {
              key: yield* ids.param,
              name: workspaceSeedName,
              setting: { _tag: "seed", value: seed },
            },
            dependencies: image.dependencies,
            mode,
          };
          yield* log.create(yield* Effect.orDie(Effect.fromResult(encodeGenesis(genesis))));
          yield* SubscriptionRef.set(state, Option.some(createWorkspace(genesis)));
        }),
      );
    }),

    /**
     * Makes one edit, by you or by the agent within its running turn. Each write takes a
     * `receipt`, stored with the change's events, all of them or none.
     */
    edit: (actor: Actor, input: EditInput, receipt: Receipting<EditOutcome> = noReceipt) =>
      change((at) =>
        Effect.gen(function* () {
          const { command, created } = yield* editServices(toCommand(yield* current, input));
          const { result } = yield* settle(
            (workspace) => editWorkspace(workspace, { actor, at, command }),
            (applied) => outcomeOf(applied, created),
            receipt,
          );
          return result;
        }),
      ),
    undo: (unit: UndoUnit, by: Principal, receipt: Receipting<EditOutcome> = noReceipt) =>
      edited((workspace, at) => undoWorkspace(workspace, unit, at, by), receipt),
    redo: (by: Principal, receipt: Receipting<EditOutcome> = noReceipt) =>
      edited((workspace, at) => redoWorkspace(workspace, at, by), receipt),
    revert: (to: EventSeq, by: Principal, receipt: Receipting<EditOutcome> = noReceipt) =>
      edited((workspace, at) => revertWorkspace(workspace, to, at, by), receipt),
    setMode: (mode: AgentMode, receipt: Receipting<AgentMode> = noReceipt) =>
      change((at) =>
        Effect.map(
          settle(
            (workspace) => setMode(workspace, mode, at),
            (applied) => applied.workspace.mode,
            receipt,
          ),
          ({ result }) => result,
        ),
      ),

    /** Starts an agent turn for a principal. The agent loop that drives it is not here. */
    startTurn: (origin: TurnOrigin, by: Principal, receipt: Receipting<TurnId> = noReceipt) =>
      change((at) =>
        Effect.gen(function* () {
          const turn = yield* ids.turn;
          yield* settle(
            (workspace) => startWorkspaceTurn(workspace, { id: turn, origin, by, at }),
            () => turn,
            receipt,
          );
          return turn;
        }),
      ),
    /** Stops a running turn, and answers with it, finished, if it was found. */
    stopTurn: (turn: TurnId, receipt: Receipting<Option.Option<FinishedTurn>> = noReceipt) =>
      change((at) =>
        Effect.map(
          settle(
            (workspace) => changeTurn(workspace, turn, { _tag: "stop" }, at),
            (applied) =>
              Arr.findFirst(
                applied.workspace.turns,
                (each): each is FinishedTurn => each.id === turn && each._tag === "finished",
              ),
            receipt,
          ),
          ({ result }) => result,
        ),
      ),
    /** Records a turn's cost, a tool call, or its end; stopping it is a change too. */
    changeTurn: (turn: Parameters<typeof changeTurn>[1], turnChange: TurnChange) =>
      change((at) =>
        Effect.asVoid(apply((workspace) => changeTurn(workspace, turn, turnChange, at))),
      ),

    /** Runs a node now, pinned or not, superseding its run in flight. */
    requestRun: (node: NodeKey, receipt: Receipting<RunId> = noReceipt) =>
      change((at) =>
        Effect.gen(function* () {
          const run = yield* ids.run;
          const { applied } = yield* settle(
            (workspace) =>
              startNodeRun(workspace, {
                id: run,
                node,
                trigger: { _tag: "requested" },
                at,
                runtime,
              }),
            () => run,
            receipt,
          );
          for (const started of Option.toArray(
            Option.fromNullishOr(applied.workspace.inFlight.get(node)),
          ))
            yield* launch(started);
          return run;
        }),
      ),
    /**
     * Stops a run, and answers with it, finished, if it was found. The node waits until you
     * ask for a run or edit again.
     */
    stopRun: (run: RunId, receipt: Receipting<Option.Option<FinishedRun>> = noReceipt) =>
      change((at) =>
        Effect.map(
          settle(
            (workspace) => cancelNodeRun(workspace, run, "stopped", at),
            (applied) =>
              Arr.findFirst([...applied.workspace.runs.values()].flat(), (each) => each.id === run),
            receipt,
          ),
          ({ result }) => result,
        ),
      ),
    /**
     * Records a run's report, from a runner that answers from outside. A runner reached
     * through the `Runner` port reports by itself.
     */
    receiveReport: (run: RunId, report: RunReport) => locked(finished(run, report)),
    /** What the object's alarm does: ends the runs past their deadline as lost. */
    alarm: locked(
      Effect.gen(function* () {
        armedAt = Option.none();
        const at = yield* DateTime.now;
        for (const run of lostRuns(yield* current, at))
          yield* apply((workspace) => cancelNodeRun(workspace, run, "lost", at));
        yield* reconcile;
      }),
    ),

    /** The workspace as it is now. */
    current,
    pending: Effect.map(current, (workspace) => pendingIn(workspace, runtime)),
    /** Waits until the workspace has settled, or answers with what is still pending. */
    awaitSettled: (timeout: Duration.Input) =>
      Effect.gen(function* () {
        yield* current;
        const settled = yield* SubscriptionRef.changes(state).pipe(
          Stream.filter((workspace) =>
            Option.exists(workspace, (each) => isSettled(pendingIn(each, runtime))),
          ),
          Stream.runHead,
          Effect.timeoutOption(timeout),
        );
        const workspace = yield* current;
        return Option.isSome(Option.flatten(settled))
          ? Result.succeed(workspace)
          : Result.fail(pendingIn(workspace, runtime));
      }),
    node: (key: NodeKey) =>
      Effect.gen(function* () {
        const workspace = yield* current;
        const node = yield* Option.match(
          Option.fromNullishOr(workspace.history.contents.nodes.get(key)),
          {
            onNone: () => Effect.fail(new NotFound({ what: "node", id: key })),
            onSome: Effect.succeed,
          },
        );
        const state: NodeState = {
          node,
          freshness: yield* Effect.fromResult(nodeFreshness(workspace, key, runtime)),
          writes: Arr.sort(
            [...workspace.writers].flatMap(([name, writer]) => (writer === key ? [name] : [])),
            Order.String,
          ),
          readers: readersOf(workspace, key),
          running: Option.fromNullishOr(workspace.inFlight.get(key)),
          runs: [...runsOf(workspace, key)].reverse(),
          params: paramsAffecting(workspace, key),
        };
        return state;
      }),
    history: ({ filter, before, limit }: HistoryQuery) =>
      Effect.map(current, (workspace): HistoryPage => {
        const matching = filterHistory(workspace.history, filter)
          .filter((event) =>
            Option.match(before, { onNone: () => true, onSome: (seq) => event.seq < seq }),
          )
          .reverse();
        const page = matching.slice(0, limit);
        return {
          entries: page.map((event) => ({ event, summary: event.changes.flatMap(summarize) })),
          next:
            matching.length > limit
              ? Option.map(Arr.last(page), (event) => event.seq)
              : Option.none(),
        };
      }),
    /** A run's log tail. A run in flight or cancelled has none. */
    runLog: (run: RunId) =>
      Effect.gen(function* () {
        const found = yield* Option.match(findRun(yield* current, run), {
          onNone: () => Effect.fail(new RunNotFound({ run })),
          onSome: Effect.succeed,
        });
        return found._tag === "finished" && found.outcome._tag !== "cancelled"
          ? Option.some(found.outcome.log)
          : Option.none();
      }),
    /** Where the current version of a dataset and its preview are. */
    dataset: (name: DatasetName) =>
      Effect.gen(function* () {
        const workspace = yield* current;
        const found = Option.all({
          written: Option.fromNullishOr(datasetsNow(workspace).get(name)),
          writer: Option.fromNullishOr(workspace.writers.get(name)),
        });
        return yield* Option.match(found, {
          onNone: () => Effect.fail(new DatasetNotFound({ dataset: name })),
          onSome: (each): Effect.Effect<DatasetReference> =>
            Effect.succeed({ dataset: name, ...each }),
        });
      }),
    /** A chart's view, or none while it has never succeeded. */
    chart: (key: NodeKey) =>
      Effect.flatMap(current, (workspace) => Effect.fromResult(chartView(workspace, key))),
  };
});

/** One live workspace. */
export type WorkspaceSession = Effect.Success<ReturnType<typeof openWorkspace>>;
