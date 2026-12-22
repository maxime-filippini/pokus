import type {
  GraphNode,
  HistoryEntry,
  NodeDetail,
  NodeSummary,
  RunningView,
  RunView,
  WorkspaceSummary,
} from "@pokus/contracts";
import { isSettled, pendingIn, type NodeState } from "@pokus/application";
import {
  latestTurn,
  latestUndoable,
  nodeFreshness,
  principalOf,
  runsOf,
  summarize,
  type FinishedRun,
  type Freshness,
  type HistoryEvent,
  type NodeKey,
  type RunningRun,
  type RuntimeVersion,
  type Workspace,
} from "@pokus/domain";
import { Array as Arr, Option, Order, Result } from "effect";

/**
 * The API's views of a workspace, built from the domain's values. Each lists only the fields
 * its view names: run logs and manifests have endpoints of their own.
 */

/** A finished run without its log. */
export const runView = (run: FinishedRun): RunView => {
  const { outcome } = run;
  if (outcome._tag === "cancelled") return { ...run, outcome };
  const { log: _log, ...rest } = outcome;
  return { ...run, outcome: rest };
};

/** A run in flight without its manifest. */
export const runningView = ({ manifest: _manifest, ...run }: RunningRun): RunningView => run;

const byName = Order.mapInput(Order.String, (each: { readonly name: string }) => each.name);

/** A node's freshness. Every node the workspace holds has one. */
const freshnessOf = (workspace: Workspace, key: NodeKey, runtime: RuntimeVersion): Freshness =>
  Result.getOrThrowWith(
    nodeFreshness(workspace, key, runtime),
    () => new Error(`node ${key} is in the workspace but has no freshness`),
  );

const writesOf = (workspace: Workspace, key: NodeKey) =>
  Arr.sort(
    [...workspace.writers].flatMap(([name, writer]) => (writer === key ? [name] : [])),
    Order.String,
  );

/** The workspace at a glance, as the summary and `settled` return it. */
export const summaryOf = (
  id: WorkspaceSummary["id"],
  workspace: Workspace,
  runtime: RuntimeVersion,
): WorkspaceSummary => {
  const { contents } = workspace.history;
  const nodes: NodeSummary[] = Arr.sort([...contents.nodes.values()], byName).map((node) => ({
    key: node.key,
    name: node.name,
    kind: node.kind,
    rebuild: node.rebuild,
    freshness: freshnessOf(workspace, node.key, runtime),
    latest: Option.map(Arr.last(runsOf(workspace, node.key)), (run) => ({
      run: run.id,
      outcome: run.outcome._tag,
      finishedAt: run.finishedAt,
    })),
    running: Option.map(Option.fromNullishOr(workspace.inFlight.get(node.key)), (run) => run.id),
  }));
  return {
    id,
    mode: workspace.mode,
    lastEvent: Option.map(Arr.last(workspace.history.events), (event) => event.seq),
    undo: latestUndoable(workspace.history),
    redo: workspace.history.undone.length > 0,
    nodes,
    params: Arr.sort([...contents.params.values()], byName),
    running: [...workspace.inFlight.values()].map(runningView),
    latestTurn: latestTurn(workspace),
    settled: isSettled(pendingIn(workspace, runtime)),
  };
};

/** One node in full, from what the session says about it. */
export const nodeDetailOf = (state: NodeState): NodeDetail => ({
  node: state.node,
  freshness: state.freshness,
  writes: state.writes,
  readers: state.readers,
  running: state.running,
  runs: state.runs.slice(0, 20).map(runView),
  params: state.params,
});

/** Every node with its inputs and what it writes. */
export const graphOf = (workspace: Workspace, runtime: RuntimeVersion): ReadonlyArray<GraphNode> =>
  Arr.sort([...workspace.history.contents.nodes.values()], byName).map((node) => ({
    key: node.key,
    name: node.name,
    kind: node.kind,
    inputs: Arr.sort([...node.inputs], Order.String),
    writes: writesOf(workspace, node.key),
    freshness: freshnessOf(workspace, node.key, runtime),
  }));

/** One history event, summarised, with the principal behind it. */
export const historyEntryOf = (workspace: Workspace, event: HistoryEvent): HistoryEntry => ({
  seq: event.seq,
  at: event.at,
  kind: event._tag,
  actor: event._tag === "edit" ? event.actor : { _tag: "user", by: event.by },
  by: principalOf(workspace, event),
  unit: event._tag === "undo" || event._tag === "redo" ? Option.some(event.unit) : Option.none(),
  to: event._tag === "revert" ? Option.some(event.to) : Option.none(),
  summary: event.changes.flatMap(summarize),
});
