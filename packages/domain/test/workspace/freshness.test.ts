import { describe, expect, it } from "@effect/vitest";
import { DateTime, Duration, Option, Result, Schema } from "effect";
import {
  ByteCount,
  ChartData,
  ColumnName,
  chartPayloadMaxSize,
  ContentHash,
  createNode,
  DatasetName,
  defaultRunLimits,
  finishRun,
  findReusableRun,
  freshness,
  LibModulePath,
  NodeKey,
  NodeName,
  ParamName,
  payloadKeys,
  payloadStatus,
  RowCount,
  RunId,
  RunOutput,
  RuntimeVersion,
  startRun,
  type FinishedRun,
  type NodeKind,
  type ParamSettingValue,
  type PayloadKey,
  type Projection,
  type RunReport,
  type WorkspaceNow,
} from "../../src/index.ts";

const dataset = Schema.decodeUnknownSync(DatasetName);
const param = Schema.decodeUnknownSync(ParamName);
const lib = Schema.decodeUnknownSync(LibModulePath);
const hash = (char: string) => Schema.decodeUnknownSync(ContentHash)(char.repeat(64));
const bytes = Schema.decodeUnknownSync(ByteCount);
const runtime = Schema.decodeUnknownSync(RuntimeVersion);

const environment = { lockfile: hash("e"), runtime: runtime("2026.12.1") };

/** The workspace when every run in these tests starts. */
const workspace = {
  datasets: new Map([
    [dataset("orders"), hash("a")],
    [dataset("regions"), hash("b")],
  ]),
  params: new Map<ParamName, ParamSettingValue>([
    [param("n_rows"), 120],
    [param("seed"), 42],
    [param("basket"), { _tag: "normal", mean: 10, sd: 2 }],
  ]),
  lib: new Map([[lib("stats"), hash("c")]]),
};

interface Ran {
  readonly kind?: NodeKind;
  readonly inputs?: ReadonlyArray<string>;
  readonly reads?: { datasets?: string[]; params?: string[]; lib?: string[] };
  readonly ending?: "succeeded" | "failed" | "limit_exceeded";
  readonly codeHash?: ContentHash;
}

/** A finished run of `orders_by_region`, started against `workspace` and ended as asked. */
const ran = ({
  kind = "transform",
  inputs = ["orders"],
  reads = { datasets: ["orders"] },
  ending = "succeeded",
  codeHash = hash("d"),
}: Ran = {}): FinishedRun => {
  const node = Result.getOrThrow(
    createNode({
      key: Schema.decodeUnknownSync(NodeKey)("n_01jfq3w8x2v6k9m4p7r5t0yzab"),
      name: Schema.decodeUnknownSync(NodeName)("orders_by_region"),
      kind,
      inputs: new Set(inputs.map((name) => dataset(name))),
      source: "pass",
      hash: codeHash,
    }),
  );
  const running = Result.getOrThrow(
    startRun({
      id: Schema.decodeUnknownSync(RunId)("r_01jfq3w8x2v6k9m4p7r5t0yzab"),
      node,
      trigger: { _tag: "auto" },
      startedAt: DateTime.makeUnsafe("2026-12-20T12:00:00Z"),
      environment,
      available: workspace,
    }),
  );
  const reported = {
    datasets: new Set((reads.datasets ?? []).map((name) => dataset(name))),
    params: new Set((reads.params ?? []).map((name) => param(name))),
    lib: new Set((reads.lib ?? []).map((path) => lib(path))),
  };
  const log = { tail: "", truncated: false };
  const output = Schema.decodeUnknownSync(RunOutput)(
    kind === "chart"
      ? {
          _tag: "chart",
          option: { hash: hash("1"), size: 2_000 },
          data: new Map(inputs.map((name) => [name, new Set(["region", "total"])])),
        }
      : {
          _tag: "datasets",
          written: new Map([
            [
              "orders_by_region",
              {
                hash: hash("f"),
                size: 1_000,
                rows: Schema.decodeUnknownSync(RowCount)(10),
                preview: hash("0"),
              },
            ],
          ]),
        },
  );
  const report: RunReport =
    ending === "succeeded"
      ? { _tag: "succeeded", reads: reported, output, log }
      : ending === "failed"
        ? { _tag: "failed", reads: reported, message: "KeyError: 'total'", log }
        : { _tag: "limit_exceeded", reads: reported, limit: "timeout", log };
  return Result.getOrThrow(finishRun(running, report, DateTime.makeUnsafe("2026-12-20T12:00:20Z")));
};

const cancelled = (run: FinishedRun): FinishedRun => ({
  ...run,
  outcome: { _tag: "cancelled", reason: "superseded" },
});

/** The workspace now, as `orders_by_region`'s next run would see it. Unchanged by default. */
const now = (changes: Partial<WorkspaceNow> = {}): WorkspaceNow => ({
  codeHash: hash("d"),
  environment,
  limits: defaultRunLimits,
  inputs: new Set([dataset("orders")]),
  available: workspace,
  ...changes,
});

const withDatasets = (entries: ReadonlyArray<[string, ContentHash]>) => ({
  ...workspace,
  datasets: new Map(entries.map(([name, value]) => [dataset(name), value])),
});

const withParam = (name: string, value: Option.Option<ParamSettingValue>) => {
  const params = new Map(workspace.params);
  Option.match(value, {
    onNone: () => params.delete(param(name)),
    onSome: (set) => params.set(param(name), set),
  });
  return { ...workspace, params };
};

const reasons = (runs: ReadonlyArray<FinishedRun>, current: WorkspaceNow) => {
  const result = freshness(runs, current);
  return result._tag === "stale" ? result.reasons : result._tag;
};

describe("freshness", () => {
  it("is never_run until a run of the node has settled, which a cancelled run never does", () => {
    expect(reasons([], now())).toBe("never_run");
    expect(reasons([cancelled(ran())], now())).toBe("never_run");
  });

  it("is fresh while nothing the latest run used has changed", () => {
    expect(reasons([ran()], now())).toBe("fresh");
  });

  it("is fresh after a failure if nothing changed, since a rerun would fail the same way", () => {
    expect(reasons([ran({ ending: "failed" })], now())).toBe("fresh");
  });

  it("compares with the latest settled run, skipping cancelled ones", () => {
    const changedCode = ran({ codeHash: hash("9") });
    expect(reasons([changedCode, cancelled(ran())], now())).toEqual([{ _tag: "code_changed" }]);
  });

  it("goes stale when the code or environment changes", () => {
    expect(reasons([ran()], now({ codeHash: hash("9") }))).toEqual([{ _tag: "code_changed" }]);
    expect(
      reasons([ran()], now({ environment: { ...environment, runtime: runtime("2027.1.0") } })),
    ).toEqual([{ _tag: "environment_changed" }]);
  });

  it("goes stale when a param it read changes, and only then", () => {
    const run = ran({ reads: { datasets: ["orders"], params: ["n_rows", "basket"] } });
    expect(reasons([run], now({ available: withParam("n_rows", Option.some(150)) }))).toEqual([
      { _tag: "param_changed", param: "n_rows" },
    ]);
    expect(reasons([run], now({ available: withParam("seed", Option.some(7)) }))).toBe("fresh");
    expect(reasons([run], now({ available: withParam("n_rows", Option.none()) }))).toEqual([
      { _tag: "param_changed", param: "n_rows" },
    ]);
  });

  it("compares a distribution by its parameters", () => {
    const run = ran({ reads: { datasets: ["orders"], params: ["basket"] } });
    const same = withParam("basket", Option.some({ _tag: "normal", mean: 10, sd: 2 }));
    const wider = withParam("basket", Option.some({ _tag: "normal", mean: 10, sd: 3 }));
    expect(reasons([run], now({ available: same }))).toBe("fresh");
    expect(reasons([run], now({ available: wider }))).toEqual([
      { _tag: "param_changed", param: "basket" },
    ]);
  });

  it("goes stale when a dataset it read changes, is deleted, or is no longer declared", () => {
    const run = ran();
    expect(reasons([run], now({ available: withDatasets([["orders", hash("9")]]) }))).toEqual([
      { _tag: "dataset_changed", dataset: "orders" },
    ]);
    expect(reasons([run], now({ available: withDatasets([]) }))).toEqual([
      { _tag: "dataset_missing", dataset: "orders" },
    ]);
    expect(reasons([run], now({ inputs: new Set([dataset("regions")]) }))).toEqual([
      { _tag: "dataset_missing", dataset: "orders" },
    ]);
  });

  it("keeps a chart fresh when its data changes, since the browser loads the new data", () => {
    const chart = ran({ kind: "chart", reads: { datasets: [] } });
    expect(reasons([chart], now({ available: withDatasets([["orders", hash("9")]]) }))).toBe(
      "fresh",
    );
    expect(reasons([chart], now({ available: withDatasets([]) }))).toEqual([
      { _tag: "dataset_missing", dataset: "orders" },
    ]);
  });

  it("goes stale when a lib module it imported changes", () => {
    const run = ran({ reads: { datasets: ["orders"], lib: ["stats"] } });
    const changed = { ...workspace, lib: new Map([[lib("stats"), hash("9")]]) };
    expect(reasons([run], now({ available: changed }))).toEqual([
      { _tag: "lib_changed", module: "stats" },
    ]);
  });

  it("goes stale when limits change only if the latest run hit one", () => {
    const raised = { ...defaultRunLimits, timeout: Duration.minutes(30) };
    expect(reasons([ran({ ending: "limit_exceeded" })], now({ limits: raised }))).toEqual([
      { _tag: "limits_changed" },
    ]);
    expect(reasons([ran()], now({ limits: raised }))).toBe("fresh");
  });

  it("gives every reason, code first", () => {
    const run = ran({ reads: { datasets: ["orders"], params: ["n_rows"] } });
    const current = now({
      codeHash: hash("9"),
      available: {
        ...withDatasets([["orders", hash("9")]]),
        params: withParam("n_rows", Option.some(1)).params,
      },
    });
    expect(reasons([run], current)).toEqual([
      { _tag: "code_changed" },
      { _tag: "dataset_changed", dataset: "orders" },
      { _tag: "param_changed", param: "n_rows" },
    ]);
  });
});

describe("reusing a past run", () => {
  const reading = { datasets: ["orders"], params: ["n_rows"] };

  it("finds the latest successful run that matches the workspace now, as after an undo", () => {
    const at120 = ran({ reads: reading });
    const at150 = ran({ reads: reading, codeHash: hash("9") });
    expect(findReusableRun([at120, at150], now())).toEqual(Option.some(at120));
  });

  it("never reuses a run that failed, hit a limit or was cancelled", () => {
    for (const run of [
      ran({ ending: "failed" }),
      ran({ ending: "limit_exceeded" }),
      cancelled(ran()),
    ])
      expect(findReusableRun([run], now())).toEqual(Option.none());
  });

  it("finds nothing when no run matches", () => {
    expect(findReusableRun([ran()], now({ codeHash: hash("9") }))).toEqual(Option.none());
  });
});

describe("chart payloads", () => {
  const shows = Schema.decodeUnknownSync(ChartData)(
    new Map([
      ["orders", new Set(["total", "region"])],
      ["regions", new Set(["name"])],
    ]),
  );

  const keys = Result.getOrThrow(payloadKeys(shows, workspace.datasets));

  const projections =
    (...results: ReadonlyArray<Projection>) =>
    (key: PayloadKey): Option.Option<Projection> =>
      Option.fromNullishOr(results[keys.findIndex((each) => each.dataset === key.dataset)]);

  const projected = (size: number): Projection => ({
    _tag: "projected",
    payload: hash("7"),
    size: bytes(size),
  });

  it("needs one payload per dataset shown, at its current hash, with its columns in order", () => {
    expect(keys).toEqual([
      { dataset: "orders", hash: hash("a"), columns: ["region", "total"] },
      { dataset: "regions", hash: hash("b"), columns: ["name"] },
    ]);
  });

  it("is dataset_missing when a dataset it shows no longer exists", () => {
    const status = payloadStatus(shows, withDatasets([["orders", hash("a")]]).datasets, () =>
      Option.none(),
    );
    expect(status).toEqual({ _tag: "dataset_missing", dataset: "regions" });
  });

  it("is pending until every payload is projected", () => {
    expect(payloadStatus(shows, workspace.datasets, projections(projected(10)))._tag).toBe(
      "pending",
    );
  });

  it("is column_missing when a column it shows is gone, even while others are pending", () => {
    const missing: Projection = {
      _tag: "column_missing",
      columns: [Schema.decodeUnknownSync(ColumnName)("total")],
    };
    expect(payloadStatus(shows, workspace.datasets, projections(missing))).toEqual({
      _tag: "column_missing",
      dataset: "orders",
      columns: ["total"],
    });
  });

  it("is ready up to 5 MB in total, and too_large above", () => {
    const half = chartPayloadMaxSize / 2;
    expect(
      payloadStatus(shows, workspace.datasets, projections(projected(half), projected(half)))._tag,
    ).toBe("ready");
    expect(
      payloadStatus(shows, workspace.datasets, projections(projected(half), projected(half + 1))),
    ).toEqual({ _tag: "too_large", size: chartPayloadMaxSize + 1 });
  });
});
