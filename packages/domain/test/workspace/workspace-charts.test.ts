import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option, Result, Schema } from "effect";
import {
  ByteCount,
  chartView,
  ColumnName,
  ContentHash,
  createWorkspace,
  DatasetName,
  editWorkspace,
  finishNodeRun,
  NodeKey,
  NodeName,
  nodeFreshness,
  Param,
  ParamKey,
  payloadsToProject,
  recordProjection,
  replayWorkspace,
  servesArtifact,
  RowCount,
  RunId,
  RuntimeVersion,
  startNodeRun,
  type NodeKind,
  type PayloadKey,
  type RunReport,
  type Workspace,
  type WorkspaceEvent,
  type WorkspaceGenesis,
} from "../../src/index.ts";
import { hashOf } from "../support.ts";

const at = DateTime.makeUnsafe("2026-12-20T10:00:00Z");
const hex = (text: string) => Buffer.from(text).toString("hex").padEnd(26, "0").slice(0, 26);
const nodeKey = (name: string) => Schema.decodeUnknownSync(NodeKey)(`n_${hex(name)}`);
const runId = (name: string) => Schema.decodeUnknownSync(RunId)(`r_${hex(name)}`);
const dataset = Schema.decodeUnknownSync(DatasetName);
const column = Schema.decodeUnknownSync(ColumnName);
const hash = (digit: string) => Schema.decodeUnknownSync(ContentHash)(digit.repeat(64));
const bytes = Schema.decodeUnknownSync(ByteCount);
const runtime = Schema.decodeUnknownSync(RuntimeVersion)("2026.12.1");
const log = { tail: "", truncated: false };
const noReads = {
  datasets: new Set<DatasetName>(),
  params: new Set<never>(),
  lib: new Set<never>(),
};

const genesis: WorkspaceGenesis = {
  seed: Schema.decodeUnknownSync(Param)({
    key: Schema.decodeUnknownSync(ParamKey)(`p_${hex("seed")}`),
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

const step = (
  logged: Logged,
  run: (workspace: Workspace) => Result.Result<Logged, unknown>,
): Logged => {
  const next = Result.getOrThrow(run(logged.workspace));
  return { workspace: next.workspace, events: [...logged.events, ...next.events] };
};

const create = (logged: Logged, name: string, kind: NodeKind, ...inputs: string[]) =>
  step(logged, (workspace) =>
    editWorkspace(workspace, {
      actor: { _tag: "user", by: "owner" },
      at,
      command: {
        _tag: "create_node",
        key: nodeKey(name),
        name: Schema.decodeUnknownSync(NodeName)(name),
        kind,
        inputs: new Set(inputs.map((each) => dataset(each))),
        source: name,
        hash: hashOf(name),
      },
    }),
  );

const run = (logged: Logged, node: string, id: string, report: RunReport) =>
  step(
    step(logged, (workspace) =>
      startNodeRun(workspace, {
        id: runId(id),
        node: nodeKey(node),
        trigger: { _tag: "auto" },
        at,
        runtime,
      }),
    ),
    (workspace) => finishNodeRun(workspace, runId(id), report, at),
  );

const orders = (version: string): RunReport => ({
  _tag: "succeeded",
  reads: noReads,
  output: {
    _tag: "datasets",
    written: new Map([
      [
        dataset("orders"),
        {
          hash: hash(version),
          size: bytes(1000),
          rows: Schema.decodeUnknownSync(RowCount)(10),
          preview: hash("e"),
        },
      ],
    ]),
  },
  log,
});

const chart: RunReport = {
  _tag: "succeeded",
  reads: { ...noReads, datasets: new Set([dataset("orders")]) },
  output: {
    _tag: "chart",
    option: { hash: hash("f"), size: bytes(2000) },
    data: new Map([[dataset("orders"), new Set([column("region"), column("amount")])]]),
  },
  log,
};

const begin: Logged = { workspace: createWorkspace(genesis), events: [] };
const built = create(create(begin, "gen", "generator"), "by_region", "chart", "orders");
const generated = run(built, "gen", "gen1", orders("1"));
const charted = run(generated, "by_region", "chart1", chart);

const keyFor = (version: string): PayloadKey => ({
  dataset: dataset("orders"),
  hash: hash(version),
  columns: [column("amount"), column("region")],
});
const view = (logged: Logged) =>
  Result.getOrThrow(chartView(logged.workspace, nodeKey("by_region")));
const project = (logged: Logged, key: PayloadKey, size: number): Logged => {
  const next = recordProjection(logged.workspace, key, {
    _tag: "projected",
    payload: hash("9"),
    size: bytes(size),
  });
  return { workspace: next.workspace, events: [...logged.events, ...next.events] };
};

describe("chart views", () => {
  it("has no view before the chart succeeds, then waits for its payloads", () => {
    expect(view(generated)).toEqual(Option.none());
    expect(Option.map(view(charted), ({ option, data }) => [option.hash, data._tag])).toEqual(
      Option.some([hash("f"), "pending"]),
    );
    expect(payloadsToProject(charted.workspace)).toEqual([keyFor("1")]);
  });

  it("is ready once every payload is projected, and records a projection once", () => {
    const ready = project(charted, keyFor("1"), 4000);
    expect(Option.map(view(ready), ({ data }) => data._tag)).toEqual(Option.some("ready"));
    expect(payloadsToProject(ready.workspace)).toEqual([]);
    expect(
      recordProjection(ready.workspace, keyFor("1"), {
        _tag: "projected",
        payload: hash("8"),
        size: bytes(1),
      }).events,
    ).toEqual([]);
  });

  it("follows new data without rerunning the chart", () => {
    const rerun = run(project(charted, keyFor("1"), 4000), "gen", "gen2", orders("2"));
    expect(
      Result.map(nodeFreshness(rerun.workspace, nodeKey("by_region"), runtime), ({ _tag }) => _tag),
    ).toEqual(Result.succeed("fresh"));
    expect(Option.map(view(rerun), ({ data }) => data._tag)).toEqual(Option.some("pending"));
    expect(payloadsToProject(rerun.workspace)).toEqual([keyFor("2")]);
  });

  it("reports a missing column, and a payload over the cap", () => {
    const missing = recordProjection(charted.workspace, keyFor("1"), {
      _tag: "column_missing",
      columns: [column("amount")],
    });
    expect(
      Result.map(
        chartView(missing.workspace, nodeKey("by_region")),
        Option.map(({ data }) => data._tag),
      ),
    ).toEqual(Result.succeed(Option.some("column_missing")));
    expect(
      Option.map(view(project(charted, keyFor("1"), 5_000_001)), ({ data }) => data._tag),
    ).toEqual(Option.some("too_large"));
  });

  it("refuses a node that isn't a chart, and replays projections", () => {
    expect(Result.isFailure(chartView(charted.workspace, nodeKey("gen")))).toBe(true);
    const ready = project(charted, keyFor("1"), 4000);
    expect(replayWorkspace(genesis, ready.events)).toEqual(ready.workspace);
  });
});

describe("served artifacts", () => {
  it("serves previews, chart options and payloads of the workspace, never a dataset", () => {
    const ready = project(charted, keyFor("1"), 4000).workspace;
    const generatedOnly = generated.workspace;
    const served = (hex: string) => servesArtifact(ready, hash(hex));
    // The preview, the chart's option and its payload; not the dataset itself, nor a stranger.
    expect([served("e"), served("f"), served("9")]).toEqual([true, true, true]);
    expect([served("1"), served("2")]).toEqual([false, false]);
    expect(servesArtifact(generatedOnly, hash("f"))).toBe(false);
    expect(servesArtifact(generatedOnly, hash("9"))).toBe(false);
  });
});
