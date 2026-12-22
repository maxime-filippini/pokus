import { Array, Option, Order, Result } from "effect";
import {
  payloadKeys,
  payloadStatus,
  type ChartPayloadStatus,
  type PayloadKey,
  type Projection,
} from "./freshness.ts";
import type { ContentHash, NodeKey } from "./names.ts";
import type { RunOutput } from "./runs.ts";
import { availableNow, datasetsNow } from "./workspace-runs.ts";
import {
  applied,
  latestSucceeded,
  NotFound,
  payloadId,
  runsOf,
  type Applied,
  type Workspace,
} from "./workspace.ts";

type ChartOutput = Extract<RunOutput, { readonly _tag: "chart" }>;

/** What the browser needs to draw a chart: its option, by hash, and where its data stands. */
export interface ChartView {
  readonly option: ChartOutput["option"];
  readonly data: ChartPayloadStatus;
}

/** The output of a chart's latest successful run. */
const latestChart = (workspace: Workspace, key: NodeKey): Option.Option<ChartOutput> =>
  Option.flatMap(latestSucceeded(runsOf(workspace, key)), (run) =>
    run.outcome._tag === "succeeded" && run.outcome.output._tag === "chart"
      ? Option.some(run.outcome.output)
      : Option.none(),
  );

const projectionOf =
  (workspace: Workspace) =>
  (key: PayloadKey): Option.Option<Projection> =>
    Option.fromNullishOr(workspace.projections.get(payloadId(key)));

/**
 * A chart's view, or none while it has never succeeded. Its data follows the datasets now,
 * not those of its run, so a chart shows new data without rerunning.
 */
export const chartView = (
  workspace: Workspace,
  key: NodeKey,
): Result.Result<Option.Option<ChartView>, NotFound> => {
  const node = Option.fromNullishOr(workspace.history.contents.nodes.get(key));
  if (Option.isNone(node) || node.value.kind !== "chart")
    return Result.fail(new NotFound({ what: "node", id: key }));
  const datasets = availableNow(workspace).datasets;
  return Result.succeed(
    Option.map(latestChart(workspace, key), (output) => ({
      option: output.option,
      data: payloadStatus(output.data, datasets, projectionOf(workspace)),
    })),
  );
};

const byPayload = Order.mapInput(Order.String, payloadId);

/**
 * The payloads some chart needs that have not been projected yet, once each, for the worker
 * service's projection jobs.
 */
export const payloadsToProject = (workspace: Workspace): ReadonlyArray<PayloadKey> => {
  const datasets = availableNow(workspace).datasets;
  const needed = new Map<string, PayloadKey>();
  for (const node of workspace.history.contents.nodes.values()) {
    if (node.kind !== "chart") continue;
    for (const output of Option.toArray(latestChart(workspace, node.key)))
      for (const key of Result.getOrElse(payloadKeys(output.data, datasets), () => []))
        if (!workspace.projections.has(payloadId(key))) needed.set(payloadId(key), key);
  }
  return Array.sort([...needed.values()], byPayload);
};

/** Records a projection. A payload already projected stays as it was. */
export const recordProjection = (
  workspace: Workspace,
  key: PayloadKey,
  projection: Projection,
): Applied =>
  workspace.projections.has(payloadId(key))
    ? { workspace, events: [] }
    : applied(workspace, [{ _tag: "payload_projected", key, projection }]);

/**
 * Whether the workspace serves the artifact with this hash to a client: a chart option of a
 * chart's latest successful run, a chart payload it projected, or the preview of a dataset it
 * holds now. Whole datasets are never served this way, and neither is another workspace's
 * artifact, even one with the same content.
 */
export const servesArtifact = (workspace: Workspace, hash: ContentHash): boolean =>
  [...datasetsNow(workspace).values()].some((written) => written.preview === hash) ||
  [...workspace.projections.values()].some(
    (projection) => projection._tag === "projected" && projection.payload === hash,
  ) ||
  [...workspace.history.contents.nodes.values()].some(
    (node) =>
      node.kind === "chart" &&
      Option.exists(latestChart(workspace, node.key), (output) => output.option.hash === hash),
  );
