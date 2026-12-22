import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option, Result, Schema } from "effect";
import {
  ByteCount,
  changeTurn,
  ContentHash,
  createWorkspace,
  DatasetName,
  editWorkspace,
  filterHistory,
  finishNodeRun,
  lostRuns,
  NodeKey,
  NodeName,
  nextRunDeadline,
  Param,
  ParamKey,
  paramsAffecting,
  ParamName,
  principalOf,
  PackageName,
  PackageVersion,
  RowCount,
  RunId,
  RuntimeVersion,
  startNodeRun,
  startWorkspaceTurn,
  summarize,
  TurnId,
  undoWorkspace,
  type Actor,
  type RunReport,
  type Workspace,
  type WorkspaceCommand,
  type WorkspaceGenesis,
} from "../../src/index.ts";
import { hashOf } from "../support.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-12-20T${time}Z`);
const hex = (text: string) => Buffer.from(text).toString("hex").padEnd(26, "0").slice(0, 26);
const nodeKey = (name: string) => Schema.decodeUnknownSync(NodeKey)(`n_${hex(name)}`);
const paramKey = (name: string) => Schema.decodeUnknownSync(ParamKey)(`p_${hex(name)}`);
const runId = (name: string) => Schema.decodeUnknownSync(RunId)(`r_${hex(name)}`);
const turnId = (name: string) => Schema.decodeUnknownSync(TurnId)(`t_${hex(name)}`);
const dataset = Schema.decodeUnknownSync(DatasetName);
const paramName = Schema.decodeUnknownSync(ParamName);
const hash = (digit: string) => Schema.decodeUnknownSync(ContentHash)(digit.repeat(64));
const runtime = Schema.decodeUnknownSync(RuntimeVersion)("2026.12.1");
const you: Actor = { _tag: "user", by: "owner" };

const genesis: WorkspaceGenesis = {
  seed: Schema.decodeUnknownSync(Param)({
    key: paramKey("seed"),
    name: "seed",
    setting: { _tag: "seed", value: 42 },
  }),
  dependencies: { packages: new Map(), pyproject: hash("a"), lockfile: hash("a") },
  mode: "manual",
};

const apply = (
  workspace: Workspace,
  run: (workspace: Workspace) => Result.Result<{ readonly workspace: Workspace }, unknown>,
) => Result.getOrThrow(run(workspace)).workspace;

const edit = (workspace: Workspace, command: WorkspaceCommand, actor: Actor = you) =>
  apply(workspace, (current) => editWorkspace(current, { actor, at: at("10:00:00"), command }));

const createNode = (name: string, kind: "generator" | "transform", ...inputs: string[]) =>
  ({
    _tag: "create_node",
    key: nodeKey(name),
    name: Schema.decodeUnknownSync(NodeName)(name),
    kind,
    inputs: new Set(inputs.map((each) => dataset(each))),
    source: name,
    hash: hashOf(name),
  }) satisfies WorkspaceCommand;

const createParam = (name: string, value: number) =>
  ({
    _tag: "create_param",
    key: paramKey(name),
    name: paramName(name),
    setting: { _tag: "int", min: 0, max: 1000, step: 1, value },
  }) satisfies WorkspaceCommand;

const wrote = (name: string, params: string[], ...read: string[]): RunReport => ({
  _tag: "succeeded",
  reads: {
    datasets: new Set(read.map((each) => dataset(each))),
    params: new Set(params.map((each) => paramName(each))),
    lib: new Set(),
  },
  output: {
    _tag: "datasets",
    written: new Map([
      [
        dataset(name),
        {
          hash: hash("1"),
          size: Schema.decodeUnknownSync(ByteCount)(10),
          rows: Schema.decodeUnknownSync(RowCount)(1),
          preview: hash("1"),
        },
      ],
    ]),
  },
  log: { tail: "", truncated: false },
});

const start = (workspace: Workspace, node: string, id: string, time = "10:00:00") =>
  apply(workspace, (current) =>
    startNodeRun(current, {
      id: runId(id),
      node: nodeKey(node),
      trigger: { _tag: "auto" },
      at: at(time),
      runtime,
    }),
  );

const ran = (workspace: Workspace, node: string, report: RunReport) =>
  apply(start(workspace, node, node), (current) =>
    finishNodeRun(current, runId(node), report, at("10:00:00")),
  );

const setup: ReadonlyArray<WorkspaceCommand> = [
  createParam("n_rows", 100),
  createParam("noise", 1),
  createParam("unused", 0),
  createNode("gen", "generator"),
  createNode("clean", "transform", "orders"),
];

/** gen (reads n_rows) ─▶ orders ─▶ clean (reads noise) */
const built = setup.reduce(
  (workspace, command) => edit(workspace, command),
  createWorkspace(genesis),
);
const both = ran(
  ran(built, "gen", wrote("orders", ["n_rows"])),
  "clean",
  wrote("clean_orders", ["noise"], "orders"),
);

describe("params affecting a node", () => {
  it("lists what the node and everything upstream of it read, in name order", () => {
    expect(paramsAffecting(both, nodeKey("clean")).map(({ name }) => name)).toEqual([
      "n_rows",
      "noise",
    ]);
    expect(paramsAffecting(both, nodeKey("gen")).map(({ name }) => name)).toEqual(["n_rows"]);
  });
});

describe("lost runs", () => {
  it("counts a run as lost once its timeout and a minute's grace have passed", () => {
    const running = start(built, "gen", "gen", "10:00:00");
    expect(nextRunDeadline(running)).toEqual(Option.some(at("10:06:00")));
    expect(lostRuns(running, at("10:05:59"))).toEqual([]);
    expect(lostRuns(running, at("10:06:00"))).toEqual([runId("gen")]);
    expect(nextRunDeadline(built)).toEqual(Option.none());
  });
});

describe("the History view", () => {
  const turn = apply(built, (current) =>
    startWorkspaceTurn(current, {
      by: "owner",
      id: turnId("a"),
      origin: { _tag: "chat" },
      at: at("10:00:00"),
    }),
  );
  const agentEdited = edit(
    turn,
    { _tag: "set_param", param: paramKey("noise"), value: 5 },
    { _tag: "agent", turn: turnId("a") },
  );
  const none = { node: Option.none(), actor: Option.none(), turn: Option.none() };

  it("filters by node, actor and turn", () => {
    const { history } = agentEdited;
    expect(filterHistory(history, { ...none, node: Option.some(nodeKey("gen")) })).toHaveLength(1);
    expect(filterHistory(history, { ...none, actor: Option.some("agent") })).toHaveLength(1);
    expect(filterHistory(history, { ...none, turn: Option.some(turnId("a")) })).toHaveLength(1);
    expect(filterHistory(history, { ...none, actor: Option.some("user") })).toHaveLength(5);
  });

  it("tells which principal is behind each event, the agent's edits taking their turn's", () => {
    const byAutomation = apply(built, (current) =>
      startWorkspaceTurn(current, {
        by: "automation",
        id: turnId("b"),
        origin: { _tag: "chat" },
        at: at("10:00:00"),
      }),
    );
    const agentEdit = edit(
      byAutomation,
      { _tag: "set_param", param: paramKey("noise"), value: 6 },
      { _tag: "agent", turn: turnId("b") },
    );
    const ended = apply(agentEdit, (current) =>
      changeTurn(current, turnId("b"), { _tag: "complete" }, at("10:01:00")),
    );
    const undone = apply(ended, (current) =>
      undoWorkspace(current, { _tag: "turn", turn: turnId("b") }, at("10:02:00"), "owner"),
    );
    const principals = undone.history.events.map((event) => principalOf(undone, event));
    expect(principals.slice(-2)).toEqual(["automation", "owner"]);
    const ownTurn = agentEdited.history.events.map((event) => principalOf(agentEdited, event));
    expect(new Set(ownTurn)).toEqual(new Set(["owner"]));
  });

  it("summarises a change in readable facts", () => {
    const changes = agentEdited.history.events.flatMap((event) => event.changes);
    expect(changes.flatMap(summarize).map((summary) => summary._tag)).toEqual([
      "param_created",
      "param_created",
      "param_created",
      "node_created",
      "node_created",
      "param_set",
    ]);
    const renamed = edit(
      edit(both, {
        _tag: "rename_node",
        node: nodeKey("clean"),
        name: Schema.decodeUnknownSync(NodeName)("tidy"),
      }),
      {
        _tag: "declare_inputs",
        node: nodeKey("clean"),
        inputs: new Set([dataset("orders"), dataset("returns")]),
      },
    );
    const last = renamed.history.events.slice(-2).flatMap((event) => event.changes);
    expect(last.flatMap(summarize)).toEqual([
      { _tag: "node_renamed", from: "clean", to: "tidy" },
      { _tag: "inputs_changed", node: "tidy", added: ["returns"], removed: [] },
    ]);
  });

  it("describes dependency changes by package", () => {
    const polars = Schema.decodeUnknownSync(PackageName)("polars");
    const resolved = {
      packages: new Map([[polars, Schema.decodeUnknownSync(PackageVersion)("1.2.0")]]),
      pyproject: hash("b"),
      lockfile: hash("b"),
    };
    const added = edit(built, { _tag: "add_package", package: polars, resolved });
    expect(added.history.events.at(-1)?.changes.flatMap(summarize)).toEqual([
      { _tag: "packages_changed", changes: [{ _tag: "added", name: "polars", version: "1.2.0" }] },
    ]);
  });
});
