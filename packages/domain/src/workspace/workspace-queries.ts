import { Array, DateTime, Duration, Option, Order, Schema } from "effect";
import type { Principal } from "../principal.ts";
import { dependencyChanges, PackageChange } from "./dependencies.ts";
import { upstreamOf } from "./graph.ts";
import type { Change, History, HistoryEvent } from "./history.ts";
import { RunLimits } from "./limits.ts";
import {
  DatasetName,
  LibModulePath,
  NodeKey,
  NodeName,
  ParamName,
  RunId,
  TurnId,
} from "./names.ts";
import { NodeKind, RebuildPolicy, Revision, type Node } from "./nodes.ts";
import { ParamSettingValue, type Param, type ParamSetting } from "./params.ts";
import type { RunningRun } from "./runs.ts";
import { graphOf, runsOf, type Workspace } from "./workspace.ts";

const byName = Order.mapInput(Order.String, (param: Param) => param.name);

/**
 * The params that affect a node, for the Parameters panel: those its latest settled run read,
 * and those read by everything upstream of it, in name order. A node that never ran shows the
 * params of its upstream only, until its first run says what it reads.
 */
export const paramsAffecting = (workspace: Workspace, key: NodeKey): ReadonlyArray<Param> => {
  const read = new Set(
    [key, ...upstreamOf(graphOf(workspace), key)].flatMap((node) =>
      Option.match(
        Array.findLast(runsOf(workspace, node), (run) =>
          run.outcome._tag === "cancelled" ? Option.none() : Option.some(run.outcome.reads),
        ),
        { onNone: () => [], onSome: (reads) => [...reads.params.keys()] },
      ),
    ),
  );
  return Array.sort(
    [...workspace.history.contents.params.values()].filter((param) => read.has(param.name)),
    byName,
  );
};

/** How long past its timeout a run may stay silent before it counts as lost. */
export const lostRunGrace = Duration.minutes(1);

/** When a run in flight counts as lost: its timeout plus `lostRunGrace` after it started. */
export const runDeadline = (run: RunningRun): DateTime.Utc =>
  DateTime.addDuration(run.startedAt, Duration.sum(run.manifest.limits.timeout, lostRunGrace));

/** The runs in flight past their deadline, to end with `cancelNodeRun(…, "lost")`. */
export const lostRuns = (workspace: Workspace, now: DateTime.Utc): ReadonlyArray<RunId> =>
  [...workspace.inFlight.values()]
    .filter((run) => DateTime.isLessThanOrEqualTo(runDeadline(run), now))
    .map((run) => run.id);

/** The earliest deadline of the runs in flight, to set the Durable Object's alarm. */
export const nextRunDeadline = (workspace: Workspace): Option.Option<DateTime.Utc> =>
  Array.match([...workspace.inFlight.values()].map(runDeadline), {
    onEmpty: () => Option.none(),
    onNonEmpty: (deadlines) => Option.some(Array.min(deadlines, DateTime.Order)),
  });

/** What the History view filters by. None means any. */
export interface HistoryFilter {
  readonly node: Option.Option<NodeKey>;
  readonly actor: Option.Option<"user" | "agent">;
  readonly turn: Option.Option<TurnId>;
}

const actorOf = (event: HistoryEvent) =>
  event._tag === "edit" ? event.actor._tag : ("user" as const);

const turnOf = (event: HistoryEvent): Option.Option<TurnId> => {
  switch (event._tag) {
    case "edit":
      return event.actor._tag === "agent" ? Option.some(event.actor.turn) : Option.none();
    case "undo":
    case "redo":
      return event.unit._tag === "turn" ? Option.some(event.unit.turn) : Option.none();
    case "revert":
      return Option.none();
  }
};

/**
 * The principal behind a history event: whoever asked for it, or for an agent edit, whoever
 * started its turn.
 */
export const principalOf = (workspace: Workspace, event: HistoryEvent): Principal => {
  if (event._tag !== "edit") return event.by;
  const { actor } = event;
  if (actor._tag === "user") return actor.by;
  return Option.match(
    Array.findFirst(workspace.turns, (turn) => turn.id === actor.turn),
    {
      // An agent edit is only ever recorded within its running turn, so its turn is there.
      onNone: () => "owner",
      onSome: (turn) => turn.by,
    },
  );
};

/**
 * The events that match every filter, in log order. An undo or redo of a turn counts as
 * part of that turn, and is yours.
 */
export const filterHistory = (
  history: History,
  filter: HistoryFilter,
): ReadonlyArray<HistoryEvent> =>
  history.events.filter(
    (event) =>
      Option.match(filter.node, {
        onNone: () => true,
        onSome: (key) =>
          event.changes.some((change) => change._tag === "node" && change.key === key),
      }) &&
      Option.match(filter.actor, {
        onNone: () => true,
        onSome: (actor) => actorOf(event) === actor,
      }) &&
      Option.match(filter.turn, {
        onNone: () => true,
        onSome: (turn) => Option.contains(turnOf(event), turn),
      }),
  );

/** One readable fact about a change, as the History view and the agent's context show it. */
export const ChangeSummary = Schema.Union([
  Schema.TaggedStruct("node_created", { node: NodeName, kind: NodeKind }),
  Schema.TaggedStruct("node_deleted", { node: NodeName }),
  Schema.TaggedStruct("node_renamed", { from: NodeName, to: NodeName }),
  Schema.TaggedStruct("code_saved", { node: NodeName, revision: Revision }),
  Schema.TaggedStruct("inputs_changed", {
    node: NodeName,
    added: Schema.Array(DatasetName),
    removed: Schema.Array(DatasetName),
  }),
  Schema.TaggedStruct("rebuild_changed", { node: NodeName, rebuild: RebuildPolicy }),
  /** None means back to the defaults. */
  Schema.TaggedStruct("limits_changed", { node: NodeName, limits: Schema.Option(RunLimits) }),
  Schema.TaggedStruct("param_created", { param: ParamName }),
  Schema.TaggedStruct("param_deleted", { param: ParamName }),
  Schema.TaggedStruct("param_renamed", { from: ParamName, to: ParamName }),
  Schema.TaggedStruct("param_set", {
    param: ParamName,
    from: ParamSettingValue,
    to: ParamSettingValue,
  }),
  Schema.TaggedStruct("param_reconfigured", { param: ParamName }),
  Schema.TaggedStruct("param_retyped", {
    param: ParamName,
    from: Schema.String,
    to: Schema.String,
  }),
  Schema.TaggedStruct("lib_created", { module: LibModulePath }),
  Schema.TaggedStruct("lib_deleted", { module: LibModulePath }),
  Schema.TaggedStruct("lib_saved", { module: LibModulePath, revision: Revision }),
  Schema.TaggedStruct("packages_changed", { changes: Schema.Array(PackageChange) }),
]).annotate({ identifier: "ChangeSummary" });
export type ChangeSummary = typeof ChangeSummary.Type;

const sameValue = Schema.toEquivalence(ParamSettingValue);
const sameLimits = Option.makeEquivalence(Schema.toEquivalence(RunLimits));
const sorted = <A extends string>(names: Iterable<A>) => Array.sort([...names], Order.String);

/** A setting's config: everything but its value, in a form that compares by content. */
const configOf = (setting: ParamSetting) =>
  JSON.stringify(Object.entries(setting).filter(([field]) => field !== "value"));

const nodeSummaries = (before: Node, after: Node): ReadonlyArray<ChangeSummary> => {
  const node = after.name;
  const added = sorted([...after.inputs].filter((input) => !before.inputs.has(input)));
  const removed = sorted([...before.inputs].filter((input) => !after.inputs.has(input)));
  return [
    ...(before.name === after.name
      ? []
      : [{ _tag: "node_renamed", from: before.name, to: after.name } as const]),
    ...(before.code.hash === after.code.hash
      ? []
      : [{ _tag: "code_saved", node, revision: after.code.revision } as const]),
    ...(added.length + removed.length === 0
      ? []
      : [{ _tag: "inputs_changed", node, added, removed } as const]),
    ...(before.rebuild === after.rebuild
      ? []
      : [{ _tag: "rebuild_changed", node, rebuild: after.rebuild } as const]),
    ...(sameLimits(before.limits, after.limits)
      ? []
      : [{ _tag: "limits_changed", node, limits: after.limits } as const]),
  ];
};

const paramSummaries = (before: Param, after: Param): ReadonlyArray<ChangeSummary> => {
  const param = after.name;
  const renamed: ReadonlyArray<ChangeSummary> =
    before.name === after.name ? [] : [{ _tag: "param_renamed", from: before.name, to: param }];
  if (before.setting._tag !== after.setting._tag)
    return [
      ...renamed,
      { _tag: "param_retyped", param, from: before.setting._tag, to: after.setting._tag },
    ];
  return [
    ...renamed,
    ...(configOf(before.setting) === configOf(after.setting)
      ? []
      : [{ _tag: "param_reconfigured", param } as const]),
    ...(sameValue(before.setting.value, after.setting.value)
      ? []
      : [
          {
            _tag: "param_set",
            param,
            from: before.setting.value,
            to: after.setting.value,
          } as const,
        ]),
  ];
};

/** What a change did, in readable facts. */
export const summarize = (change: Change): ReadonlyArray<ChangeSummary> => {
  switch (change._tag) {
    case "node": {
      const { before, after } = change;
      if (Option.isNone(before))
        return Option.toArray(
          Option.map(after, ({ name, kind }) => ({ _tag: "node_created", node: name, kind })),
        );
      if (Option.isNone(after)) return [{ _tag: "node_deleted", node: before.value.name }];
      return nodeSummaries(before.value, after.value);
    }
    case "param": {
      const { before, after } = change;
      if (Option.isNone(before))
        return Option.toArray(
          Option.map(after, ({ name }) => ({ _tag: "param_created", param: name })),
        );
      if (Option.isNone(after)) return [{ _tag: "param_deleted", param: before.value.name }];
      return paramSummaries(before.value, after.value);
    }
    case "lib": {
      const { path, before, after } = change;
      if (Option.isNone(before)) return [{ _tag: "lib_created", module: path }];
      if (Option.isNone(after)) return [{ _tag: "lib_deleted", module: path }];
      return before.value.code.hash === after.value.code.hash
        ? []
        : [{ _tag: "lib_saved", module: path, revision: after.value.code.revision }];
    }
    case "dependencies":
      return [
        { _tag: "packages_changed", changes: dependencyChanges(change.before, change.after) },
      ];
  }
};
