import { Array, Option, Order, Result, Schema } from "effect";
import { ByteCount, RunLimits } from "./limits.ts";
import { ContentHash, DatasetName, LibModulePath, ParamName } from "./names.ts";
import { ParamSettingValue } from "./params.ts";
import {
  ColumnName,
  type ChartData,
  type FinishedRun,
  type RunEnvironment,
  type RunReads,
} from "./runs.ts";

/** The workspace as a node's next run would see it. */
export interface WorkspaceNow {
  /** The hash of the node's current source. */
  readonly codeHash: ContentHash;
  readonly environment: RunEnvironment;
  /** The node's own limits, or the defaults. */
  readonly limits: RunLimits;
  /** The datasets the node declares now. */
  readonly inputs: ReadonlySet<DatasetName>;
  /** Every dataset, param and lib module in the workspace now. */
  readonly available: RunReads;
}

/** Something a node's latest settled run used that is different now. */
export const StaleReason = Schema.Union([
  Schema.TaggedStruct("code_changed", {}),
  Schema.TaggedStruct("environment_changed", {}),
  /** A dataset it read has a new version. Never given for a chart, whose data loads by reference. */
  Schema.TaggedStruct("dataset_changed", { dataset: DatasetName }),
  /** A dataset it read or showed was deleted, or the node no longer declares it. */
  Schema.TaggedStruct("dataset_missing", { dataset: DatasetName }),
  /** A param it read has another value, or was deleted. */
  Schema.TaggedStruct("param_changed", { param: ParamName }),
  Schema.TaggedStruct("lib_changed", { module: LibModulePath }),
  /** Its limits changed after its latest run was stopped by one. */
  Schema.TaggedStruct("limits_changed", {}),
]).annotate({ identifier: "StaleReason" });
export type StaleReason = typeof StaleReason.Type;

/**
 * Whether rerunning a node now would see anything its latest settled run did not. It says
 * nothing about whether that run succeeded: a failed node with nothing changed is fresh,
 * because a rerun would fail the same way.
 */
export const Freshness = Schema.Union([
  Schema.TaggedStruct("never_run", {}),
  Schema.TaggedStruct("fresh", {}),
  Schema.TaggedStruct("stale", { reasons: Schema.NonEmptyArray(StaleReason) }),
]).annotate({ identifier: "Freshness" });
export type Freshness = typeof Freshness.Type;

const sameValue = Schema.toEquivalence(ParamSettingValue);
const sameLimits = Schema.toEquivalence(RunLimits);

const byName = <K extends string, V>(entries: Iterable<readonly [K, V]>) =>
  Array.sort(
    [...entries],
    Order.mapInput(Order.String, ([name]: readonly [K, V]) => name),
  );

const sorted = <A extends string>(names: Iterable<A>) => Array.sort([...names], Order.String);

/**
 * What a finished run read, unless it was cancelled. A cancelled run never read to the end,
 * so it settles nothing.
 */
const settledReads = (run: FinishedRun): Option.Option<RunReads> =>
  run.outcome._tag === "cancelled" ? Option.none() : Option.some(run.outcome.reads);

/** The datasets a run depended on: those it read, and for a chart, those it showed. */
const datasetsUsed = (run: FinishedRun, reads: RunReads) =>
  sorted(
    new Set([
      ...reads.datasets.keys(),
      ...(run.outcome._tag === "succeeded" && run.outcome.output._tag === "chart"
        ? run.outcome.output.data.keys()
        : []),
    ]),
  );

const staleReasons = (run: FinishedRun, reads: RunReads, now: WorkspaceNow): StaleReason[] => [
  ...(run.code.hash === now.codeHash ? [] : [{ _tag: "code_changed" } as const]),
  ...(run.environment.lockfile === now.environment.lockfile &&
  run.environment.runtime === now.environment.runtime
    ? []
    : [{ _tag: "environment_changed" } as const]),
  ...datasetsUsed(run, reads).flatMap((dataset): StaleReason[] => {
    const current = now.inputs.has(dataset)
      ? Option.fromNullishOr(now.available.datasets.get(dataset))
      : Option.none();
    if (Option.isNone(current)) return [{ _tag: "dataset_missing", dataset }];
    const changed =
      run.kind !== "chart" &&
      Option.exists(
        Option.fromNullishOr(reads.datasets.get(dataset)),
        (hash) => hash !== current.value,
      );
    return changed ? [{ _tag: "dataset_changed", dataset }] : [];
  }),
  ...byName(reads.params).flatMap(([param, value]): StaleReason[] =>
    Option.exists(Option.fromNullishOr(now.available.params.get(param)), (current) =>
      sameValue(value, current),
    )
      ? []
      : [{ _tag: "param_changed", param }],
  ),
  ...byName(reads.lib).flatMap(([module, hash]): StaleReason[] =>
    now.available.lib.get(module) === hash ? [] : [{ _tag: "lib_changed", module }],
  ),
  ...(run.outcome._tag === "limit_exceeded" && !sameLimits(run.limits, now.limits)
    ? [{ _tag: "limits_changed" } as const]
    : []),
];

/**
 * A node's freshness, from its runs in the order they finished. It compares the latest run
 * that settled with the workspace now.
 */
export const freshness = (runs: ReadonlyArray<FinishedRun>, now: WorkspaceNow): Freshness =>
  Option.match(
    Array.findLast(runs, (run) => Option.map(settledReads(run), (reads) => ({ run, reads }))),
    {
      onNone: () => ({ _tag: "never_run" }),
      onSome: ({ run, reads }) => {
        const reasons = staleReasons(run, reads, now);
        return Array.isArrayNonEmpty(reasons) ? { _tag: "stale", reasons } : { _tag: "fresh" };
      },
    },
  );

/**
 * The latest successful run of a node that used exactly what the workspace holds now, so its
 * outputs can be recorded again instead of rerunning. This is what makes an undo instant. It
 * relies on scripts depending only on what they read.
 */
export const findReusableRun = (
  runs: ReadonlyArray<FinishedRun>,
  now: WorkspaceNow,
): Option.Option<FinishedRun> =>
  Array.findLast(
    runs,
    (run) =>
      run.outcome._tag === "succeeded" && staleReasons(run, run.outcome.reads, now).length === 0,
  );

/** The most a chart's payloads may weigh together. It protects the browser, so it is fixed. */
export const chartPayloadMaxSize = 5_000_000;

/**
 * Some columns of one version of a dataset, in name order. Charts showing the same columns of
 * the same version share one payload.
 */
export const PayloadKey = Schema.Struct({
  dataset: DatasetName,
  hash: ContentHash,
  columns: Schema.Array(ColumnName),
});
export type PayloadKey = typeof PayloadKey.Type;

/** What projecting one payload gave. */
export const Projection = Schema.Union([
  Schema.TaggedStruct("projected", { payload: ContentHash, size: ByteCount }),
  Schema.TaggedStruct("column_missing", { columns: Schema.NonEmptyArray(ColumnName) }),
]);
export type Projection = typeof Projection.Type;

/**
 * Whether a chart's data can reach the browser. It is separate from the chart's runs: a dataset
 * change can break it without the chart's code changing, and rerunning the chart cannot fix it.
 */
export const ChartPayloadStatus = Schema.Union([
  Schema.TaggedStruct("pending", {}),
  Schema.TaggedStruct("ready", {
    payloads: Schema.ReadonlyMap(
      DatasetName,
      Schema.Struct({ payload: ContentHash, size: ByteCount }),
    ),
  }),
  Schema.TaggedStruct("too_large", { size: Schema.Finite }),
  Schema.TaggedStruct("column_missing", {
    dataset: DatasetName,
    columns: Schema.NonEmptyArray(ColumnName),
  }),
  Schema.TaggedStruct("dataset_missing", { dataset: DatasetName }),
]).annotate({ identifier: "ChartPayloadStatus" });
export type ChartPayloadStatus = typeof ChartPayloadStatus.Type;

/** A chart shows a dataset that no longer exists, so it has no payload to project. */
export class ChartDatasetMissing extends Schema.TaggedError<ChartDatasetMissing>()(
  "ChartDatasetMissing",
  { dataset: DatasetName },
) {}

/** The payloads a chart needs, from the versions of its datasets now, in dataset name order. */
export const payloadKeys = (
  shows: ChartData,
  datasets: ReadonlyMap<DatasetName, ContentHash>,
): Result.Result<ReadonlyArray<PayloadKey>, ChartDatasetMissing> => {
  const keys: PayloadKey[] = [];
  for (const [dataset, columns] of byName(shows)) {
    const hash = Option.fromNullishOr(datasets.get(dataset));
    if (Option.isNone(hash)) return Result.fail(new ChartDatasetMissing({ dataset }));
    keys.push({ dataset, hash: hash.value, columns: sorted(columns) });
  }
  return Result.succeed(keys);
};

/** The total of some sizes. It can exceed what one stored object may weigh, so it is a plain number. */
const totalSize = (sizes: Iterable<{ readonly size: ByteCount }>) =>
  [...sizes].reduce((total, { size }) => total + size, 0);

/**
 * Where a chart's payloads stand, given the projections reported so far. A missing dataset or
 * column is reported before anything still pending, since waiting will not fix it.
 */
export const payloadStatus = (
  shows: ChartData,
  datasets: ReadonlyMap<DatasetName, ContentHash>,
  projected: (key: PayloadKey) => Option.Option<Projection>,
): ChartPayloadStatus =>
  Result.match(payloadKeys(shows, datasets), {
    onFailure: ({ dataset }) => ({ _tag: "dataset_missing", dataset }),
    onSuccess: (keys): ChartPayloadStatus => {
      const payloads = new Map<DatasetName, { payload: ContentHash; size: ByteCount }>();
      for (const key of keys) {
        const projection = projected(key);
        if (Option.isNone(projection)) continue;
        if (projection.value._tag === "column_missing")
          return {
            _tag: "column_missing",
            dataset: key.dataset,
            columns: projection.value.columns,
          };
        payloads.set(key.dataset, {
          payload: projection.value.payload,
          size: projection.value.size,
        });
      }
      if (payloads.size < keys.length) return { _tag: "pending" };
      const size = totalSize(payloads.values());
      return size > chartPayloadMaxSize ? { _tag: "too_large", size } : { _tag: "ready", payloads };
    },
  });
