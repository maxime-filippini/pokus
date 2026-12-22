import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option, Result, Schema } from "effect";
import {
  ContentHash,
  createWorkspace,
  DatasetName,
  editWorkspace,
  graphOf,
  NodeKey,
  NodeName,
  Param,
  ParamKey,
  ParamName,
  PackageName,
  readersOf,
  redoWorkspace,
  replayWorkspace,
  revertWorkspace,
  setMode,
  startWorkspaceTurn,
  changeTurn,
  TurnId,
  undoWorkspace,
  Microdollars,
  EventSeq,
  type Actor,
  type Dependencies,
  type Workspace,
  type WorkspaceCommand,
  type WorkspaceEvent,
  type WorkspaceGenesis,
} from "../../src/index.ts";
import { hashOf } from "../support.ts";

const at = DateTime.makeUnsafe("2026-12-20T10:00:00Z");
const hex = (text: string) => Buffer.from(text).toString("hex").padEnd(26, "0").slice(0, 26);
const nodeKey = (name: string) => Schema.decodeUnknownSync(NodeKey)(`n_${hex(name)}`);
const paramKey = (name: string) => Schema.decodeUnknownSync(ParamKey)(`p_${hex(name)}`);
const turnId = (name: string) => Schema.decodeUnknownSync(TurnId)(`t_${hex(name)}`);
const dataset = Schema.decodeUnknownSync(DatasetName);
const hash = (digit: string) => Schema.decodeUnknownSync(ContentHash)(digit.repeat(64));

const dependencies: Dependencies = {
  packages: new Map(),
  pyproject: hash("a"),
  lockfile: hash("a"),
};
const genesis: WorkspaceGenesis = {
  seed: Schema.decodeUnknownSync(Param)({
    key: paramKey("seed"),
    name: "seed",
    setting: { _tag: "seed", value: 42 },
  }),
  dependencies,
  mode: "manual",
};

const you: Actor = { _tag: "user", by: "owner" };
const agent = (name: string): Actor => ({ _tag: "agent", turn: turnId(name) });

const createNode = (name: string, kind: "generator" | "transform", ...inputs: string[]) =>
  ({
    _tag: "create_node",
    key: nodeKey(name),
    name: Schema.decodeUnknownSync(NodeName)(name),
    kind,
    inputs: new Set(inputs.map((name) => dataset(name))),
    source: "pass",
    hash: hashOf("pass"),
  }) satisfies WorkspaceCommand;

const createParam = (name: string, value: number) =>
  ({
    _tag: "create_param",
    key: paramKey(name),
    name: Schema.decodeUnknownSync(ParamName)(name),
    setting: { _tag: "int", min: 0, max: 1000, step: 1, value },
  }) satisfies WorkspaceCommand;

/** Each step's events, collected so the test can replay them. */
interface Logged {
  readonly workspace: Workspace;
  readonly events: ReadonlyArray<WorkspaceEvent>;
}

const begin: Logged = { workspace: createWorkspace(genesis), events: [] };

const step = (
  logged: Logged,
  run: (workspace: Workspace) => Result.Result<Logged, unknown>,
): Logged => {
  const next = Result.getOrThrow(run(logged.workspace));
  return { workspace: next.workspace, events: [...logged.events, ...next.events] };
};

const edited = (logged: Logged, actor: Actor, ...commands: WorkspaceCommand[]) =>
  commands.reduce(
    (state, command) =>
      step(state, (workspace) => editWorkspace(workspace, { actor, at, command })),
    logged,
  );

const tagOf = <E extends { readonly _tag: string }>(result: Result.Result<unknown, E>) =>
  Result.getFailure(result).pipe(Option.map((error) => error._tag));

const refusal = (workspace: Workspace, actor: Actor, command: WorkspaceCommand) =>
  tagOf(editWorkspace(workspace, { actor, at, command }));

/** gen ─▶ orders ─▶ clean */
const pipeline = edited(
  begin,
  you,
  createNode("gen", "generator"),
  createNode("clean", "transform", "orders"),
  createParam("n_rows", 100),
);
const withWriters = (logged: Logged): Workspace => ({
  ...logged.workspace,
  writers: new Map([[dataset("orders"), nodeKey("gen")]]),
});

describe("a new workspace", () => {
  it("holds the seed param and the starting dependencies, and nothing else", () => {
    const { contents } = begin.workspace.history;
    expect([[...contents.params.values()], contents.nodes.size, contents.dependencies]).toEqual([
      [genesis.seed],
      0,
      dependencies,
    ]);
  });
});

describe("names", () => {
  it("refuses a second node, param or lib module with a name already in use", () => {
    const { workspace } = pipeline;
    expect(
      refusal(workspace, you, { ...createNode("gen", "generator"), key: nodeKey("other") }),
    ).toEqual(Option.some("NameTaken"));
    expect(
      refusal(workspace, you, {
        _tag: "rename_node",
        node: nodeKey("clean"),
        name: Schema.decodeUnknownSync(NodeName)("gen"),
      }),
    ).toEqual(Option.some("NameTaken"));
    expect(refusal(workspace, you, { ...createParam("n_rows", 5), key: paramKey("x") })).toEqual(
      Option.some("NameTaken"),
    );
  });

  it("protects the seed from renaming and deletion", () => {
    const { workspace } = pipeline;
    expect(
      refusal(workspace, you, {
        _tag: "rename_param",
        param: paramKey("seed"),
        name: Schema.decodeUnknownSync(ParamName)("rng"),
      }),
    ).toEqual(Option.some("WorkspaceSeedProtected"));
    expect(refusal(workspace, you, { _tag: "delete_param", param: paramKey("seed") })).toEqual(
      Option.some("WorkspaceSeedProtected"),
    );
  });

  it("says what was not found", () => {
    expect(
      refusal(pipeline.workspace, you, { _tag: "delete_node", node: nodeKey("nope") }),
    ).toEqual(Option.some("NotFound"));
  });
});

describe("the graph", () => {
  it("refuses an input that would close a cycle", () => {
    const workspace: Workspace = {
      ...withWriters(pipeline),
      writers: new Map([
        [dataset("orders"), nodeKey("gen")],
        [dataset("clean_orders"), nodeKey("clean")],
      ]),
    };
    const agg = Result.getOrThrow(
      editWorkspace(workspace, {
        actor: you,
        at,
        command: createNode("agg", "transform", "clean_orders"),
      }),
    ).workspace;
    expect(
      refusal(
        { ...agg, writers: new Map([...agg.writers, [dataset("by_region"), nodeKey("agg")]]) },
        you,
        {
          _tag: "declare_inputs",
          node: nodeKey("clean"),
          inputs: new Set([dataset("orders"), dataset("by_region")]),
        },
      ),
    ).toEqual(Option.some("InputCycle"));
  });

  it("lists a node's readers before deleting it, and drops its datasets with it", () => {
    const workspace = withWriters(pipeline);
    expect(readersOf(workspace, nodeKey("gen"))).toEqual([nodeKey("clean")]);
    const deleted = Result.getOrThrow(
      editWorkspace(workspace, {
        actor: you,
        at,
        command: { _tag: "delete_node", node: nodeKey("gen") },
      }),
    ).workspace;
    expect([deleted.history.contents.nodes.has(nodeKey("gen")), deleted.writers.size]).toEqual([
      false,
      0,
    ]);
    expect(graphOf(deleted).nodes.size).toBe(1);
  });
});

describe("dependencies", () => {
  it("refuses to remove a package the workspace doesn't have", () => {
    const polars = Schema.decodeUnknownSync(PackageName)("polars");
    expect(
      refusal(pipeline.workspace, you, {
        _tag: "remove_package",
        package: polars,
        resolved: dependencies,
      }),
    ).toEqual(Option.some("DependencyRejected"));
  });
});

describe("turns and locks", () => {
  const started = step(pipeline, (workspace) =>
    startWorkspaceTurn(workspace, { by: "owner", id: turnId("a"), origin: { _tag: "chat" }, at }),
  );

  it("locks your edits while a turn runs, and lets only that turn's agent edit", () => {
    const command = createParam("noise", 1);
    expect(refusal(started.workspace, you, command)).toEqual(Option.some("EditLocked"));
    expect(refusal(started.workspace, agent("b"), command)).toEqual(Option.some("TurnNotRunning"));
    expect(
      Result.isSuccess(editWorkspace(started.workspace, { actor: agent("a"), at, command })),
    ).toBe(true);
  });

  it("keeps code read-only for you in Agent mode", () => {
    const agentMode = step(pipeline, (workspace) => setMode(workspace, "agent", at));
    const save: WorkspaceCommand = {
      _tag: "save_code",
      node: nodeKey("gen"),
      edit: {
        baseRevision: Option.getOrThrow(
          Option.fromNullishOr(agentMode.workspace.history.contents.nodes.get(nodeKey("gen"))),
        ).code.revision,
        source: "x = 1",
        hash: hashOf("x = 1"),
      },
    };
    expect(refusal(agentMode.workspace, you, save)).toEqual(Option.some("EditLocked"));
    expect(
      Result.isSuccess(
        editWorkspace(agentMode.workspace, { actor: you, at, command: createParam("noise", 1) }),
      ),
    ).toBe(true);
  });

  it("undoes a turn as one unit once it ends, but not while it runs", () => {
    const worked = edited(
      started,
      agent("a"),
      createParam("noise", 1),
      createNode("side", "generator"),
    );
    expect(
      tagOf(undoWorkspace(worked.workspace, { _tag: "turn", turn: turnId("a") }, at, "owner")),
    ).toEqual(Option.some("EditLocked"));
    const stopped = step(worked, (workspace) =>
      changeTurn(workspace, turnId("a"), { _tag: "stop" }, at),
    );
    const undone = step(stopped, (workspace) =>
      undoWorkspace(workspace, { _tag: "turn", turn: turnId("a") }, at, "owner"),
    );
    const { contents } = undone.workspace.history;
    expect([contents.params.has(paramKey("noise")), contents.nodes.has(nodeKey("side"))]).toEqual([
      false,
      false,
    ]);
  });

  it("refuses a change to a turn that already ended", () => {
    const stopped = step(started, (workspace) =>
      changeTurn(workspace, turnId("a"), { _tag: "stop" }, at),
    );
    expect(tagOf(changeTurn(stopped.workspace, turnId("a"), { _tag: "complete" }, at))).toEqual(
      Option.some("TurnAlreadyFinished"),
    );
    expect(tagOf(changeTurn(stopped.workspace, turnId("z"), { _tag: "complete" }, at))).toEqual(
      Option.some("TurnNotFound"),
    );
  });

  it("switches mode only between turns", () => {
    expect(tagOf(setMode(started.workspace, "agent", at))).toEqual(Option.some("TurnInProgress"));
  });
});

describe("replay", () => {
  it("rebuilds the same workspace from its genesis and events", () => {
    const started = step(pipeline, (workspace) =>
      startWorkspaceTurn(workspace, { by: "owner", id: turnId("a"), origin: { _tag: "chat" }, at }),
    );
    const worked = edited(started, agent("a"), createParam("noise", 1));
    const ended = step(worked, (workspace) =>
      changeTurn(
        workspace,
        turnId("a"),
        { _tag: "cost", amount: Schema.decodeUnknownSync(Microdollars)(20_000) },
        at,
      ),
    );
    const completed = step(ended, (workspace) =>
      changeTurn(workspace, turnId("a"), { _tag: "complete" }, at),
    );
    const undone = step(completed, (workspace) =>
      undoWorkspace(workspace, { _tag: "turn", turn: turnId("a") }, at, "owner"),
    );
    const redone = step(undone, (workspace) => redoWorkspace(workspace, at, "owner"));
    const reverted = step(redone, (workspace) =>
      revertWorkspace(workspace, Schema.decodeUnknownSync(EventSeq)(1), at, "owner"),
    );
    const final = step(reverted, (workspace) => setMode(workspace, "agent", at));
    expect(replayWorkspace(genesis, final.events)).toEqual(final.workspace);
  });
});
