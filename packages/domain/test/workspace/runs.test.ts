import { describe, expect, it } from "@effect/vitest";
import { DateTime, Duration, Option, Result, Schema } from "effect";
import {
  ByteCount,
  cancelRun,
  ContentHash,
  createNode,
  DatasetName,
  defaultRunLimits,
  finishRun,
  LibModulePath,
  NodeKey,
  NodeName,
  ParamName,
  RunId,
  RunOutput,
  RowCount,
  RuntimeVersion,
  setLimits,
  startRun,
  type DatasetWritten,
  type FinishedRun,
  type Node,
  type NodeKind,
  type ParamSettingValue,
  type RunOutcome,
  type RunReport,
  type RunningRun,
} from "../../src/index.ts";
import { hashOf } from "../support.ts";

const dataset = Schema.decodeUnknownSync(DatasetName);
const param = Schema.decodeUnknownSync(ParamName);
const lib = Schema.decodeUnknownSync(LibModulePath);
const hash = (char: string) => Schema.decodeUnknownSync(ContentHash)(char.repeat(64));
const bytes = Schema.decodeUnknownSync(ByteCount);
const decodeOutput = Schema.decodeUnknownSync(RunOutput);

const at = (time: string) => DateTime.makeUnsafe(`2026-12-20T${time}Z`);
const runId = Schema.decodeUnknownSync(RunId)("r_01jfq3w8x2v6k9m4p7r5t0yzab");

const node = (kind: NodeKind, ...inputs: string[]): Node =>
  Result.getOrThrow(
    createNode({
      key: Schema.decodeUnknownSync(NodeKey)("n_01jfq3w8x2v6k9m4p7r5t0yzab"),
      name: Schema.decodeUnknownSync(NodeName)("orders_by_region"),
      kind,
      inputs: new Set(inputs.map((name) => dataset(name))),
      source: "pass",
      hash: hashOf("pass"),
    }),
  );

/** What the workspace holds when the run starts. */
const available = {
  datasets: new Map([
    [dataset("orders"), hash("a")],
    [dataset("regions"), hash("b")],
  ]),
  params: new Map<ParamName, ParamSettingValue>([
    [param("n_rows"), 120],
    [param("seed"), 42],
  ]),
  lib: new Map([[lib("stats"), hash("c")]]),
};

const start = (subject: Node, workspace = available): RunningRun =>
  Result.getOrThrow(
    startRun({
      id: runId,
      node: subject,
      trigger: { _tag: "requested" },
      startedAt: at("12:00:00"),
      environment: {
        lockfile: hash("e"),
        runtime: Schema.decodeUnknownSync(RuntimeVersion)("2026.12.1"),
      },
      available: workspace,
    }),
  );

const log = { tail: "", truncated: false };

const reads = (datasets: string[], params: string[] = [], modules: string[] = []) => ({
  datasets: new Set(datasets.map((name) => dataset(name))),
  params: new Set(params.map((name) => param(name))),
  lib: new Set(modules.map((path) => lib(path))),
});

const written = (size: number): DatasetWritten => ({
  hash: hash("f"),
  size: bytes(size),
  rows: Schema.decodeUnknownSync(RowCount)(10),
  preview: hash("0"),
});

const datasetsOutput = (size = 1_000) =>
  decodeOutput({ _tag: "datasets", written: new Map([["orders_by_region", written(size)]]) });

const chartOutput = (shows: string, optionSize = 2_000) =>
  decodeOutput({
    _tag: "chart",
    option: { hash: hash("1"), size: optionSize },
    data: new Map([[shows, new Set(["region", "total"])]]),
  });

const succeeded = (output: RunOutput, read = reads(["orders"])): RunReport => ({
  _tag: "succeeded",
  reads: read,
  output,
  log,
});

const finish = (run: RunningRun, report: RunReport): FinishedRun =>
  Result.getOrThrow(finishRun(run, report, at("12:00:20")));

const outcome = (run: RunningRun, report: RunReport): RunOutcome => finish(run, report).outcome;

const contractFailure = (result: RunOutcome) =>
  result._tag === "failed" && result.cause === "contract"
    ? Option.some(result.message)
    : Option.none();

describe("starting a run", () => {
  it("gives the run its declared inputs at their current hashes, and every param and lib module", () => {
    const run = start(node("transform", "orders"));
    expect([...run.manifest.datasets]).toEqual([["orders", hash("a")]]);
    expect([...run.manifest.params.keys()]).toEqual(["n_rows", "seed"]);
    expect([...run.manifest.lib.keys()]).toEqual(["stats"]);
  });

  it("runs the node's current code within its limits, or the defaults", () => {
    const transform = node("transform", "orders");
    expect(start(transform).manifest.code).toEqual({ revision: 1, hash: hashOf("pass") });
    expect(start(transform).manifest.limits).toEqual(defaultRunLimits);

    const raised = { ...defaultRunLimits, timeout: Duration.minutes(30) };
    const limited = Result.getOrThrow(setLimits(transform, raised));
    expect(start(limited).manifest.limits).toEqual(raised);
  });

  it("refuses to start while a declared input has never been written, naming it", () => {
    const missing = startRun({
      id: runId,
      node: node("transform", "orders", "returns", "customers"),
      trigger: { _tag: "auto" },
      startedAt: at("12:00:00"),
      environment: start(node("generator")).manifest.environment,
      available,
    });
    expect(
      Result.getFailure(missing).pipe(Option.map(({ _tag, datasets }) => [_tag, datasets])),
    ).toEqual(Option.some(["InputsMissing", ["customers", "returns"]]));
  });
});

describe("finishing a run", () => {
  it("records what was read as the manifest had it, not as the workspace has it now", () => {
    const workspace = { ...available, params: new Map(available.params) };
    const run = start(node("transform", "orders"), workspace);
    workspace.params.set(param("n_rows"), 150);
    const result = outcome(run, succeeded(datasetsOutput(), reads(["orders"], ["n_rows"])));
    expect(result._tag === "succeeded" && [...result.reads.params]).toEqual([["n_rows", 120]]);
    expect(result._tag === "succeeded" && [...result.reads.datasets]).toEqual([
      ["orders", hash("a")],
    ]);
  });

  it("keeps only the code, environment and limits of the manifest once finished", () => {
    const finished = finish(start(node("transform", "orders")), succeeded(datasetsOutput()));
    expect(Object.keys(finished).toSorted()).toEqual([
      "_tag",
      "code",
      "environment",
      "finishedAt",
      "id",
      "kind",
      "limits",
      "node",
      "outcome",
      "startedAt",
      "trigger",
    ]);
  });

  it("fails a run that read a dataset it does not declare", () => {
    const run = start(node("transform", "orders"));
    const result = outcome(run, succeeded(datasetsOutput(), reads(["orders", "regions"])));
    expect(contractFailure(result)).toEqual(
      Option.some("read dataset `regions`, which is not a declared input"),
    );
  });

  it("fails a run that read a param or lib module the workspace does not have", () => {
    const run = start(node("transform", "orders"));
    expect(
      contractFailure(outcome(run, succeeded(datasetsOutput(), reads(["orders"], ["n_cols"])))),
    ).toEqual(Option.some("read param `n_cols`, which does not exist"));
    expect(
      contractFailure(
        outcome(run, succeeded(datasetsOutput(), reads(["orders"], [], ["io.helpers"]))),
      ),
    ).toEqual(Option.some("imported lib module `io.helpers`, which does not exist"));
  });

  it("keeps the reads it can resolve when a run breaks the contract", () => {
    const run = start(node("transform", "orders"));
    const result = outcome(run, succeeded(datasetsOutput(), reads(["orders", "regions"])));
    expect(result._tag === "failed" && [...result.reads.datasets.keys()]).toEqual(["orders"]);
  });

  it("holds each kind to its output: datasets from generators and transforms, a chart from charts", () => {
    expect(
      contractFailure(outcome(start(node("chart", "orders")), succeeded(datasetsOutput()))),
    ).toEqual(Option.some("a chart returns a chart, but this run wrote datasets"));
    expect(
      contractFailure(
        outcome(start(node("transform", "orders")), succeeded(chartOutput("orders"))),
      ),
    ).toEqual(Option.some("a transform writes datasets, but this run returned a chart"));
    expect(
      contractFailure(outcome(start(node("generator")), succeeded(datasetsOutput(), reads([])))),
    ).toEqual(Option.none());
  });

  it("fails a chart that shows a dataset it does not declare", () => {
    const run = start(node("chart", "orders"));
    expect(contractFailure(outcome(run, succeeded(chartOutput("regions"))))).toEqual(
      Option.some("the chart shows dataset `regions`, which is not a declared input"),
    );
  });

  it("fails a chart whose option is too large to hold no data", () => {
    const run = start(node("chart", "orders"));
    expect(contractFailure(outcome(run, succeeded(chartOutput("orders", 262_144))))).toEqual(
      Option.none(),
    );
    expect(contractFailure(outcome(run, succeeded(chartOutput("orders", 262_145))))).toEqual(
      Option.some(
        "the option is over 256 KiB, so it carries data: put the data in a dataset and show it by reference",
      ),
    );
  });

  it("stops a run that wrote a dataset over its size limit, even if it reported success", () => {
    const run = start(node("transform", "orders"));
    const result = outcome(run, succeeded(datasetsOutput(500_000_001)));
    expect(
      result._tag === "limit_exceeded" && [result.limit, [...result.reads.datasets.keys()]],
    ).toEqual(["dataset_size", ["orders"]]);
  });

  it("keeps the reads of a run whose script failed or hit a limit", () => {
    const run = start(node("transform", "orders"));
    const failed = outcome(run, {
      _tag: "failed",
      reads: reads(["orders"]),
      message: "KeyError: 'total'",
      log,
    });
    expect(failed._tag === "failed" && [failed.cause, [...failed.reads.datasets.keys()]]).toEqual([
      "script",
      ["orders"],
    ]);
    const limited = outcome(run, {
      _tag: "limit_exceeded",
      reads: reads(["orders"]),
      limit: "memory",
      log,
    });
    expect(limited._tag === "limit_exceeded" && [...limited.reads.datasets.keys()]).toEqual([
      "orders",
    ]);
  });

  it("refuses a second report for the same run", () => {
    const finished = finish(start(node("transform", "orders")), succeeded(datasetsOutput()));
    const again = finishRun(finished, succeeded(datasetsOutput()), at("12:00:30"));
    expect(Result.getFailure(again).pipe(Option.map(({ _tag }) => _tag))).toEqual(
      Option.some("RunAlreadyFinished"),
    );
  });
});

describe("cancelling a run", () => {
  it("records why a running run was cancelled", () => {
    const cancelled = cancelRun(start(node("transform", "orders")), "superseded", at("12:00:05"));
    expect(Result.map(cancelled, ({ outcome }) => outcome)).toEqual(
      Result.succeed({ _tag: "cancelled", reason: "superseded" }),
    );
  });

  it("refuses to cancel a run that already finished", () => {
    const finished = finish(start(node("transform", "orders")), succeeded(datasetsOutput()));
    expect(Result.isFailure(cancelRun(finished, "stopped", at("12:00:30")))).toBe(true);
  });
});

describe("run outputs", () => {
  it("require at least one dataset written, or one dataset and column shown", () => {
    const rejects = (output: typeof RunOutput.Encoded) =>
      Result.isFailure(Schema.decodeResult(RunOutput)(output));
    expect(rejects({ _tag: "datasets", written: new Map() })).toBe(true);
    expect(rejects({ _tag: "chart", option: { hash: hash("1"), size: 10 }, data: new Map() })).toBe(
      true,
    );
    expect(
      rejects({
        _tag: "chart",
        option: { hash: hash("1"), size: 10 },
        data: new Map([["orders", new Set()]]),
      }),
    ).toBe(true);
  });
});
