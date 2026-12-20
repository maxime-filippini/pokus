import { describe, expect, it } from "@effect/vitest";
import { Array, Option, Result, Schema } from "effect";
import {
  affectedBy,
  checkInputs,
  claimDatasets,
  createNode,
  DatasetName,
  downstreamOf,
  NodeKey,
  NodeName,
  removeNode,
  runnable,
  upstreamOf,
  type Graph,
  type Node,
  type NodeKind,
} from "../../src/index.ts";
import { hashOf } from "../support.ts";

const dataset = Schema.decodeUnknownSync(DatasetName);
const datasets = (...names: string[]) => new Set(names.map((name) => dataset(name)));
/** A stable key per node name, spelt in hex so it is a valid key. */
const keyOf = (name: string) =>
  Schema.decodeUnknownSync(NodeKey)(
    `n_${Buffer.from(name).toString("hex").padEnd(26, "0").slice(0, 26)}`,
  );

const node = (name: string, kind: NodeKind, ...inputs: string[]): Node =>
  Result.getOrThrow(
    createNode({
      key: keyOf(name),
      name: Schema.decodeUnknownSync(NodeName)(name),
      kind,
      inputs: datasets(...inputs),
      source: "pass",
      hash: hashOf("pass"),
    }),
  );

/**
 * gen ─▶ orders ─▶ clean ─▶ clean_orders ─▶ agg ─▶ by_region ─▶ chart
 *                    ▲
 *               feedback (declared by clean, written by nobody yet)
 * side ─▶ returns   (read by nobody)
 */
const nodes = [
  node("gen", "generator"),
  node("clean", "transform", "orders", "feedback"),
  node("agg", "transform", "clean_orders"),
  node("chart", "chart", "by_region"),
  node("side", "generator"),
];

const graph: Graph = {
  nodes: new Map(nodes.map((each) => [each.key, each])),
  writers: new Map([
    [dataset("orders"), keyOf("gen")],
    [dataset("clean_orders"), keyOf("clean")],
    [dataset("by_region"), keyOf("agg")],
    [dataset("returns"), keyOf("side")],
  ]),
};

const keys = (...names: string[]) => new Set(names.map(keyOf));
const named = (name: string) =>
  Option.getOrThrow(Array.findFirst(nodes, (each) => each.name === name));
const failure = <E>(result: Result.Result<unknown, E>) => Result.getFailure(result);

describe("walking the graph", () => {
  it("finds every node upstream and downstream, through the datasets between them", () => {
    expect(upstreamOf(graph, keyOf("agg"))).toEqual(keys("clean", "gen"));
    expect(downstreamOf(graph, keyOf("clean"))).toEqual(keys("agg", "chart"));
    expect(downstreamOf(graph, keyOf("side"))).toEqual(keys());
  });

  it("finds what a change affects: the changed nodes and everything downstream", () => {
    expect(affectedBy(graph, keys("agg", "side"))).toEqual(keys("agg", "chart", "side"));
  });
});

describe("declaring inputs", () => {
  it("accepts inputs that keep the graph acyclic, including datasets nobody writes yet", () => {
    expect(
      Result.isSuccess(checkInputs(graph, named("chart"), datasets("by_region", "returns"))),
    ).toBe(true);
    expect(Result.isSuccess(checkInputs(graph, named("agg"), datasets("not_yet")))).toBe(true);
  });

  it("refuses an input written downstream, showing the cycle it would close", () => {
    const cycle = failure(checkInputs(graph, named("clean"), datasets("orders", "by_region")));
    expect(Option.map(cycle, ({ _tag, cycle }) => [_tag, cycle])).toEqual(
      Option.some(["InputCycle", ["clean", "agg", "clean"]]),
    );
  });

  it("refuses an input the node writes itself", () => {
    const cycle = failure(checkInputs(graph, named("agg"), datasets("by_region")));
    expect(Option.map(cycle, ({ cycle }) => cycle)).toEqual(Option.some(["agg", "agg"]));
  });
});

describe("claiming datasets after a successful run", () => {
  it("claims datasets nobody writes, and keeps the ones the node already writes", () => {
    const writers = claimDatasets(graph, named("agg"), datasets("by_region", "by_month"));
    expect(
      Result.map(writers, (each) => [
        each.get(dataset("by_region")),
        each.get(dataset("by_month")),
      ]),
    ).toEqual(Result.succeed([keyOf("agg"), keyOf("agg")]));
  });

  it("releases the datasets the node stopped writing", () => {
    const writers = Result.getOrThrow(claimDatasets(graph, named("agg"), datasets("by_month")));
    expect(writers.has(dataset("by_region"))).toBe(false);
  });

  it("refuses a dataset another node writes, naming it", () => {
    const taken = failure(claimDatasets(graph, named("agg"), datasets("orders")));
    expect(
      Option.map(taken, (error) => (error._tag === "DatasetHasWriter" ? error.writer : "")),
    ).toEqual(Option.some("gen"));
  });

  it("refuses a write that closes a cycle through a node that reads it", () => {
    const cycle = failure(claimDatasets(graph, named("agg"), datasets("by_region", "feedback")));
    expect(Option.map(cycle, (error) => (error._tag === "InputCycle" ? error.cycle : []))).toEqual(
      Option.some(["agg", "clean", "agg"]),
    );
  });
});

describe("removing a node", () => {
  it("drops the datasets it wrote and names the nodes that read them", () => {
    const removed = removeNode(graph, keyOf("clean"));
    expect([removed.graph.writers.has(dataset("clean_orders")), removed.readers]).toEqual([
      false,
      [keyOf("agg")],
    ]);
    expect(removed.graph.nodes.has(keyOf("clean"))).toBe(false);
  });
});

describe("choosing what runs next", () => {
  it("runs waiting nodes whose upstream has nothing waiting or running, in name order", () => {
    const waiting = keys("clean", "agg", "chart", "side");
    expect(runnable(graph, waiting, keys())).toEqual([keyOf("clean"), keyOf("side")]);
    expect(runnable(graph, keys("agg", "chart"), keys("clean"))).toEqual([]);
    expect(runnable(graph, keys("chart"), keys())).toEqual([keyOf("chart")]);
  });
});
