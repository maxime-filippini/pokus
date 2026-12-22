import { describe, expect, it } from "@effect/vitest";
import { Duration, Option, Result, Schema } from "effect";
import {
  ByteCount,
  DatasetName,
  declareInputs,
  createNode,
  defaultRunLimits,
  NodeKey,
  NodeName,
  renameNode,
  resetLimits,
  restoreNode,
  saveCode,
  setLimits,
  setRebuildPolicy,
  starterSource,
  type Node,
  type NodeKind,
} from "../../src/index.ts";
import { hashOf } from "../support.ts";

const key = Schema.decodeUnknownSync(NodeKey)("n_01jfq3w8x2v6k9m4p7r5t0yzab");
const nodeName = Schema.decodeUnknownSync(NodeName);
const datasets = (...names: string[]) =>
  new Set(names.map((name) => Schema.decodeUnknownSync(DatasetName)(name)));
const bytes = Schema.decodeUnknownSync(ByteCount);

const create = (kind: NodeKind, inputs: ReadonlySet<DatasetName>) =>
  createNode({
    key,
    name: nodeName("orders_gen"),
    kind,
    inputs,
    source: "pass",
    hash: hashOf("pass"),
  });

const created = (kind: NodeKind, inputs: ReadonlySet<DatasetName>): Node =>
  Result.getOrThrow(create(kind, inputs));

const failureTag = <E extends { readonly _tag: string }>(result: Result.Result<unknown, E>) =>
  Result.getFailure(result).pipe(Option.map((error) => error._tag));

describe("creating a node", () => {
  it("starts at code revision 1, rebuilding automatically, with default limits", () => {
    const node = created("generator", datasets());
    expect([node.code.revision, node.rebuild, node.limits]).toEqual([1, "auto", Option.none()]);
  });

  it("lets a generator read params only, never datasets", () => {
    expect(failureTag(create("generator", datasets("orders")))).toEqual(
      Option.some("NodeRejected"),
    );
  });

  it("requires a transform or a chart to declare at least one dataset", () => {
    expect(failureTag(create("transform", datasets()))).toEqual(Option.some("NodeRejected"));
    expect(failureTag(create("chart", datasets()))).toEqual(Option.some("NodeRejected"));
    expect(Result.isSuccess(create("chart", datasets("orders")))).toBe(true);
  });
});

describe("changing a node", () => {
  it("keeps its key when renamed", () => {
    const node = renameNode(created("generator", datasets()), nodeName("orders"));
    expect([node.key, node.name]).toEqual([key, "orders"]);
  });

  it("saves code written against the current revision", () => {
    const node = created("generator", datasets());
    const saved = saveCode(node, {
      baseRevision: node.code.revision,
      source: "print(1)",
      hash: hashOf("print(1)"),
    });
    expect(Result.map(saved, ({ code }) => code)).toEqual(
      Result.succeed({ revision: 2, source: "print(1)", hash: hashOf("print(1)") }),
    );
  });

  it("refuses code written against an older revision, saying which is current", () => {
    const node = created("generator", datasets());
    const once = Result.getOrThrow(
      saveCode(node, { baseRevision: node.code.revision, source: "a", hash: hashOf("a") }),
    );
    const stale = saveCode(once, {
      baseRevision: node.code.revision,
      source: "b",
      hash: hashOf("b"),
    });
    expect(
      Result.getFailure(stale).pipe(
        Option.map((error) =>
          error._tag === "CodeChangedSince" ? [error.baseRevision, error.currentRevision] : [],
        ),
      ),
    ).toEqual(Option.some([1, 2]));
  });

  it("treats saving unchanged code as nothing to save, even from an older revision", () => {
    const node = created("generator", datasets());
    const once = Result.getOrThrow(
      saveCode(node, { baseRevision: node.code.revision, source: "a", hash: hashOf("a") }),
    );
    expect(
      saveCode(once, { baseRevision: once.code.revision, source: "a", hash: hashOf("a") }),
    ).toEqual(Result.succeed(once));
    expect(
      saveCode(once, { baseRevision: node.code.revision, source: "a", hash: hashOf("a") }),
    ).toEqual(Result.succeed(once));
  });

  it("refuses source over 256 KiB", () => {
    const node = created("generator", datasets());
    const huge = saveCode(node, {
      baseRevision: node.code.revision,
      source: "#".repeat(262_145),
      hash: hashOf("#"),
    });
    expect(failureTag(huge)).toEqual(Option.some("NodeRejected"));
  });

  it("restores earlier code at a new revision, so a draft of the replaced code can't save", () => {
    const node = created("generator", datasets());
    const later = Result.getOrThrow(
      saveCode(renameNode(node, nodeName("orders")), {
        baseRevision: node.code.revision,
        source: "a",
        hash: hashOf("a"),
      }),
    );
    const restored = restoreNode(later, node);
    expect([restored.name, restored.code]).toEqual([
      "orders_gen",
      { revision: 3, source: "pass", hash: hashOf("pass") },
    ]);
    expect(
      Result.isFailure(
        saveCode(restored, { baseRevision: later.code.revision, source: "b", hash: hashOf("b") }),
      ),
    ).toBe(true);
  });

  it("keeps the current revision when the restored code is the same", () => {
    const node = created("generator", datasets());
    expect(restoreNode(renameNode(node, nodeName("orders")), node)).toEqual(node);
  });

  it("keeps the kind's input rule when inputs change", () => {
    const node = created("transform", datasets("orders"));
    expect(Result.isSuccess(declareInputs(node, datasets("orders", "regions")))).toBe(true);
    expect(failureTag(declareInputs(node, datasets()))).toEqual(Option.some("NodeRejected"));
  });
});

describe("run limits", () => {
  const raised = { ...defaultRunLimits, timeout: Duration.minutes(30) };

  it("switches a node to manual rebuilds when its limits are set", () => {
    const node = Result.getOrThrow(setLimits(created("generator", datasets()), raised));
    expect([node.rebuild, node.limits]).toEqual(["manual", Option.some(raised)]);
  });

  it("lets a node with raised limits go back to automatic rebuilds", () => {
    const node = Result.getOrThrow(setLimits(created("generator", datasets()), raised));
    expect(setRebuildPolicy(node, "auto").rebuild).toBe("auto");
  });

  it("keeps the rebuild policy when limits go back to the defaults", () => {
    const node = Result.getOrThrow(setLimits(created("generator", datasets()), raised));
    expect([resetLimits(node).rebuild, resetLimits(node).limits]).toEqual([
      "manual",
      Option.none(),
    ]);
  });

  it("refuses limits above the ceilings or at zero", () => {
    const node = created("generator", datasets());
    const tooLong = { ...defaultRunLimits, timeout: Duration.minutes(61) };
    const tooMuch = { ...defaultRunLimits, memory: bytes(8 * 1024 ** 3 + 1) };
    const nothing = { ...defaultRunLimits, datasetSize: bytes(0) };
    for (const limits of [tooLong, tooMuch, nothing])
      expect(failureTag(setLimits(node, limits))).toEqual(Option.some("NodeRejected"));
  });
});

describe("starter source", () => {
  it("gives a generator a seeded rng and a write named after the node", () => {
    const source = starterSource("generator", nodeName("orders_gen"), datasets());
    expect(source).toContain("rng = pk.rng()");
    expect(source).toContain('pk.write(df, "orders_gen")');
  });

  it("reads each declared dataset in name order", () => {
    const source = starterSource("transform", nodeName("joined"), datasets("regions", "orders"));
    expect(source.indexOf('orders = pk.read("orders")')).toBeGreaterThan(-1);
    expect(source.indexOf('orders = pk.read("orders")')).toBeLessThan(
      source.indexOf('regions = pk.read("regions")'),
    );
    expect(source).toContain('pk.write(df, "joined")');
  });

  it("ends a chart with its option and the columns it shows, never rows", () => {
    const source = starterSource("chart", nodeName("by_region"), datasets("regions", "orders"));
    expect(source).toContain('"dataset": {"id": "orders"}');
    expect(source).toContain('pk.chart(option, data={"orders": orders.columns})');
    expect(source).not.toContain("to_dicts");
    expect(source).not.toContain("pk.write");
  });

  it("renames a variable whose dataset name is a Python keyword", () => {
    const source = starterSource("chart", nodeName("by_class"), datasets("class"));
    expect(source).toContain('class_ = pk.read("class")');
    expect(source).toContain('data={"class": class_.columns}');
  });
});
