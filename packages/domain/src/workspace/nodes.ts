import { Array, Match, Option, Order, Result, Schema } from "effect";
import { RunLimits } from "./limits.ts";
import { ContentHash, DatasetName, NodeKey, NodeName } from "./names.ts";
import { pythonVariable } from "./python.ts";

/**
 * What a node's script produces. A generator writes datasets from params alone. A transform
 * reads datasets and writes datasets. A chart reads datasets and outputs one ECharts option.
 * A node's kind is fixed when it is created.
 */
export const NodeKind = Schema.Literals(["generator", "transform", "chart"]);
export type NodeKind = typeof NodeKind.Type;

/** Counts the saves of one node's code, starting at 1. */
export const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("Revision"),
);
export type Revision = typeof Revision.Type;

/** Saved Python source, of a node or a lib module. Unsaved drafts stay in the browser. */
export const NodeCode = Schema.Struct({
  revision: Revision,
  source: Schema.String.check(Schema.isMaxLength(262_144)),
  /**
   * The SHA-256 of the source, computed by the application when it saves, since hashing is
   * asynchronous. Runs and freshness compare code by it, so code undone back to the same
   * text counts as unchanged even at a new revision.
   */
  hash: ContentHash,
}).annotate({ identifier: "NodeCode" });
export type NodeCode = typeof NodeCode.Type;

/** Whether a node reruns by itself when what it read changes, or only when asked. */
export const RebuildPolicy = Schema.Literals(["auto", "manual"]);
export type RebuildPolicy = typeof RebuildPolicy.Type;

/** One Python script in a workspace. */
export const Node = Schema.Struct({
  key: NodeKey,
  name: NodeName,
  kind: NodeKind,
  code: NodeCode,
  /** The datasets the script may read. Params are never declared: any node may read any. */
  inputs: Schema.ReadonlySet(DatasetName),
  rebuild: RebuildPolicy,
  /** Raised limits, or none for the workspace defaults. */
  limits: Schema.Option(RunLimits),
})
  .check(
    Schema.makeFilter(({ kind, inputs }) =>
      kind === "generator"
        ? inputs.size === 0 || "a generator reads params only, never datasets"
        : inputs.size > 0 || `a ${kind} must declare at least one dataset`,
    ),
  )
  .annotate({ identifier: "Node" });
export type Node = typeof Node.Type;

/** A proposed node or change breaks one of a node's rules. Nothing changed. */
export class NodeRejected extends Schema.TaggedError<NodeRejected>()("NodeRejected", {
  node: NodeName,
  reason: Schema.String,
}) {}

/** The code was edited from a revision that is no longer the latest. Nothing changed. */
export class CodeChangedSince extends Schema.TaggedError<CodeChangedSince>()("CodeChangedSince", {
  node: NodeName,
  baseRevision: Revision,
  currentRevision: Revision,
}) {}

const decodeNode = Schema.decodeUnknownResult(Node);

/** Checks a node assembled from changed parts, with the reason it is not allowed. */
const checkNode = (name: NodeName, candidate: typeof Node.Encoded) =>
  Result.mapError(
    decodeNode(candidate),
    (error) => new NodeRejected({ node: name, reason: error.message }),
  );

export interface NewNode {
  readonly key: NodeKey;
  readonly name: NodeName;
  readonly kind: NodeKind;
  readonly inputs: ReadonlySet<DatasetName>;
  readonly source: string;
  /** The SHA-256 of `source`. */
  readonly hash: ContentHash;
}

/** A new node at code revision 1, rebuilding automatically, with the default limits. */
export const createNode = (node: NewNode): Result.Result<Node, NodeRejected> =>
  checkNode(node.name, {
    key: node.key,
    name: node.name,
    kind: node.kind,
    inputs: node.inputs,
    code: { revision: 1, source: node.source, hash: node.hash },
    rebuild: "auto",
    limits: Option.none(),
  });

/** A new display name. The key stays, so the node's random data and history stay too. */
export const renameNode = (node: Node, name: NodeName): Node => ({ ...node, name });

export interface CodeEdit {
  /** The revision the edit started from. */
  readonly baseRevision: Revision;
  readonly source: string;
  /** The SHA-256 of `source`. */
  readonly hash: ContentHash;
}

/**
 * Saves code edited from the current revision as the next one. An edit started from an
 * older revision would silently discard the save in between, so it is refused. Source equal
 * to the saved source is nothing to save: the node comes back unchanged, at the same revision,
 * whatever revision the edit started from.
 */
export const saveCode = (
  node: Node,
  edit: CodeEdit,
): Result.Result<Node, NodeRejected | CodeChangedSince> => {
  if (edit.source === node.code.source) return Result.succeed(node);
  if (edit.baseRevision !== node.code.revision)
    return Result.fail(
      new CodeChangedSince({
        node: node.name,
        baseRevision: edit.baseRevision,
        currentRevision: node.code.revision,
      }),
    );
  return checkNode(node.name, {
    ...node,
    code: { revision: node.code.revision + 1, source: edit.source, hash: edit.hash },
  });
};

/** Earlier source as the next revision, or the current code when the source is the same. */
export const restoreCode = (current: NodeCode, earlier: NodeCode): NodeCode =>
  earlier.source === current.source
    ? current
    : { ...earlier, revision: Revision.make(current.revision + 1) };

/**
 * Puts a node back to an earlier value, for undo and revert. Restored code becomes the next
 * revision rather than its old one, so revisions only grow and a draft of the code being
 * replaced is refused when saved.
 */
export const restoreNode = (current: Node, earlier: Node): Node => ({
  ...earlier,
  code: restoreCode(current.code, earlier.code),
});

/** Replaces the datasets a node may read, within its kind's rule. */
export const declareInputs = (
  node: Node,
  inputs: ReadonlySet<DatasetName>,
): Result.Result<Node, NodeRejected> => checkNode(node.name, { ...node, inputs });

export const setRebuildPolicy = (node: Node, rebuild: RebuildPolicy): Node => ({
  ...node,
  rebuild,
});

/**
 * Raises or changes a node's limits, and switches it to manual rebuilds so a long run does
 * not start on every change. The node can be switched back to automatic afterwards.
 */
export const setLimits = (node: Node, limits: RunLimits): Result.Result<Node, NodeRejected> =>
  checkNode(node.name, { ...node, limits: Option.some(limits), rebuild: "manual" });

/** Returns a node to the default limits. Its rebuild policy stays as it is. */
export const resetLimits = (node: Node): Node => ({ ...node, limits: Option.none() });

/**
 * The script a new node starts with when no agent writes it: one `pk.read` per declared
 * dataset, in name order, and the output call its kind needs. A chart shows its first dataset
 * by reference: `pk.read` gives it columns, and its option names the dataset by id.
 */
export const starterSource = (
  kind: NodeKind,
  name: NodeName,
  inputs: ReadonlySet<DatasetName>,
): string => {
  const sorted = Array.sort([...inputs], Order.String);
  const reads = sorted.map((dataset) => `${pythonVariable(dataset)} = pk.read("${dataset}")`);
  const head = Array.head(sorted);
  const first = Option.getOrElse(Option.map(head, pythonVariable), () => "None");
  const named = Option.getOrElse(head, () => "");
  const lines = Match.value(kind).pipe(
    Match.when("generator", () => [
      "import polars as pl",
      "import pokus as pk",
      "",
      "rng = pk.rng()",
      "",
      "df = pl.DataFrame({})",
      `pk.write(df, "${name}")`,
    ]),
    Match.when("transform", () => [
      "import polars as pl",
      "import pokus as pk",
      "",
      ...reads,
      "",
      `df = ${first}`,
      `pk.write(df, "${name}")`,
    ]),
    Match.when("chart", () => [
      "import pokus as pk",
      "",
      ...reads,
      "",
      "option = {",
      `    "dataset": {"id": "${named}"},`,
      '    "xAxis": {"type": "category"},',
      '    "yAxis": {},',
      '    "series": [{"type": "bar"}],',
      "}",
      `pk.chart(option, data={"${named}": ${first}.columns})`,
    ]),
    Match.exhaustive,
  );
  return `${lines.join("\n")}\n`;
};
