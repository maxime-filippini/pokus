import { createHash } from "node:crypto";
import {
  ByteCount,
  ColumnName,
  ContentHash,
  createWorkspace,
  DatasetName,
  editWorkspace,
  EventSeq,
  finishNodeRun,
  latestTurn,
  NodeKey,
  NodeName,
  nodeFreshness,
  Param,
  ParamKey,
  ParamName,
  RowCount,
  RunId,
  RuntimeVersion,
  startNodeRun,
  startWorkspaceTurn,
  changeTurn,
  summarize,
  TurnId,
  WorkspaceId,
  WorkspaceTitle,
  type Applied,
  type FinishedRun,
  type RunReport,
  type RunningRun,
  type Workspace,
  type WorkspaceCommand,
  type WorkspaceEntry,
  type WorkspaceGenesis,
} from "@pokus/domain";
import { DateTime, Option, Result, Schema } from "effect";
import { IdempotencyKey } from "../src/index.ts";

/** Synthetic values only, built by the domain's own transitions. */

const ulid = (text: string) => Buffer.from(text).toString("hex").padEnd(26, "0").slice(0, 26);
export const workspaceId = Schema.decodeUnknownSync(WorkspaceId)(`w_${ulid("demo")}`);
export const otherWorkspaceId = Schema.decodeUnknownSync(WorkspaceId)(`w_${ulid("old")}`);
export const nodeKey = (name: string) => Schema.decodeUnknownSync(NodeKey)(`n_${ulid(name)}`);
export const paramKey = (name: string) => Schema.decodeUnknownSync(ParamKey)(`p_${ulid(name)}`);
export const runId = (name: string) => Schema.decodeUnknownSync(RunId)(`r_${ulid(name)}`);
export const turnId = (name: string) => Schema.decodeUnknownSync(TurnId)(`t_${ulid(name)}`);
export const dataset = Schema.decodeUnknownSync(DatasetName);
export const column = Schema.decodeUnknownSync(ColumnName);
export const hashOf = (text: string) =>
  Schema.decodeUnknownSync(ContentHash)(createHash("sha256").update(text).digest("hex"));
export const key = Schema.decodeUnknownSync(IdempotencyKey)("key-0123456789abcdef");
export const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-20T10:${String(minute).padStart(2, "0")}:00Z`);
const bytes = Schema.decodeUnknownSync(ByteCount);
const rows = Schema.decodeUnknownSync(RowCount);
const runtime = Schema.decodeUnknownSync(RuntimeVersion)("2026.12.1");

const genesis: WorkspaceGenesis = {
  seed: Schema.decodeUnknownSync(Param)({
    key: paramKey("seed"),
    name: "seed",
    setting: { _tag: "seed", value: 42 },
  }),
  dependencies: { packages: new Map(), pyproject: hashOf("pyproject"), lockfile: hashOf("lock") },
  mode: "manual",
};

const source = (name: string) => `import pokus as pk\n# ${name}\n`;

const create = (
  name: string,
  kind: "generator" | "transform" | "chart",
  ...inputs: string[]
): WorkspaceCommand => ({
  _tag: "create_node",
  key: nodeKey(name),
  name: Schema.decodeUnknownSync(NodeName)(name),
  kind,
  inputs: new Set(inputs.map((each) => dataset(each))),
  source: source(name),
  hash: hashOf(source(name)),
});

const log = { tail: "rows: 1000\n", truncated: false };

const wrote = (name: string, ...read: string[]): RunReport => ({
  _tag: "succeeded",
  reads: {
    datasets: new Set(read.map((each) => dataset(each))),
    params: new Set([Schema.decodeUnknownSync(ParamName)("n_rows")]),
    lib: new Set(),
  },
  output: {
    _tag: "datasets",
    written: new Map([
      [
        dataset(name),
        {
          hash: hashOf(name),
          size: bytes(4_096),
          rows: rows(1_000),
          preview: hashOf(`${name}.preview`),
        },
      ],
    ]),
  },
  log,
});

const charted: RunReport = {
  _tag: "succeeded",
  reads: {
    datasets: new Set([dataset("by_region")]),
    params: new Set(),
    lib: new Set(),
  },
  output: {
    _tag: "chart",
    option: { hash: hashOf("option"), size: bytes(812) },
    data: new Map([[dataset("by_region"), new Set([column("region"), column("revenue")])]]),
  },
  log,
};

const step = <E>(_before: Workspace, applied: Result.Result<Applied, E>): Workspace =>
  Result.getOrThrow(applied).workspace;

const edit = (workspace: Workspace, minute: number, command: WorkspaceCommand) =>
  step(
    workspace,
    editWorkspace(workspace, { actor: { _tag: "user", by: "owner" }, at: at(minute), command }),
  );

const run = (workspace: Workspace, minute: number, node: string, report: RunReport) => {
  const started = step(
    workspace,
    startNodeRun(workspace, {
      id: runId(node),
      node: nodeKey(node),
      trigger: { _tag: "auto" },
      at: at(minute),
      runtime,
    }),
  );
  return step(started, finishNodeRun(started, runId(node), report, at(minute + 1)));
};

const built = (() => {
  let workspace = createWorkspace(genesis);
  workspace = edit(workspace, 1, {
    _tag: "create_param",
    key: paramKey("n_rows"),
    name: Schema.decodeUnknownSync(ParamName)("n_rows"),
    setting: { _tag: "int", min: 10, max: 100_000, step: 10, value: 1_000 },
  });
  workspace = edit(workspace, 2, create("sales", "generator"));
  workspace = run(workspace, 3, "sales", wrote("sales"));
  workspace = edit(workspace, 5, create("by_region", "transform", "sales"));
  workspace = run(workspace, 6, "by_region", wrote("by_region", "sales"));
  workspace = edit(workspace, 8, create("revenue_chart", "chart", "by_region"));
  workspace = run(workspace, 9, "revenue_chart", charted);
  workspace = edit(workspace, 11, {
    _tag: "set_param",
    param: paramKey("n_rows"),
    value: 2_000,
  });
  workspace = step(
    workspace,
    startNodeRun(workspace, {
      id: runId("sales2"),
      node: nodeKey("sales"),
      trigger: { _tag: "auto" },
      at: at(12),
      runtime,
    }),
  );
  workspace = step(
    workspace,
    startWorkspaceTurn(workspace, {
      by: "owner",
      id: turnId("ask"),
      origin: { _tag: "chat" },
      at: at(13),
    }),
  );
  workspace = step(
    workspace,
    changeTurn(
      workspace,
      turnId("ask"),
      {
        _tag: "tool_call",
        call: { tool: "set_param", at: at(14), refused: Option.none() },
      },
      at(14),
    ),
  );
  return workspace;
})();

export const workspace = built;
export const nodes = [...built.history.contents.nodes.values()];
export const params = [...built.history.contents.params.values()];
export const history = built.history.events;
export const sales = Option.getOrThrow(
  Option.fromNullishOr(nodes.find((each) => each.name === "sales")),
);
export const finishedRuns: ReadonlyArray<FinishedRun> = [...built.runs.values()].flat();
export const runningRun: RunningRun = Option.getOrThrow(
  Option.fromNullishOr(built.inFlight.get(nodeKey("sales"))),
);
export const runningTurn = Option.getOrThrow(
  Option.filter(latestTurn(built), (turn) => turn._tag === "running"),
);
export const salesWritten = Option.getOrThrow(
  Option.flatMap(
    Option.fromNullishOr(finishedRuns.find((run) => run.node === nodeKey("sales"))),
    (run) =>
      run.outcome._tag === "succeeded" && run.outcome.output._tag === "datasets"
        ? Option.fromNullishOr(run.outcome.output.written.get(dataset("sales")))
        : Option.none(),
  ),
);
export const freshnessOf = (node: string) =>
  Result.getOrThrow(nodeFreshness(built, nodeKey(node), runtime));
export const summaries = history.flatMap((event) => event.changes.flatMap(summarize));
export const lastSeq = Schema.decodeUnknownSync(EventSeq)(history.length);

export const liveEntry: WorkspaceEntry = {
  _tag: "live",
  id: workspaceId,
  title: Schema.decodeUnknownSync(WorkspaceTitle)("Retail demo"),
  createdAt: at(0),
  createdBy: "owner",
};

export const deletedEntry: WorkspaceEntry = {
  _tag: "deleted",
  id: otherWorkspaceId,
  title: Schema.decodeUnknownSync(WorkspaceTitle)("Old experiment"),
  createdAt: at(0),
  createdBy: "owner",
  deletedAt: at(30),
  purgeAt: DateTime.add(at(30), { days: 7 }),
};
