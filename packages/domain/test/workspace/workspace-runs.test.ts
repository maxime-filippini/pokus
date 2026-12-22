import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option, Result, Schema } from "effect";
import {
  ByteCount,
  cancelNodeRun,
  changeTurn,
  ContentHash,
  createWorkspace,
  DatasetName,
  datasetsNow,
  editWorkspace,
  finishNodeRun,
  latestUndoable,
  NodeKey,
  NodeName,
  nodeFreshness,
  Param,
  ParamKey,
  ParamName,
  readyToRun,
  replayWorkspace,
  reuseRun,
  RowCount,
  RunId,
  RuntimeVersion,
  startNodeRun,
  startWorkspaceTurn,
  TurnId,
  undoWorkspace,
  type Actor,
  type RunReport,
  type RunTrigger,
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
const runId = (name: string) => Schema.decodeUnknownSync(RunId)(`r_${hex(name)}`);
const turnId = (name: string) => Schema.decodeUnknownSync(TurnId)(`t_${hex(name)}`);
const dataset = Schema.decodeUnknownSync(DatasetName);
const hash = (digit: string) => Schema.decodeUnknownSync(ContentHash)(digit.repeat(64));
const runtime = Schema.decodeUnknownSync(RuntimeVersion)("2026.12.1");
const nRows = Schema.decodeUnknownSync(ParamName)("n_rows");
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

const setRows = (value: number): WorkspaceCommand => ({
  _tag: "set_param",
  param: paramKey("n_rows"),
  value,
});

const log = { tail: "", truncated: false };

/** A run that read `n_rows` and the given datasets, and wrote one dataset at a version. */
const wrote = (name: string, version: string, ...read: string[]): RunReport => ({
  _tag: "succeeded",
  reads: {
    datasets: new Set(read.map((each) => dataset(each))),
    params: new Set([nRows]),
    lib: new Set(),
  },
  output: {
    _tag: "datasets",
    written: new Map([
      [
        dataset(name),
        {
          hash: hash(version),
          size: Schema.decodeUnknownSync(ByteCount)(1000),
          rows: Schema.decodeUnknownSync(RowCount)(10),
          preview: hash(version),
        },
      ],
    ]),
  },
  log,
});

const failed: RunReport = {
  _tag: "failed",
  reads: { datasets: new Set(), params: new Set(), lib: new Set() },
  message: "KeyError: 'region'",
  log,
};

interface Logged {
  readonly workspace: Workspace;
  readonly events: ReadonlyArray<WorkspaceEvent>;
}

const step = (
  logged: Logged,
  run: (workspace: Workspace) => Result.Result<Logged, unknown>,
): Logged => {
  const next = Result.getOrThrow(run(logged.workspace));
  return { workspace: next.workspace, events: [...logged.events, ...next.events] };
};

const edit = (logged: Logged, command: WorkspaceCommand, actor: Actor = you) =>
  step(logged, (workspace) => editWorkspace(workspace, { actor, at, command }));

const start = (logged: Logged, node: string, id: string, trigger: RunTrigger = { _tag: "auto" }) =>
  step(logged, (workspace) =>
    startNodeRun(workspace, { id: runId(id), node: nodeKey(node), trigger, at, runtime }),
  );

const finish = (logged: Logged, id: string, report: RunReport) =>
  step(logged, (workspace) => finishNodeRun(workspace, runId(id), report, at));

const setup: ReadonlyArray<WorkspaceCommand> = [
  createNode("gen", "generator"),
  createNode("clean", "transform", "orders"),
  {
    _tag: "create_param",
    key: paramKey("n_rows"),
    name: nRows,
    setting: { _tag: "int", min: 0, max: 1000, step: 1, value: 100 },
  },
];

/** gen ─▶ orders ─▶ clean, with `n_rows` at 100. Nothing has run. */
const fresh = setup.reduce<Logged>((logged, command) => edit(logged, command), {
  workspace: createWorkspace(genesis),
  events: [],
});

/** The same, after `gen` wrote `orders` at version 1. */
const generated = finish(start(fresh, "gen", "gen1"), "gen1", wrote("orders", "1"));

const freshnessOf = (logged: Logged, node: string) =>
  Result.map(nodeFreshness(logged.workspace, nodeKey(node), runtime), ({ _tag }) => _tag);

const tagOf = <E extends { readonly _tag: string }>(result: Result.Result<unknown, E>) =>
  Result.getFailure(result).pipe(Option.map((error) => error._tag));

describe("what runs next", () => {
  it("runs a generator first, then what reads its datasets once they exist", () => {
    expect(readyToRun(fresh.workspace, runtime)).toEqual([nodeKey("gen")]);
    expect(readyToRun(start(fresh, "gen", "gen1").workspace, runtime)).toEqual([]);
    expect(readyToRun(generated.workspace, runtime)).toEqual([nodeKey("clean")]);
    expect(freshnessOf(generated, "gen")).toEqual(Result.succeed("fresh"));
    expect(datasetsNow(generated.workspace).get(dataset("orders"))?.hash).toBe(hash("1"));
  });

  it("holds back a node you stopped, or lost twice, until you ask or edit", () => {
    const end = (logged: Logged, id: string, reason: "stopped" | "lost") =>
      step(start(logged, "gen", id), (workspace) =>
        cancelNodeRun(workspace, runId(id), reason, at),
      );
    const later = DateTime.add(at, { minutes: 1 });
    const editLater = (logged: Logged) =>
      step(logged, (workspace) =>
        editWorkspace(workspace, {
          actor: you,
          at: later,
          command: { _tag: "set_param", param: paramKey("n_rows"), value: 200 },
        }),
      );

    expect(readyToRun(end(fresh, "gen1", "stopped").workspace, runtime)).toEqual([]);
    expect(readyToRun(editLater(end(fresh, "gen1", "stopped")).workspace, runtime)).toEqual([
      nodeKey("gen"),
    ]);

    const lostOnce = end(fresh, "gen1", "lost");
    expect(readyToRun(lostOnce.workspace, runtime)).toEqual([nodeKey("gen")]);
    const lostTwice = end(lostOnce, "gen2", "lost");
    expect(readyToRun(lostTwice.workspace, runtime)).toEqual([]);
    expect(readyToRun(editLater(lostTwice).workspace, runtime)).toEqual([nodeKey("gen")]);

    const asked = start(lostTwice, "gen", "gen3", { _tag: "requested" });
    expect(asked.workspace.inFlight.has(nodeKey("gen"))).toBe(true);
  });
});

describe("recording runs", () => {
  it("fails a run that writes another node's dataset, and keeps the dataset's writer", () => {
    const side = edit(generated, createNode("side", "generator"));
    const clash = finish(start(side, "side", "side1"), "side1", wrote("orders", "2"));
    const recorded = clash.events.at(-1);
    expect(recorded).toMatchObject({
      _tag: "run_finished",
      run: {
        outcome: {
          _tag: "failed",
          cause: "contract",
          message: "wrote dataset `orders`, which node `gen` writes",
        },
      },
    });
    expect(clash.workspace.writers.get(dataset("orders"))).toBe(nodeKey("gen"));
  });

  it("ends a lost run, and refuses a late report or an unknown run", () => {
    const lost = step(start(generated, "gen", "gen2"), (workspace) =>
      cancelNodeRun(workspace, runId("gen2"), "lost", at),
    );
    expect(lost.workspace.inFlight.size).toBe(0);
    expect(tagOf(finishNodeRun(lost.workspace, runId("gen2"), wrote("orders", "2"), at))).toEqual(
      Option.some("RunAlreadyFinished"),
    );
    expect(tagOf(finishNodeRun(lost.workspace, runId("nope"), failed, at))).toEqual(
      Option.some("RunNotFound"),
    );
  });
});

describe("edits and runs", () => {
  it("cancels a run in flight when an edit reaches it, and leaves it otherwise", () => {
    const running = start(generated, "gen", "gen2", { _tag: "requested" });
    const unrelated = edit(running, {
      _tag: "create_param",
      key: paramKey("noise"),
      name: Schema.decodeUnknownSync(ParamName)("noise"),
      setting: { _tag: "int", min: 0, max: 10, step: 1, value: 1 },
    });
    expect(unrelated.workspace.inFlight.has(nodeKey("gen"))).toBe(true);
    const changed = edit(running, setRows(150));
    expect(changed.workspace.inFlight.size).toBe(0);
    expect(changed.events.at(-1)).toMatchObject({
      _tag: "run_finished",
      run: { outcome: { _tag: "cancelled", reason: "superseded" } },
    });
  });

  it("reuses the earlier run after an undo, instead of rerunning", () => {
    const changed = edit(generated, setRows(150));
    expect(readyToRun(changed.workspace, runtime)).toEqual([nodeKey("gen")]);
    const rerun = finish(start(changed, "gen", "gen2"), "gen2", wrote("orders", "2"));
    const undone = step(rerun, (workspace) =>
      undoWorkspace(workspace, Option.getOrThrow(latestUndoable(workspace.history)), at, "owner"),
    );
    expect(freshnessOf(undone, "gen")).toEqual(Result.succeed("stale"));
    const reused = step(undone, (workspace) => reuseRun(workspace, nodeKey("gen"), at, runtime));
    expect(freshnessOf(reused, "gen")).toEqual(Result.succeed("fresh"));
    expect(datasetsNow(reused.workspace).get(dataset("orders"))?.hash).toBe(hash("1"));
  });

  it("gives a restored node its datasets back", () => {
    const deleted = edit(generated, { _tag: "delete_node", node: nodeKey("gen") });
    expect(datasetsNow(deleted.workspace).size).toBe(0);
    const restored = step(deleted, (workspace) =>
      undoWorkspace(workspace, Option.getOrThrow(latestUndoable(workspace.history)), at, "owner"),
    );
    expect(restored.workspace.writers.get(dataset("orders"))).toBe(nodeKey("gen"));
    expect(freshnessOf(restored, "gen")).toEqual(Result.succeed("fresh"));
  });
});

describe("the agent's runs", () => {
  const turn = step(generated, (workspace) =>
    startWorkspaceTurn(workspace, { by: "owner", id: turnId("a"), origin: { _tag: "chat" }, at }),
  );
  const agent: RunTrigger = { _tag: "agent", turn: turnId("a") };

  it("fails the turn once three of its runs have failed", () => {
    const thrice = ["try1", "try2", "try3"].reduce(
      (logged, id) => finish(start(logged, "gen", id, agent), id, failed),
      turn,
    );
    expect(thrice.workspace.turns.at(-1)).toMatchObject({
      _tag: "finished",
      end: { _tag: "failed", reason: { _tag: "attempts_exhausted" } },
    });
  });

  it("refuses a run for a turn that isn't running", () => {
    const stopped = step(turn, (workspace) =>
      changeTurn(workspace, turnId("a"), { _tag: "stop" }, at),
    );
    expect(
      tagOf(
        startNodeRun(stopped.workspace, {
          id: runId("late"),
          node: nodeKey("gen"),
          trigger: agent,
          at,
          runtime,
        }),
      ),
    ).toEqual(Option.some("TurnNotRunning"));
  });
});

describe("replay", () => {
  it("rebuilds runs, writers and runs in flight from the log", () => {
    const changed = edit(generated, setRows(150));
    const running = start(
      finish(start(changed, "clean", "clean1"), "clean1", wrote("clean_orders", "3", "orders")),
      "gen",
      "gen2",
    );
    expect(replayWorkspace(genesis, running.events)).toEqual(running.workspace);
  });
});

describe("replay of random sequences", () => {
  /** A small seeded generator, so every failure can be replayed from its seed. */
  const random = (seed: number) => {
    let state = seed;
    return (below: number) => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % below;
    };
  };

  const names = ["gen", "clean", "side", "extra"];

  /** One random command against the workspace. Refused commands leave the log unchanged. */
  const randomStep = (pick: (below: number) => number, logged: Logged, index: number): Logged => {
    const { workspace } = logged;
    const nodes = [...workspace.history.contents.nodes.values()];
    const someNode = nodes[pick(Math.max(nodes.length, 1))];
    const inFlight = [...workspace.inFlight.values()];
    const someRun = inFlight[pick(Math.max(inFlight.length, 1))];
    const turn = workspace.turns.at(-1);
    const agentTurn = turn?._tag === "running" ? turn.id : undefined;
    const actor: Actor = agentTurn === undefined ? you : { _tag: "agent", turn: agentTurn };
    const attempts: ReadonlyArray<() => Result.Result<Logged, unknown>> = [
      () => editWorkspace(workspace, { actor, at, command: setRows(pick(1000)) }),
      () => {
        const name = names[pick(names.length)] ?? "gen";
        return editWorkspace(workspace, {
          actor,
          at,
          command:
            pick(2) === 0 ? createNode(name, "generator") : createNode(name, "transform", "orders"),
        });
      },
      () =>
        someNode === undefined
          ? Result.fail("no node")
          : editWorkspace(workspace, {
              actor,
              at,
              command: { _tag: "delete_node", node: someNode.key },
            }),
      () =>
        Option.match(latestUndoable(workspace.history), {
          onNone: () => Result.fail("nothing to undo"),
          onSome: (unit) => undoWorkspace(workspace, unit, at, "owner"),
        }),
      () =>
        someNode === undefined
          ? Result.fail("no node")
          : startNodeRun(workspace, {
              id: runId(`run${index}`),
              node: someNode.key,
              trigger: { _tag: "auto" },
              at,
              runtime,
            }),
      () =>
        someRun === undefined
          ? Result.fail("no run")
          : finishNodeRun(
              workspace,
              someRun.id,
              pick(3) === 0 ? failed : wrote(pick(2) === 0 ? "orders" : "extra", String(pick(10))),
              at,
            ),
      () =>
        someRun === undefined
          ? Result.fail("no run")
          : cancelNodeRun(workspace, someRun.id, "lost", at),
      () =>
        someNode === undefined
          ? Result.fail("no node")
          : reuseRun(workspace, someNode.key, at, runtime),
      () =>
        agentTurn === undefined
          ? startWorkspaceTurn(workspace, {
              by: "owner",
              id: turnId(`turn${index}`),
              origin: { _tag: "chat" },
              at,
            })
          : changeTurn(workspace, agentTurn, { _tag: "complete" }, at),
    ];
    const attempt = attempts[pick(attempts.length)] ?? attempts[0];
    return attempt === undefined
      ? logged
      : Result.match(attempt(), {
          onFailure: () => logged,
          onSuccess: (next) => ({
            workspace: next.workspace,
            events: [...logged.events, ...next.events],
          }),
        });
  };

  it("rebuilds exactly the live workspace, whatever happened", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const pick = random(seed);
      let logged: Logged = fresh;
      for (let index = 0; index < 60; index++) logged = randomStep(pick, logged, index);
      expect(replayWorkspace(genesis, logged.events), `seed ${seed}`).toEqual(logged.workspace);
    }
  });
});
