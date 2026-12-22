import { describe, expect, it } from "@effect/vitest";
import { Array, DateTime, Option, Result, Schema } from "effect";
import {
  ByteCount,
  cancelNodeRun,
  changeTurn,
  ColumnName,
  ContentHash,
  createEntry,
  createWorkspace,
  DatasetName,
  decodeGenesis,
  decodeRegistry,
  decodeWorkspaceEvent,
  deleteEntry,
  editWorkspace,
  emptyRegistry,
  encodeGenesis,
  encodeRegistry,
  encodeWorkspaceEvent,
  finishNodeRun,
  latestUndoable,
  LibModulePath,
  LocalDate,
  Microdollars,
  NodeKey,
  NodeName,
  PackageName,
  PackageVersion,
  Param,
  ParamKey,
  ParamName,
  recordProjection,
  replayWorkspace,
  revertWorkspace,
  reuseRun,
  RowCount,
  RunId,
  RuntimeVersion,
  setMode,
  startNodeRun,
  startWorkspaceTurn,
  TurnId,
  undoWorkspace,
  WorkspaceId,
  WorkspaceTitle,
  EventSeq,
  type Actor,
  type NodeKind,
  type RunReport,
  type Workspace,
  type WorkspaceCommand,
  type WorkspaceEvent,
  type WorkspaceGenesis,
} from "../src/index.ts";
import { hashOf } from "./support.ts";

const at = DateTime.makeUnsafe("2026-12-20T10:00:00Z");
const hex = (text: string) => Buffer.from(text).toString("hex").padEnd(26, "0").slice(0, 26);
const nodeKey = (name: string) => Schema.decodeUnknownSync(NodeKey)(`n_${hex(name)}`);
const paramKey = (name: string) => Schema.decodeUnknownSync(ParamKey)(`p_${hex(name)}`);
const runId = (name: string) => Schema.decodeUnknownSync(RunId)(`r_${hex(name)}`);
const turnId = Schema.decodeUnknownSync(TurnId)(`t_${hex("turn")}`);
const dataset = Schema.decodeUnknownSync(DatasetName);
const column = Schema.decodeUnknownSync(ColumnName);
const hash = (digit: string) => Schema.decodeUnknownSync(ContentHash)(digit.repeat(64));
const bytes = Schema.decodeUnknownSync(ByteCount);
const localDate = Schema.decodeUnknownSync(LocalDate);
const runtime = Schema.decodeUnknownSync(RuntimeVersion)("2026.12.1");
const nRows = Schema.decodeUnknownSync(ParamName)("n_rows");
const you: Actor = { _tag: "user", by: "owner" };
const log = { tail: "Traceback …\n", truncated: true };

const genesis: WorkspaceGenesis = {
  seed: Schema.decodeUnknownSync(Param)({
    key: paramKey("seed"),
    name: "seed",
    setting: { _tag: "seed", value: 42 },
  }),
  dependencies: { packages: new Map(), pyproject: hash("a"), lockfile: hash("a") },
  mode: "manual",
};

interface Logged {
  readonly workspace: Workspace;
  readonly events: ReadonlyArray<WorkspaceEvent>;
}

const then = (
  logged: Logged,
  run: (workspace: Workspace) => Result.Result<Logged, unknown> | Logged,
): Logged => {
  const outcome = run(logged.workspace);
  const next = Result.isResult(outcome) ? Result.getOrThrow(outcome) : outcome;
  return { workspace: next.workspace, events: [...logged.events, ...next.events] };
};

const edit = (logged: Logged, command: WorkspaceCommand, actor: Actor = you) =>
  then(logged, (workspace) => editWorkspace(workspace, { actor, at, command }));

const node = (name: string, kind: NodeKind, ...inputs: string[]): WorkspaceCommand => ({
  _tag: "create_node",
  key: nodeKey(name),
  name: Schema.decodeUnknownSync(NodeName)(name),
  kind,
  inputs: new Set(inputs.map((each) => dataset(each))),
  source: name,
  hash: hashOf(name),
});

const run = (logged: Logged, name: string, id: string, report: RunReport) =>
  then(
    then(logged, (workspace) =>
      startNodeRun(workspace, {
        id: runId(id),
        node: nodeKey(name),
        trigger: { _tag: "auto" },
        at,
        runtime,
      }),
    ),
    (workspace) => finishNodeRun(workspace, runId(id), report, at),
  );

const orders = (version: string): RunReport => ({
  _tag: "succeeded",
  reads: { datasets: new Set(), params: new Set([nRows]), lib: new Set() },
  output: {
    _tag: "datasets",
    written: new Map([
      [
        dataset("orders"),
        {
          hash: hash(version),
          size: bytes(1000),
          rows: Schema.decodeUnknownSync(RowCount)(10),
          preview: hash(version),
        },
      ],
    ]),
  },
  log,
});

const chart: RunReport = {
  _tag: "succeeded",
  reads: { datasets: new Set([dataset("orders")]), params: new Set(), lib: new Set() },
  output: {
    _tag: "chart",
    option: { hash: hash("f"), size: bytes(2000) },
    data: new Map([[dataset("orders"), new Set([column("region")])]]),
  },
  log,
};

const steps: ReadonlyArray<(logged: Logged) => Logged> = [
  (logged) =>
    edit(logged, {
      _tag: "create_param",
      key: paramKey("n_rows"),
      name: nRows,
      setting: { _tag: "int", min: 0, max: 1000, step: 1, value: 100 },
    }),
  (logged) =>
    edit(logged, {
      _tag: "create_param",
      key: paramKey("period"),
      name: Schema.decodeUnknownSync(ParamName)("period"),
      setting: {
        _tag: "date_range",
        min: Option.none(),
        max: Option.none(),
        value: { start: localDate("2026-01-01"), end: localDate("2026-12-31") },
      },
    }),
  (logged) => edit(logged, node("gen", "generator")),
  (logged) => edit(logged, node("by_region", "chart", "orders")),
  (logged) =>
    edit(logged, {
      _tag: "create_lib",
      path: Schema.decodeUnknownSync(LibModulePath)("stats"),
      source: "x = 1",
      hash: hashOf("x = 1"),
    }),
  (logged) =>
    edit(logged, {
      _tag: "add_package",
      package: Schema.decodeUnknownSync(PackageName)("polars"),
      resolved: {
        packages: new Map([
          [
            Schema.decodeUnknownSync(PackageName)("polars"),
            Schema.decodeUnknownSync(PackageVersion)("1.2.0"),
          ],
        ]),
        pyproject: hash("b"),
        lockfile: hash("b"),
      },
    }),
  (logged) =>
    then(logged, (workspace) =>
      startWorkspaceTurn(workspace, {
        by: "owner",
        id: turnId,
        origin: { _tag: "inline", node: nodeKey("gen") },
        at,
      }),
    ),
  (logged) =>
    edit(
      logged,
      { _tag: "set_param", param: paramKey("n_rows"), value: 120 },
      { _tag: "agent", turn: turnId },
    ),
  (logged) =>
    then(logged, (workspace) =>
      changeTurn(
        workspace,
        turnId,
        { _tag: "cost", amount: Schema.decodeUnknownSync(Microdollars)(1_250) },
        at,
      ),
    ),
  (logged) => then(logged, (workspace) => changeTurn(workspace, turnId, { _tag: "complete" }, at)),
  (logged) => then(logged, (workspace) => setMode(workspace, "agent", at)),
  (logged) => run(logged, "gen", "gen1", orders("1")),
  (logged) => run(logged, "by_region", "chart1", chart),
  (logged) =>
    then(logged, (workspace) =>
      recordProjection(
        workspace,
        { dataset: dataset("orders"), hash: hash("1"), columns: [column("region")] },
        {
          _tag: "projected",
          payload: hash("9"),
          size: bytes(500),
        },
      ),
    ),
  (logged) => edit(logged, { _tag: "set_param", param: paramKey("n_rows"), value: 300 }),
  (logged) => run(logged, "gen", "gen2", orders("2")),
  (logged) =>
    then(logged, (workspace) =>
      undoWorkspace(workspace, Option.getOrThrow(latestUndoable(workspace.history)), at, "owner"),
    ),
  (logged) => then(logged, (workspace) => reuseRun(workspace, nodeKey("gen"), at, runtime)),
  (logged) =>
    then(logged, (workspace) =>
      startNodeRun(workspace, {
        id: runId("gen3"),
        node: nodeKey("gen"),
        trigger: { _tag: "requested" },
        at,
        runtime,
      }),
    ),
  (logged) => then(logged, (workspace) => cancelNodeRun(workspace, runId("gen3"), "lost", at)),
  (logged) =>
    then(logged, (workspace) =>
      revertWorkspace(workspace, Schema.decodeUnknownSync(EventSeq)(2), at, "owner"),
    ),
];

const full = steps.reduce<Logged>((logged, step) => step(logged), {
  workspace: createWorkspace(genesis),
  events: [],
});

describe("stored formats", () => {
  it("covers every kind of workspace event", () => {
    expect(new Set(full.events.map((event) => event._tag))).toEqual(
      new Set([
        "history",
        "turn",
        "mode",
        "run_started",
        "run_finished",
        "run_reused",
        "payload_projected",
      ]),
    );
  });

  it("stores the genesis and every event as JSON that replays to the same workspace", () => {
    const storedGenesis = Result.getOrThrow(encodeGenesis(genesis));
    const storedEvents = full.events.map((event) => Result.getOrThrow(encodeWorkspaceEvent(event)));
    expect(storedEvents.every((json) => JSON.parse(json).version === 2)).toBe(true);
    const restored = replayWorkspace(
      Result.getOrThrow(decodeGenesis(storedGenesis)),
      storedEvents.map((json) => Result.getOrThrow(decodeWorkspaceEvent(json))),
    );
    expect(restored).toEqual(full.workspace);
  });

  it("stores the registry, with its deleted workspaces", () => {
    const id = Schema.decodeUnknownSync(WorkspaceId)(`w_${hex("sales")}`);
    const registry = Result.getOrThrow(
      Result.flatMap(
        createEntry(emptyRegistry, {
          by: "owner",
          id,
          title: Schema.decodeUnknownSync(WorkspaceTitle)("Sales"),
          at,
        }),
        (created) => deleteEntry(created, id, "Sales", at),
      ),
    );
    const stored = Result.getOrThrow(encodeRegistry(registry));
    expect(decodeRegistry(stored)).toEqual(Result.succeed(registry));
  });

  it("reads version 1 rows, which predate principals, as the owner's", () => {
    /** The same row as version 1 wrote it: no principal anywhere. */
    const v1 = (json: string) =>
      json
        .replace('"version":2', '"version":1')
        .replaceAll(/,?"(?:by|createdBy)":"owner"/g, "")
        .replaceAll("{,", "{");
    const storedEvents = full.events.map((event) => Result.getOrThrow(encodeWorkspaceEvent(event)));
    expect(storedEvents.some((json) => json.includes('"by":"owner"'))).toBe(true);
    const restored = storedEvents.map((json) => Result.getOrThrow(decodeWorkspaceEvent(v1(json))));
    expect(restored).toEqual(full.events);

    const id = Schema.decodeUnknownSync(WorkspaceId)(`w_${hex("old")}`);
    const registry = Result.getOrThrow(
      createEntry(emptyRegistry, {
        by: "owner",
        id,
        title: Schema.decodeUnknownSync(WorkspaceTitle)("Old"),
        at,
      }),
    );
    const stored = Result.getOrThrow(encodeRegistry(registry));
    expect(stored).toContain('"createdBy":"owner"');
    expect(decodeRegistry(v1(stored))).toEqual(Result.succeed(registry));
  });

  it("refuses a row of an unknown version, or one that isn't a stored event", () => {
    const stored = JSON.parse(
      Result.getOrThrow(encodeWorkspaceEvent(Option.getOrThrow(Array.head(full.events)))),
    );
    const tagOf = (json: string) =>
      Result.getFailure(decodeWorkspaceEvent(json)).pipe(
        Option.map((error) => [error._tag, error.shape]),
      );
    expect(tagOf(JSON.stringify({ ...stored, version: 3 }))).toEqual(
      Option.some(["StoredFormatInvalid", "workspace_event"]),
    );
    expect(tagOf("not json")).toEqual(Option.some(["StoredFormatInvalid", "workspace_event"]));
  });
});
