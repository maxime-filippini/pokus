import { Array, DateTime, Match, Option, Order, Result, Schema } from "effect";
import { ByteCount, defaultRunLimits, RunLimits } from "./limits.ts";
import {
  ContentHash,
  DatasetName,
  LibModulePath,
  NodeKey,
  NodeName,
  ParamName,
  RunId,
  TurnId,
} from "./names.ts";
import { NodeKind, Revision, type Node } from "./nodes.ts";
import { ParamSettingValue } from "./params.ts";

/** The version of the Python runtime image, which is part of every node's cache key. */
export const RuntimeVersion = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
).pipe(Schema.brand("RuntimeVersion"));
export type RuntimeVersion = typeof RuntimeVersion.Type;

/** A dataset column, by its name in the Parquet schema, which allows any non-empty name. */
export const ColumnName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)).pipe(
  Schema.brand("ColumnName"),
);
export type ColumnName = typeof ColumnName.Type;

/** The number of rows in a dataset. */
export const RowCount = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
).pipe(Schema.brand("RowCount"));
export type RowCount = typeof RowCount.Type;

/**
 * The code a run executed. Freshness compares the hash, not the revision, so restoring code
 * that ran before finds its earlier results.
 */
export const RunCode = Schema.Struct({ revision: Revision, hash: ContentHash });
export type RunCode = typeof RunCode.Type;

/** What the code ran in. A change to either makes every node stale. */
export const RunEnvironment = Schema.Struct({ lockfile: ContentHash, runtime: RuntimeVersion });
export type RunEnvironment = typeof RunEnvironment.Type;

/** Datasets, params and lib modules, with the hash or value each had. */
const readables = {
  datasets: Schema.ReadonlyMap(DatasetName, ContentHash),
  params: Schema.ReadonlyMap(ParamName, ParamSettingValue),
  lib: Schema.ReadonlyMap(LibModulePath, ContentHash),
};

/** What a run read, as its manifest had it. Freshness compares it with the workspace now. */
export const RunReads = Schema.Struct(readables).annotate({ identifier: "RunReads" });
export type RunReads = typeof RunReads.Type;

/**
 * Everything a run is given when it starts: its code, environment and limits, the node's
 * declared datasets at their current hashes, and every param's value and lib module's hash.
 * It never changes while the run is in flight, and what a run read is always looked up in
 * it, never in the workspace, which may have moved on by the time the run finishes.
 */
export const RunManifest = Schema.Struct({
  code: RunCode,
  environment: RunEnvironment,
  limits: RunLimits,
  ...readables,
}).annotate({ identifier: "RunManifest" });
export type RunManifest = typeof RunManifest.Type;

/** What started a run: a change that made the node stale, a person, or an agent turn. */
export const RunTrigger = Schema.Union([
  Schema.TaggedStruct("auto", {}),
  Schema.TaggedStruct("requested", {}),
  Schema.TaggedStruct("agent", { turn: TurnId }),
]).annotate({ identifier: "RunTrigger" });
export type RunTrigger = typeof RunTrigger.Type;

/** The names a run reports reading. Their hashes and values come from its manifest. */
export const ReportedReads = Schema.Struct({
  datasets: Schema.ReadonlySet(DatasetName),
  params: Schema.ReadonlySet(ParamName),
  lib: Schema.ReadonlySet(LibModulePath),
});
export type ReportedReads = typeof ReportedReads.Type;

/** One dataset a run wrote, with the 200-row preview and schema written alongside it. */
export const DatasetWritten = Schema.Struct({
  hash: ContentHash,
  size: ByteCount,
  rows: RowCount,
  preview: ContentHash,
}).annotate({ identifier: "DatasetWritten" });
export type DatasetWritten = typeof DatasetWritten.Type;

/** The columns of each dataset a chart shows. They reach the browser by reference. */
export const ChartData = Schema.ReadonlyMap(
  DatasetName,
  Schema.ReadonlySet(ColumnName).check(Schema.isMinSize(1)),
).check(Schema.isMinSize(1));
export type ChartData = typeof ChartData.Type;

/** The largest chart option allowed. An option with no data in it is a few KB. */
export const chartOptionMaxSize = 256 * 1024;

/**
 * What a run produced. Generators and transforms write datasets. A chart returns an ECharts
 * option, kept in storage by its hash, and the columns of each dataset it shows, which reach
 * the browser by reference and never inside the option.
 */
export const RunOutput = Schema.Union([
  Schema.TaggedStruct("datasets", {
    written: Schema.ReadonlyMap(DatasetName, DatasetWritten).check(Schema.isMinSize(1)),
  }),
  Schema.TaggedStruct("chart", {
    option: Schema.Struct({ hash: ContentHash, size: ByteCount }),
    data: ChartData,
  }),
]).annotate({ identifier: "RunOutput" });
export type RunOutput = typeof RunOutput.Type;

/**
 * The end of a run's output, at most 64 KiB, shown in the node's panel. `truncated` says
 * whether more came before it; the full log is kept in storage under the run's id.
 */
export const RunLog = Schema.Struct({
  tail: Schema.String.check(Schema.isMaxLength(65_536)),
  truncated: Schema.Boolean,
}).annotate({ identifier: "RunLog" });
export type RunLog = typeof RunLog.Type;

/** Why a run failed, in a sentence. The traceback is in the log. */
export const ErrorMessage = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000));

/** The limit that stopped a run. */
export const RunLimit = Schema.Literals(["timeout", "memory", "dataset_size"]);
export type RunLimit = typeof RunLimit.Type;

/**
 * How a run ended, as its worker reports it. Not yet checked against its manifest. The script
 * announces each read as it happens, outside its own process, so a run stopped by a limit still
 * reports everything it read before it was stopped.
 */
export const RunReport = Schema.Union([
  Schema.TaggedStruct("succeeded", { reads: ReportedReads, output: RunOutput, log: RunLog }),
  Schema.TaggedStruct("failed", { reads: ReportedReads, message: ErrorMessage, log: RunLog }),
  Schema.TaggedStruct("limit_exceeded", { reads: ReportedReads, limit: RunLimit, log: RunLog }),
]);
export type RunReport = typeof RunReport.Type;

/**
 * How a run ended, as recorded. A run fails with cause `script` when its own code raised,
 * and with cause `contract` when what it reported breaks a rule its script cannot have kept,
 * such as reading a dataset it does not declare. Every outcome but a cancellation keeps the
 * reads, so a fix upstream can make even a failed node stale and rerun it.
 */
export const RunOutcome = Schema.Union([
  Schema.TaggedStruct("succeeded", { reads: RunReads, output: RunOutput, log: RunLog }),
  Schema.TaggedStruct("failed", {
    reads: RunReads,
    cause: Schema.Literals(["script", "contract"]),
    message: ErrorMessage,
    log: RunLog,
  }),
  Schema.TaggedStruct("limit_exceeded", { reads: RunReads, limit: RunLimit, log: RunLog }),
  /**
   * Superseded by a newer change, stopped by you, or lost: its Sprite went away and it never
   * reported, so the workspace ended it after its timeout.
   */
  Schema.TaggedStruct("cancelled", {
    reason: Schema.Literals(["superseded", "stopped", "lost"]),
  }),
]).annotate({ identifier: "RunOutcome" });
export type RunOutcome = typeof RunOutcome.Type;

const runFields = {
  id: RunId,
  node: NodeKey,
  kind: NodeKind,
  trigger: RunTrigger,
  startedAt: Schema.DateTimeUtc,
};

/** A run in flight, with the manifest it was given. */
export const RunningRun = Schema.TaggedStruct("running", {
  ...runFields,
  manifest: RunManifest,
}).annotate({ identifier: "RunningRun" });
export type RunningRun = typeof RunningRun.Type;

/**
 * A run that ended. It keeps the code, environment and limits it ran with, and only what it
 * read of the rest of its manifest.
 */
export const FinishedRun = Schema.TaggedStruct("finished", {
  ...runFields,
  code: RunCode,
  environment: RunEnvironment,
  limits: RunLimits,
  outcome: RunOutcome,
  finishedAt: Schema.DateTimeUtc,
}).annotate({ identifier: "FinishedRun" });
export type FinishedRun = typeof FinishedRun.Type;

export const Run = Schema.Union([RunningRun, FinishedRun]);
export type Run = typeof Run.Type;

/** A node cannot run while a dataset it declares has never been written. Nothing changed. */
export class InputsMissing extends Schema.TaggedError<InputsMissing>()("InputsMissing", {
  node: NodeName,
  datasets: Schema.NonEmptyArray(DatasetName),
}) {}

/** The run already ended, so a late report or cancellation has nothing to change. */
export class RunAlreadyFinished extends Schema.TaggedError<RunAlreadyFinished>()(
  "RunAlreadyFinished",
  { run: RunId },
) {}

export interface RunStart {
  readonly id: RunId;
  readonly node: Node;
  readonly trigger: RunTrigger;
  readonly startedAt: DateTime.Utc;
  readonly environment: RunEnvironment;
  /** Every dataset, param and lib module in the workspace now. */
  readonly available: RunReads;
}

const sorted = <A extends string>(names: Iterable<A>) => Array.sort([...names], Order.String);

/** Starts a run of a node, with a manifest taken from what the workspace holds now. */
export const startRun = (start: RunStart): Result.Result<RunningRun, InputsMissing> => {
  const { node, available } = start;
  const missing = sorted([...node.inputs].filter((name) => !available.datasets.has(name)));
  if (Array.isReadonlyArrayNonEmpty(missing))
    return Result.fail(new InputsMissing({ node: node.name, datasets: missing }));
  return Result.succeed({
    _tag: "running",
    id: start.id,
    node: node.key,
    kind: node.kind,
    trigger: start.trigger,
    startedAt: start.startedAt,
    manifest: {
      code: { revision: node.code.revision, hash: node.code.hash },
      environment: start.environment,
      limits: Option.getOrElse(node.limits, () => defaultRunLimits),
      datasets: new Map([...available.datasets].filter(([name]) => node.inputs.has(name))),
      params: new Map(available.params),
      lib: new Map(available.lib),
    },
  });
};

/** The entries of `given` that were reported, and a problem for each name it lacks. */
const resolve = <K extends string, V>(
  given: ReadonlyMap<K, V>,
  reported: ReadonlySet<K>,
  problem: (name: K) => string,
) => ({
  read: new Map([...given].filter(([name]) => reported.has(name))),
  problems: sorted(reported)
    .filter((name) => !given.has(name))
    .map(problem),
});

const resolveReads = (manifest: RunManifest, reported: ReportedReads) => {
  const datasets = resolve(
    manifest.datasets,
    reported.datasets,
    (name) => `read dataset \`${name}\`, which is not a declared input`,
  );
  const params = resolve(
    manifest.params,
    reported.params,
    (name) => `read param \`${name}\`, which does not exist`,
  );
  const lib = resolve(
    manifest.lib,
    reported.lib,
    (name) => `imported lib module \`${name}\`, which does not exist`,
  );
  return {
    reads: { datasets: datasets.read, params: params.read, lib: lib.read },
    problems: [...datasets.problems, ...params.problems, ...lib.problems],
  };
};

/** The rules an output breaks for this kind of node, given what the run was declared to read. */
const outputProblems = (kind: NodeKind, manifest: RunManifest, output: RunOutput) =>
  Match.valueTags(output, {
    datasets: () =>
      kind === "chart" ? ["a chart returns a chart, but this run wrote datasets"] : [],
    chart: ({ option, data }) =>
      kind === "chart"
        ? [
            ...sorted(data.keys())
              .filter((name) => !manifest.datasets.has(name))
              .map((name) => `the chart shows dataset \`${name}\`, which is not a declared input`),
            ...(option.size > chartOptionMaxSize
              ? [
                  "the option is over 256 KiB, so it carries data: put the data in a dataset and show it by reference",
                ]
              : []),
          ]
        : [`a ${kind} writes datasets, but this run returned a chart`],
  });

/** Whether a dataset the run wrote is larger than its limits allow. */
const writesOverLimit = (output: RunOutput, limits: RunLimits) =>
  output._tag === "datasets" &&
  [...output.written.values()].some(({ size }) => size > limits.datasetSize);

const contractBroken = (reads: RunReads, problems: ReadonlyArray<string>, log: RunLog) =>
  Option.map(Array.head(problems), (first): RunOutcome => ({
    _tag: "failed",
    reads,
    cause: "contract",
    message: problems.length > 1 ? `${first} (and ${problems.length - 1} more)` : first,
    log,
  }));

const ended = (run: RunningRun, outcome: RunOutcome, finishedAt: DateTime.Utc): FinishedRun => ({
  _tag: "finished",
  id: run.id,
  node: run.node,
  kind: run.kind,
  trigger: run.trigger,
  startedAt: run.startedAt,
  code: run.manifest.code,
  environment: run.manifest.environment,
  limits: run.manifest.limits,
  outcome,
  finishedAt,
});

/**
 * Ends a run with what it reported. What it read is looked up in its manifest. A report that
 * breaks the contract — a read the manifest lacks, the wrong output for the node's kind, a
 * chart showing an undeclared dataset or carrying data in its option — ends the run as failed
 * with cause `contract`. A dataset over the size limit ends it as `limit_exceeded`, whatever
 * the report claimed.
 */
export const finishRun = (
  run: Run,
  report: RunReport,
  finishedAt: DateTime.Utc,
): Result.Result<FinishedRun, RunAlreadyFinished> => {
  if (run._tag === "finished") return Result.fail(new RunAlreadyFinished({ run: run.id }));
  const { manifest } = run;
  const { reads, problems } = resolveReads(manifest, report.reads);
  const outcome = Match.valueTags(report, {
    succeeded: ({ output, log }): RunOutcome =>
      Option.getOrElse(
        contractBroken(reads, [...problems, ...outputProblems(run.kind, manifest, output)], log),
        (): RunOutcome =>
          writesOverLimit(output, manifest.limits)
            ? { _tag: "limit_exceeded", reads, limit: "dataset_size", log }
            : { _tag: "succeeded", reads, output, log },
      ),
    failed: ({ message, log }): RunOutcome =>
      Option.getOrElse(contractBroken(reads, problems, log), (): RunOutcome => ({
        _tag: "failed",
        reads,
        cause: "script",
        message,
        log,
      })),
    limit_exceeded: ({ limit, log }): RunOutcome =>
      Option.getOrElse(contractBroken(reads, problems, log), (): RunOutcome => ({
        _tag: "limit_exceeded",
        reads,
        limit,
        log,
      })),
  });
  return Result.succeed(ended(run, outcome, finishedAt));
};

/** Ends a run in flight because a newer change superseded it, you stopped it, or it was lost. */
export const cancelRun = (
  run: Run,
  reason: "superseded" | "stopped" | "lost",
  at: DateTime.Utc,
): Result.Result<FinishedRun, RunAlreadyFinished> =>
  run._tag === "finished"
    ? Result.fail(new RunAlreadyFinished({ run: run.id }))
    : Result.succeed(ended(run, { _tag: "cancelled", reason }, at));
