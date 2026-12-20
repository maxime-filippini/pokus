import { Array, Option, Order, Result, Schema } from "effect";
import { DatasetName, NodeKey, NodeName } from "./names.ts";
import type { Node } from "./nodes.ts";

/**
 * Which node writes each dataset. A node claims a dataset with its first successful run that
 * writes it, and keeps it until it is deleted or a successful run no longer writes it.
 */
export const DatasetWriters = Schema.ReadonlyMap(DatasetName, NodeKey);
export type DatasetWriters = typeof DatasetWriters.Type;

/**
 * The workspace's nodes and who writes each dataset. A node depends on another when it
 * declares a dataset the other writes. The graph never has a cycle.
 */
export interface Graph {
  readonly nodes: ReadonlyMap<NodeKey, Node>;
  readonly writers: DatasetWriters;
}

/** The change would make a node depend on itself, through the nodes listed in order. */
export class InputCycle extends Schema.TaggedError<InputCycle>()("InputCycle", {
  node: NodeName,
  /** From the node, along the dependency, back to the node. */
  cycle: Schema.NonEmptyArray(NodeName),
}) {}

/** Another node already writes the dataset. A dataset has exactly one writer. */
export class DatasetHasWriter extends Schema.TaggedError<DatasetHasWriter>()("DatasetHasWriter", {
  dataset: DatasetName,
  writer: NodeName,
}) {}

/** The node that writes a dataset, if any. */
const writerOf = (graph: Graph, dataset: DatasetName): Option.Option<Node> =>
  Option.flatMap(Option.fromNullishOr(graph.writers.get(dataset)), (key) =>
    Option.fromNullishOr(graph.nodes.get(key)),
  );

const byName = (nodes: Iterable<Node>) =>
  Array.sort(
    [...new Set(nodes)],
    Order.mapInput(Order.String, (node: Node) => node.name),
  );

/** The nodes that read a dataset the given node writes, in name order. */
const childrenOf = (graph: Graph, key: NodeKey) =>
  byName(
    [...graph.nodes.values()].filter((node) =>
      [...node.inputs].some((dataset) => graph.writers.get(dataset) === key),
    ),
  );

/** The nodes that write a dataset the given node reads, in name order. */
const parentsOf = (graph: Graph, key: NodeKey) =>
  Option.match(Option.fromNullishOr(graph.nodes.get(key)), {
    onNone: () => [],
    onSome: (node) =>
      byName([...node.inputs].flatMap((dataset) => Option.toArray(writerOf(graph, dataset)))),
  });

/** Every node reachable from `start` by following `next`, not counting `start` itself. */
const reachable = (start: NodeKey, next: (key: NodeKey) => ReadonlyArray<Node>) => {
  const seen = new Set<NodeKey>();
  const queue = next(start).map((node) => node.key);
  for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
    if (seen.has(key)) continue;
    seen.add(key);
    queue.push(...next(key).map((node) => node.key));
  }
  seen.delete(start);
  return seen;
};

/**
 * The shortest path along dependencies from one node to another: the nodes after `from`, up
 * to and including `to`, or none. It is empty when `from` is `to`. Ties go to the node whose
 * name sorts first, so the path is always the same.
 */
const pathTo = (graph: Graph, from: NodeKey, to: NodeKey): Option.Option<Node[]> => {
  if (from === to) return Option.some([]);
  const previous = new Map<NodeKey, Node[]>([[from, []]]);
  const queue = [from];
  for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
    const path = previous.get(key) ?? [];
    for (const child of childrenOf(graph, key)) {
      if (previous.has(child.key)) continue;
      if (child.key === to) return Option.some([...path, child]);
      previous.set(child.key, [...path, child]);
      queue.push(child.key);
    }
  }
  return Option.none();
};

/** Every node the given node depends on, directly or not. */
export const upstreamOf = (graph: Graph, key: NodeKey): ReadonlySet<NodeKey> =>
  reachable(key, (each) => parentsOf(graph, each));

/** Every node that depends on the given node, directly or not. */
export const downstreamOf = (graph: Graph, key: NodeKey): ReadonlySet<NodeKey> =>
  reachable(key, (each) => childrenOf(graph, each));

/** The given nodes and every node downstream of them: what a change to them can affect. */
export const affectedBy = (graph: Graph, roots: ReadonlySet<NodeKey>): ReadonlySet<NodeKey> =>
  new Set([...roots].flatMap((root) => [root, ...downstreamOf(graph, root)]));

const cycleError = (node: Node, path: ReadonlyArray<Node>) =>
  new InputCycle({ node: node.name, cycle: [node.name, ...path.map((each) => each.name)] });

/**
 * Checks that a node may declare these inputs: none may be written by the node itself or by
 * a node downstream of it. A dataset nobody writes yet adds no dependency, so it is allowed.
 */
export const checkInputs = (
  graph: Graph,
  node: Node,
  inputs: ReadonlySet<DatasetName>,
): Result.Result<void, InputCycle> =>
  Option.match(
    Array.findFirst(
      byName([...inputs].flatMap((dataset) => Option.toArray(writerOf(graph, dataset)))),
      (writer) => pathTo(graph, node.key, writer.key),
    ),
    {
      onNone: () => Result.void,
      onSome: (path) => Result.fail(cycleError(node, [...path, node])),
    },
  );

/**
 * Records the datasets a node's successful run wrote. It claims the ones nobody writes,
 * keeps its own, and releases those it no longer writes. A dataset another node writes is
 * refused, and so is one read upstream of the node, which would close a cycle.
 */
export const claimDatasets = (
  graph: Graph,
  node: Node,
  written: ReadonlySet<DatasetName>,
): Result.Result<DatasetWriters, DatasetHasWriter | InputCycle> => {
  const names = Array.sort([...written], Order.String);
  const taken = Array.findFirst(names, (dataset) =>
    writerOf(graph, dataset).pipe(
      Option.filter((writer) => writer.key !== node.key),
      Option.map((writer) => new DatasetHasWriter({ dataset, writer: writer.name })),
    ),
  );
  if (Option.isSome(taken)) return Result.fail(taken.value);
  const writers = new Map(
    [...graph.writers].filter(([dataset, writer]) => writer !== node.key || written.has(dataset)),
  );
  for (const dataset of names) writers.set(dataset, node.key);
  const claimed: Graph = { nodes: graph.nodes, writers };
  const readers = byName(
    [...graph.nodes.values()].filter((reader) =>
      names.some((dataset) => reader.inputs.has(dataset)),
    ),
  );
  return Option.match(
    Array.findFirst(readers, (reader) =>
      Option.map(pathTo(claimed, reader.key, node.key), (path) => [reader, ...path]),
    ),
    {
      onNone: () => Result.succeed(writers),
      onSome: (path) => Result.fail(cycleError(node, path)),
    },
  );
};

/**
 * Removes a node. The datasets it wrote go with it, and the nodes that read them are named,
 * so they can be listed before the removal is confirmed.
 */
export const removeNode = (
  graph: Graph,
  key: NodeKey,
): { readonly graph: Graph; readonly readers: ReadonlyArray<NodeKey> } => ({
  graph: {
    nodes: new Map([...graph.nodes].filter(([each]) => each !== key)),
    writers: new Map([...graph.writers].filter(([, writer]) => writer !== key)),
  },
  readers: childrenOf(graph, key).map((reader) => reader.key),
});

/**
 * The waiting nodes that can start now, in name order: those with nothing upstream that is
 * still waiting or running. Calling it again as runs finish gives the order to run in.
 */
export const runnable = (
  graph: Graph,
  waiting: ReadonlySet<NodeKey>,
  running: ReadonlySet<NodeKey>,
): ReadonlyArray<NodeKey> =>
  byName(
    [...waiting]
      .filter(
        (key) =>
          !running.has(key) &&
          [...upstreamOf(graph, key)].every((each) => !waiting.has(each) && !running.has(each)),
      )
      .flatMap((key) => Option.toArray(Option.fromNullishOr(graph.nodes.get(key)))),
  ).map((node) => node.key);
