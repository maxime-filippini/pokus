import {
  Actor,
  AgentMode,
  ChangeSummary,
  ChartPayloadStatus,
  ColumnName,
  DatasetName,
  DatasetWritten,
  EventSeq,
  FinishedRun,
  Freshness,
  Node,
  NodeKey,
  NodeKind,
  NodeName,
  Param,
  ParamKey,
  Principal,
  RebuildPolicy,
  RunId,
  RunLog,
  RunOutcome,
  RunOutput,
  RunningRun,
  Turn,
  UndoUnit,
  WorkspaceId,
} from "@pokus/domain";
import { Schema, Struct } from "effect";

/** The most nodes, params or runs a workspace view lists. Lists past it are paged. */
export const maxListed = 500;

const listOf = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).check(Schema.isMaxLength(maxListed));

/** How a run ended, without its log, which has its own endpoint. */
const [succeeded, failed, limitExceeded, cancelled] = RunOutcome.members;
export const RunOutcomeView = Schema.Union([
  succeeded.mapFields(Struct.omit(["log"])),
  failed.mapFields(Struct.omit(["log"])),
  limitExceeded.mapFields(Struct.omit(["log"])),
  cancelled,
]);
export type RunOutcomeView = typeof RunOutcomeView.Type;

/** A finished run, as lists show it: no log. */
export const RunView = FinishedRun.mapFields((fields) => ({
  ...fields,
  outcome: RunOutcomeView,
}));
export type RunView = typeof RunView.Type;

/** A run in flight, as lists show it: no manifest. */
export const RunningView = RunningRun.mapFields(Struct.omit(["manifest"]));
export type RunningView = typeof RunningView.Type;

/** The end of a node's latest finished run, for the dot in the node list. */
export const LatestRun = Schema.Struct({
  run: RunId,
  outcome: Schema.Literals(["succeeded", "failed", "limit_exceeded", "cancelled"]),
  finishedAt: Schema.DateTimeUtc,
});
export type LatestRun = typeof LatestRun.Type;

/** One node in the node list. */
export const NodeSummary = Schema.Struct({
  key: NodeKey,
  name: NodeName,
  kind: NodeKind,
  rebuild: RebuildPolicy,
  freshness: Freshness,
  latest: Schema.Option(LatestRun),
  running: Schema.Option(RunId),
});
export type NodeSummary = typeof NodeSummary.Type;

/**
 * A workspace at a glance: what the UI shows around the selected node, and what `settled`
 * returns. A later live feed sends this same shape.
 */
export const WorkspaceSummary = Schema.Struct({
  id: WorkspaceId,
  mode: AgentMode,
  /** The latest entry in the history, if any. */
  lastEvent: Schema.Option(EventSeq),
  /** What ⌘Z would undo now. */
  undo: Schema.Option(UndoUnit),
  /** Whether ⇧⌘Z would redo something now. */
  redo: Schema.Boolean,
  /** In name order. */
  nodes: listOf(NodeSummary),
  /** In name order. */
  params: listOf(Param),
  running: listOf(RunningView),
  latestTurn: Schema.Option(Turn),
  /** No run in flight or about to start, no turn running and no chart payload pending. */
  settled: Schema.Boolean,
});
export type WorkspaceSummary = typeof WorkspaceSummary.Type;

/** The runs a node view lists, newest first. Older runs are in the history of runs, later. */
export const maxRecentRuns = 20;

/** One node in full: its code, inputs, where it stands and its recent runs. */
export const NodeDetail = Schema.Struct({
  node: Node,
  freshness: Freshness,
  /** The datasets it writes now. */
  writes: Schema.Array(DatasetName),
  /** The nodes that read what it writes. */
  readers: Schema.Array(NodeKey),
  running: Schema.Option(RunningRun),
  runs: Schema.Array(RunView).check(Schema.isMaxLength(maxRecentRuns)),
  /** The params that affect it, its upstream's included, in name order. */
  params: listOf(Param),
});
export type NodeDetail = typeof NodeDetail.Type;

/** A run's log tail, at most 64 KiB. A cancelled run has none. */
export const RunLogView = Schema.Struct({ run: RunId, log: Schema.Option(RunLog) });
export type RunLogView = typeof RunLogView.Type;

/** The most rows a preview holds, as the worker writes it. */
export const previewRows = 200;

/** One cell of a preview. Longer text is cut to 1,000 characters. */
export const PreviewCell = Schema.Union([
  Schema.String.check(Schema.isMaxLength(1_000)),
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
]);

/** A dataset's first rows, with its schema. */
export const PreviewTable = Schema.Struct({
  columns: Schema.Array(
    Schema.Struct({ name: ColumnName, type: Schema.String.check(Schema.isMaxLength(64)) }),
  ).check(Schema.isMaxLength(1_000)),
  rows: Schema.Array(Schema.Array(PreviewCell)).check(Schema.isMaxLength(previewRows)),
});
export type PreviewTable = typeof PreviewTable.Type;

/** The current version of a dataset, its writer, and its preview. */
export const DatasetPreview = Schema.Struct({
  dataset: DatasetName,
  writer: NodeKey,
  version: DatasetWritten,
  table: PreviewTable,
});
export type DatasetPreview = typeof DatasetPreview.Type;

const ChartOutput = RunOutput.members[1];

/**
 * What the browser needs to draw a chart: its option and its data, each fetched from
 * `artifacts` by hash. The option never holds the data.
 */
export const ChartViewSchema = Schema.Struct({
  option: ChartOutput.fields.option,
  data: ChartPayloadStatus,
});
export type ChartViewSchema = typeof ChartViewSchema.Type;

/** A chart's view, or none while it has never succeeded. */
export const ChartResponse = Schema.Struct({ node: NodeKey, view: Schema.Option(ChartViewSchema) });
export type ChartResponse = typeof ChartResponse.Type;

/** The most an artifact this API serves may weigh: a chart's payloads, together. */
export const maxArtifactSize = 5_000_000;

/** A chart option, chart payload or preview, by its hash. */
export const ArtifactBytes = Schema.Uint8Array.check(
  Schema.makeFilter(
    (bytes) => bytes.byteLength <= maxArtifactSize || "an artifact served here is at most 5 MB",
  ),
);

/** One node in the graph. Edges go from the node writing a dataset to the nodes reading it. */
export const GraphNode = Schema.Struct({
  key: NodeKey,
  name: NodeName,
  kind: NodeKind,
  inputs: Schema.Array(DatasetName),
  writes: Schema.Array(DatasetName),
  freshness: Freshness,
});
export type GraphNode = typeof GraphNode.Type;

export const GraphView = Schema.Struct({ nodes: listOf(GraphNode) });
export type GraphView = typeof GraphView.Type;

/** One history entry, summarised. The whole event, with each diff, is fetched by `seq`. */
export const HistoryEntry = Schema.Struct({
  seq: EventSeq,
  at: Schema.DateTimeUtc,
  kind: Schema.Literals(["edit", "undo", "redo", "revert"]),
  /** Undo, redo and revert are always yours. */
  actor: Actor,
  /** The principal behind it: an agent edit's is whoever started its turn. */
  by: Principal,
  /** What an undo or redo reversed. */
  unit: Schema.Option(UndoUnit),
  /** Where a revert went back to. */
  to: Schema.Option(EventSeq),
  summary: listOf(ChangeSummary),
});
export type HistoryEntry = typeof HistoryEntry.Type;

/** What a new node or param was given. */
export const Created = Schema.Union([
  Schema.TaggedStruct("node", { key: NodeKey }),
  Schema.TaggedStruct("param", { key: ParamKey }),
]);
export type Created = typeof Created.Type;

/**
 * What an edit, undo, redo or revert did. An edit that changed nothing has no `seq`. Runs
 * the edit superseded and runs it started show in the summary, not here.
 */
export const EditResult = Schema.Struct({
  seq: Schema.Option(EventSeq),
  changes: listOf(ChangeSummary),
  created: Schema.Option(Created),
});
export type EditResult = typeof EditResult.Type;

export const ModeView = Schema.Struct({ mode: AgentMode });
export type ModeView = typeof ModeView.Type;

/** A run that was asked for and has started. Follow it in the node's view. */
export const RunAccepted = Schema.Struct({ run: RunId });
export type RunAccepted = typeof RunAccepted.Type;
