import { Array, DateTime, Option, Result, Schema } from "effect";
import { findReusableRun, freshness, type Freshness, type WorkspaceNow } from "./freshness.ts";
import { claimDatasets, runnable, type DatasetHasWriter, type InputCycle } from "./graph.ts";
import { defaultRunLimits } from "./limits.ts";
import { DatasetName, NodeKey, NodeName, RunId } from "./names.ts";
import type { History } from "./history.ts";
import type { Node } from "./nodes.ts";
import {
  cancelRun,
  finishRun,
  RunAlreadyFinished,
  startRun,
  type DatasetWritten,
  type FinishedRun,
  type InputsMissing,
  type Run,
  type RunEnvironment,
  type RunReads,
  type RunReport,
  type RunTrigger,
  type RuntimeVersion,
} from "./runs.ts";
import { recordFailedRun } from "./turns.ts";
import {
  applied,
  graphOf,
  latestSucceeded,
  latestTurn,
  NotFound,
  runsOf,
  TurnNotRunning,
  writtenBy,
  type Applied,
  type Workspace,
  type WorkspaceEvent,
} from "./workspace.ts";

/** No run of the workspace has that id. */
export class RunNotFound extends Schema.TaggedError<RunNotFound>()("RunNotFound", {
  run: RunId,
}) {}

/** No earlier run of the node matches the workspace now. Run it instead. */
export class NothingToReuse extends Schema.TaggedError<NothingToReuse>()("NothingToReuse", {
  node: NodeName,
}) {}

/** The current version of each dataset: what its writer's latest successful run wrote. */
export const datasetsNow = (workspace: Workspace): ReadonlyMap<DatasetName, DatasetWritten> =>
  new Map(
    [...workspace.writers].flatMap(([dataset, writer]) =>
      Option.toArray(
        Option.flatMap(latestSucceeded(runsOf(workspace, writer)), (run) =>
          run.outcome._tag === "succeeded" && run.outcome.output._tag === "datasets"
            ? Option.fromNullishOr(run.outcome.output.written.get(dataset))
            : Option.none(),
        ),
      ).map((written) => [dataset, written] as const),
    ),
  );

/** Every dataset, param and lib module in the workspace now, as a run's manifest holds them. */
export const availableNow = (workspace: Workspace): RunReads => {
  const { params, lib } = workspace.history.contents;
  return {
    datasets: new Map([...datasetsNow(workspace)].map(([name, { hash }]) => [name, hash])),
    params: new Map([...params.values()].map(({ name, setting }) => [name, setting.value])),
    lib: new Map([...lib.values()].map(({ path, code }) => [path, code.hash])),
  };
};

/** The lockfile now, with the runtime image the application runs nodes on. */
export const environmentNow = (workspace: Workspace, runtime: RuntimeVersion): RunEnvironment => ({
  lockfile: workspace.history.contents.dependencies.lockfile,
  runtime,
});

const nowFor = (
  workspace: Workspace,
  node: Node,
  runtime: RuntimeVersion,
  available: RunReads,
): WorkspaceNow => ({
  codeHash: node.code.hash,
  environment: environmentNow(workspace, runtime),
  limits: Option.getOrElse(node.limits, () => defaultRunLimits),
  inputs: node.inputs,
  available,
});

const findNode = (workspace: Workspace, key: NodeKey): Result.Result<Node, NotFound> =>
  Option.match(Option.fromNullishOr(workspace.history.contents.nodes.get(key)), {
    onNone: () => Result.fail(new NotFound({ what: "node", id: key })),
    onSome: (node) => Result.succeed(node),
  });

/** Whether a node's latest settled run still matches the workspace. */
export const nodeFreshness = (
  workspace: Workspace,
  key: NodeKey,
  runtime: RuntimeVersion,
): Result.Result<Freshness, NotFound> =>
  Result.map(findNode(workspace, key), (node) =>
    freshness(runsOf(workspace, key), nowFor(workspace, node, runtime, availableNow(workspace))),
  );

/**
 * Whether a node holds back from rebuilding by itself: you stopped its latest run, or its last
 * two runs were lost, and nothing was edited since. A node you stopped stays stopped until you
 * ask for a run or edit again. A node lost twice likely has no runner, and starting it again
 * after every timeout would not help.
 */
const heldBack = (runs: ReadonlyArray<FinishedRun>, history: History) => {
  const cancelledFor = (run: Option.Option<FinishedRun>) =>
    Option.flatMap(run, ({ outcome }) =>
      outcome._tag === "cancelled" ? Option.some(outcome.reason) : Option.none(),
    );
  return Option.match(Array.last(runs), {
    onNone: () => false,
    onSome: (last) => {
      const latest = cancelledFor(Option.some(last));
      const stopped = Option.contains(latest, "stopped");
      const lostTwice =
        Option.contains(latest, "lost") &&
        Option.contains(cancelledFor(Option.fromNullishOr(runs.at(-2))), "lost");
      const editedSince = Option.exists(Array.last(history.events), (event) =>
        DateTime.isGreaterThan(event.at, last.finishedAt),
      );
      return (stopped || lostTwice) && !editedSince;
    },
  });
};

/**
 * The nodes to bring up to date next, in name order. A node waits when it rebuilds
 * automatically, has every declared input, is not fresh, and is not held back. It is ready
 * once nothing upstream of it waits or runs. For each, reuse an earlier run if one matches,
 * or start a run.
 */
export const readyToRun = (
  workspace: Workspace,
  runtime: RuntimeVersion,
): ReadonlyArray<NodeKey> => {
  const available = availableNow(workspace);
  const waiting = [...workspace.history.contents.nodes.values()].filter((node) => {
    const runs = runsOf(workspace, node.key);
    return (
      node.rebuild === "auto" &&
      [...node.inputs].every((dataset) => available.datasets.has(dataset)) &&
      freshness(runs, nowFor(workspace, node, runtime, available))._tag !== "fresh" &&
      !heldBack(runs, workspace.history)
    );
  });
  return runnable(
    graphOf(workspace),
    new Set(waiting.map(({ key }) => key)),
    new Set(workspace.inFlight.keys()),
  );
};

export interface RunRequest {
  readonly id: RunId;
  readonly node: NodeKey;
  readonly trigger: RunTrigger;
  readonly at: DateTime.Utc;
  readonly runtime: RuntimeVersion;
}

/**
 * Starts a run of a node with everything the workspace holds now. The node's run in flight,
 * if any, is superseded. The agent can start runs only within its running turn.
 */
export const startNodeRun = (
  workspace: Workspace,
  request: RunRequest,
): Result.Result<Applied, NotFound | InputsMissing | TurnNotRunning> =>
  Result.gen(function* () {
    const node = yield* findNode(workspace, request.node);
    const { trigger } = request;
    if (
      trigger._tag === "agent" &&
      !Option.exists(
        latestTurn(workspace),
        (turn) => turn.id === trigger.turn && turn._tag === "running",
      )
    )
      return yield* Result.fail(new TurnNotRunning({ turn: trigger.turn }));
    const running = yield* startRun({
      id: request.id,
      node,
      trigger,
      startedAt: request.at,
      environment: environmentNow(workspace, request.runtime),
      available: availableNow(workspace),
    });
    const superseded = Option.flatMap(
      Option.fromNullishOr(workspace.inFlight.get(node.key)),
      (previous) => Result.getSuccess(cancelRun(previous, "superseded", request.at)),
    );
    return applied(workspace, [
      ...Option.toArray(superseded).map((run): WorkspaceEvent => ({ _tag: "run_finished", run })),
      { _tag: "run_started", run: running },
    ]);
  });

const runById = (workspace: Workspace, id: RunId): Result.Result<Run, RunNotFound> => {
  const running: Option.Option<Run> = Array.findFirst(
    [...workspace.inFlight.values()],
    (run) => run.id === id,
  );
  const found = Option.orElse(running, () =>
    Array.findFirst([...workspace.runs.values()].flat(), (run) => run.id === id),
  );
  return Option.match(found, {
    onNone: () => Result.fail(new RunNotFound({ run: id })),
    onSome: (run) => Result.succeed(run),
  });
};

const claimProblem = (error: DatasetHasWriter | InputCycle) =>
  error._tag === "DatasetHasWriter"
    ? `wrote dataset \`${error.dataset}\`, which node \`${error.writer}\` writes`
    : `its datasets would close a cycle: ${error.cycle.join(" → ")}`;

/**
 * A succeeded run whose datasets can't be claimed — another node writes one, or writing them
 * closes a cycle — fails with cause `contract`, and none of its outputs are recorded.
 */
const checkClaims = (workspace: Workspace, run: FinishedRun): FinishedRun => {
  const { outcome } = run;
  const node = Option.fromNullishOr(workspace.history.contents.nodes.get(run.node));
  if (outcome._tag !== "succeeded" || Option.isNone(node)) return run;
  return Result.match(claimDatasets(graphOf(workspace), node.value, writtenBy(run)), {
    onSuccess: () => run,
    onFailure: (error) => ({
      ...run,
      outcome: {
        _tag: "failed",
        reads: outcome.reads,
        cause: "contract",
        message: claimProblem(error),
        log: outcome.log,
      },
    }),
  });
};

/** A failed run started by the agent counts against its turn, which fails at the limit. */
const turnAfterFailure = (
  workspace: Workspace,
  run: FinishedRun,
  at: DateTime.Utc,
): ReadonlyArray<WorkspaceEvent> => {
  const { trigger } = run;
  if (trigger._tag !== "agent" || run.outcome._tag !== "failed") return [];
  return Option.toArray(
    Option.flatMap(
      Array.findFirst(workspace.turns, (turn) => turn.id === trigger.turn),
      (turn) => Result.getSuccess(recordFailedRun(turn, at)),
    ),
  ).map((turn) => ({ _tag: "turn", turn }));
};

/**
 * Records what a run reported. A late or repeated report is refused with
 * `RunAlreadyFinished`, so the caller can log and drop it.
 */
export const finishNodeRun = (
  workspace: Workspace,
  id: RunId,
  report: RunReport,
  at: DateTime.Utc,
): Result.Result<Applied, RunNotFound | RunAlreadyFinished> =>
  Result.gen(function* () {
    const run = checkClaims(workspace, yield* finishRun(yield* runById(workspace, id), report, at));
    return applied(workspace, [
      { _tag: "run_finished", run },
      ...turnAfterFailure(workspace, run, at),
    ]);
  });

/**
 * Ends a run in flight: you stopped it, or it was lost — its Sprite went away and it never
 * reported, so a Durable Object alarm ends it once its timeout has passed.
 */
export const cancelNodeRun = (
  workspace: Workspace,
  id: RunId,
  reason: "stopped" | "lost",
  at: DateTime.Utc,
): Result.Result<Applied, RunNotFound | RunAlreadyFinished> =>
  Result.gen(function* () {
    const run = yield* cancelRun(yield* runById(workspace, id), reason, at);
    return applied(workspace, [{ _tag: "run_finished", run }]);
  });

/**
 * Makes an earlier successful run the node's latest again, when it used exactly what the
 * workspace holds now. This is what makes an undo instant: nothing reruns.
 */
export const reuseRun = (
  workspace: Workspace,
  key: NodeKey,
  at: DateTime.Utc,
  runtime: RuntimeVersion,
): Result.Result<Applied, NotFound | NothingToReuse | DatasetHasWriter | InputCycle> =>
  Result.gen(function* () {
    const node = yield* findNode(workspace, key);
    const run = yield* Option.match(
      findReusableRun(
        runsOf(workspace, key),
        nowFor(workspace, node, runtime, availableNow(workspace)),
      ),
      {
        onNone: () => Result.fail(new NothingToReuse({ node: node.name })),
        onSome: (each) => Result.succeed(each),
      },
    );
    const written = writtenBy(run);
    if (written.size > 0) yield* claimDatasets(graphOf(workspace), node, written);
    return applied(workspace, [{ _tag: "run_reused", node: key, run: run.id, at }]);
  });
