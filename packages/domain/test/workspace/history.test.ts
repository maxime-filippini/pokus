import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option, Result, Schema } from "effect";
import {
  ContentHash,
  createLibModule,
  createNode,
  LibModulePath,
  emptyHistory,
  EventSeq,
  latestUndoable,
  NodeKey,
  NodeName,
  Param,
  recordEdit,
  redo,
  replay,
  revertTo,
  saveCode,
  TurnId,
  undo,
  type Actor,
  type Dependencies,
  type History,
  type Node,
  type Recorded,
  type Update,
} from "../../src/index.ts";
import { hashOf } from "../support.ts";

const at = DateTime.makeUnsafe("2026-12-20T10:00:00Z");
const hex = (text: string) => Buffer.from(text).toString("hex").padEnd(26, "0").slice(0, 26);
const seq = Schema.decodeUnknownSync(EventSeq);

const you: Actor = { _tag: "user", by: "owner" };
const turn = (name: string) => Schema.decodeUnknownSync(TurnId)(`t_${hex(name)}`);
const agent = (name: string): Actor => ({ _tag: "agent", turn: turn(name) });

const param = (name: string, value: number): Param =>
  Schema.decodeUnknownSync(Param)({
    key: `p_${hex(name)}`,
    name,
    setting: { _tag: "int", min: 0, max: 1000, step: 1, value },
  });
const node = (name: string): Node =>
  Result.getOrThrow(
    createNode({
      key: Schema.decodeUnknownSync(NodeKey)(`n_${hex(name)}`),
      name: Schema.decodeUnknownSync(NodeName)(name),
      kind: "generator",
      inputs: new Set(),
      source: "pass",
      hash: hashOf("pass"),
    }),
  );

const setParam = (name: string, value: number): Update => {
  const { key } = param(name, value);
  return { _tag: "param", key, after: Option.some(param(name, value)) };
};
const putNode = (value: Node): Update => ({
  _tag: "node",
  key: value.key,
  after: Option.some(value),
});
const deleteNode = (value: Node): Update => ({
  _tag: "node",
  key: value.key,
  after: Option.none(),
});

const locked = (digit: string): Dependencies => ({
  packages: new Map(),
  pyproject: Schema.decodeUnknownSync(ContentHash)(digit.repeat(64)),
  lockfile: Schema.decodeUnknownSync(ContentHash)(digit.repeat(64)),
});
const stats = Result.getOrThrow(
  createLibModule(
    Schema.decodeUnknownSync(LibModulePath)("stats"),
    "def f(): pass",
    hashOf("def f(): pass"),
  ),
);

/** A workspace with `n_rows` at 100, `orders_gen` at code revision 1, and no lib modules. */
const start = emptyHistory({
  nodes: new Map([[node("orders_gen").key, node("orders_gen")]]),
  params: new Map([[param("n_rows", 100).key, param("n_rows", 100)]]),
  lib: new Map(),
  dependencies: locked("a"),
});

const edit = (history: History, actor: Actor, ...updates: Update[]): History =>
  Option.getOrThrow(recordEdit(history, { at, actor, updates })).history;
const undone = (result: Result.Result<Recorded, unknown>) => Result.getOrThrow(result).history;
const rows = (history: History) =>
  Option.fromNullishOr(history.contents.params.get(param("n_rows", 0).key)).pipe(
    Option.map((each) => each.setting.value),
  );
const nodeIn = (history: History, name: string) =>
  Option.fromNullishOr(history.contents.nodes.get(node(name).key));

describe("recording edits", () => {
  it("applies an edit and logs the change with its before and after", () => {
    const { history, event } = Option.getOrThrow(
      recordEdit(start, { at, actor: you, updates: [setParam("n_rows", 150)] }),
    );
    expect(rows(history)).toEqual(Option.some(150));
    expect(event).toMatchObject({ _tag: "edit", seq: 1, actor: you });
    expect(event.changes.map((change) => [change.before, change.after])).toEqual([
      [Option.some(param("n_rows", 100)), Option.some(param("n_rows", 150))],
    ]);
  });

  it("records nothing for an edit that changes nothing", () => {
    expect(recordEdit(start, { at, actor: you, updates: [setParam("n_rows", 100)] })).toEqual(
      Option.none(),
    );
  });
});

describe("undo and redo", () => {
  it("undoes your edits one at a time, and redoes them", () => {
    const edited = edit(edit(start, you, setParam("n_rows", 150)), you, setParam("n_rows", 200));
    const once = undone(undo(edited, Option.getOrThrow(latestUndoable(edited)), at, "owner"));
    const twice = undone(undo(once, Option.getOrThrow(latestUndoable(once)), at, "owner"));
    expect([rows(once), rows(twice)]).toEqual([Option.some(150), Option.some(100)]);
    expect(rows(undone(redo(twice, at, "owner")))).toEqual(Option.some(150));
    expect(twice.events.map((event) => event._tag)).toEqual(["edit", "edit", "undo", "undo"]);
  });

  it("undoes an agent turn as one unit", () => {
    const edited = edit(
      edit(start, agent("a"), setParam("n_rows", 150), putNode(node("returns_gen"))),
      agent("a"),
      setParam("n_rows", 300),
    );
    expect(latestUndoable(edited)).toEqual(Option.some({ _tag: "turn", turn: turn("a") }));
    const reverted = undone(undo(edited, { _tag: "turn", turn: turn("a") }, at, "owner"));
    expect([rows(reverted), nodeIn(reverted, "returns_gen")]).toEqual([
      Option.some(100),
      Option.none(),
    ]);
  });

  it("undoes an earlier turn when nothing since touched what it changed", () => {
    const edited = edit(
      edit(start, agent("a"), putNode(node("returns_gen"))),
      you,
      setParam("n_rows", 150),
    );
    const reverted = undone(undo(edited, { _tag: "turn", turn: turn("a") }, at, "owner"));
    expect([nodeIn(reverted, "returns_gen"), rows(reverted)]).toEqual([
      Option.none(),
      Option.some(150),
    ]);
  });

  it("refuses to undo a turn whose changes you changed since, naming them", () => {
    const edited = edit(
      edit(start, agent("a"), setParam("n_rows", 150)),
      you,
      setParam("n_rows", 200),
    );
    const refused = undo(edited, { _tag: "turn", turn: turn("a") }, at, "owner");
    expect(Result.getFailure(refused)).toEqual(
      Option.some(
        expect.objectContaining({
          _tag: "ChangedSince",
          changed: [{ _tag: "param", name: "n_rows" }],
        }),
      ),
    );
  });

  it("refuses to undo what was already undone", () => {
    const edited = edit(start, agent("a"), setParam("n_rows", 150));
    const once = undone(undo(edited, { _tag: "turn", turn: turn("a") }, at, "owner"));
    const again = undo(once, { _tag: "turn", turn: turn("a") }, at, "owner");
    expect(Result.getFailure(again).pipe(Option.map((error) => error._tag))).toEqual(
      Option.some("NotUndoable"),
    );
  });

  it("clears redo on any new edit", () => {
    const edited = edit(start, you, setParam("n_rows", 150));
    const reverted = undone(undo(edited, Option.getOrThrow(latestUndoable(edited)), at, "owner"));
    const redone = redo(edit(reverted, you, setParam("n_rows", 120)), at, "owner");
    expect(Result.getFailure(redone).pipe(Option.map((error) => error._tag))).toEqual(
      Option.some("NothingToRedo"),
    );
  });

  it("restores deleted nodes and removes created ones", () => {
    const deleted = edit(start, you, deleteNode(node("orders_gen")));
    const restored = undone(undo(deleted, Option.getOrThrow(latestUndoable(deleted)), at, "owner"));
    expect(nodeIn(restored, "orders_gen")).toEqual(Option.some(node("orders_gen")));
  });

  it("undoes a dependency change and a new lib module together", () => {
    const edited = edit(
      start,
      agent("a"),
      { _tag: "dependencies", after: locked("b") },
      { _tag: "lib", path: stats.path, after: Option.some(stats) },
    );
    const reverted = undone(undo(edited, { _tag: "turn", turn: turn("a") }, at, "owner"));
    expect([reverted.contents.dependencies, reverted.contents.lib.size]).toEqual([locked("a"), 0]);
  });

  it("gives restored code a new revision", () => {
    const original = node("orders_gen");
    const saved = Result.getOrThrow(
      saveCode(original, {
        baseRevision: original.code.revision,
        source: "print(1)",
        hash: hashOf("print(1)"),
      }),
    );
    const edited = edit(start, you, putNode(saved));
    const restored = undone(undo(edited, Option.getOrThrow(latestUndoable(edited)), at, "owner"));
    expect(Option.map(nodeIn(restored, "orders_gen"), (each) => each.code)).toEqual(
      Option.some({ revision: 3, source: "pass", hash: hashOf("pass") }),
    );
  });
});

describe("revert to here", () => {
  const edited = edit(
    edit(edit(start, you, setParam("n_rows", 150)), agent("a"), putNode(node("returns_gen"))),
    you,
    setParam("n_rows", 300),
  );

  it("takes everything back to just after the event, as one step you can undo", () => {
    const { history, event } = Result.getOrThrow(revertTo(edited, seq(1), at, "owner"));
    expect([rows(history), nodeIn(history, "returns_gen")]).toEqual([
      Option.some(150),
      Option.none(),
    ]);
    expect(event).toMatchObject({ _tag: "revert", seq: 4, to: 1 });
    const back = undone(undo(history, Option.getOrThrow(latestUndoable(history)), at, "owner"));
    expect([rows(back), Option.isSome(nodeIn(back, "returns_gen"))]).toEqual([
      Option.some(300),
      true,
    ]);
  });

  it("refuses an event that isn't in the log, or a revert that changes nothing", () => {
    const tagOf = (result: Result.Result<Recorded, { readonly _tag: string }>) =>
      Result.getFailure(result).pipe(Option.map((error) => error._tag));
    expect(tagOf(revertTo(edited, seq(9), at, "owner"))).toEqual(Option.some("EventNotFound"));
    expect(tagOf(revertTo(edited, seq(3), at, "owner"))).toEqual(Option.some("NothingToRevert"));
  });
});

describe("replay", () => {
  it("rebuilds the same contents, undo and redo from the log alone", () => {
    const edited = edit(
      edit(edit(start, you, setParam("n_rows", 150)), agent("a"), putNode(node("returns_gen"))),
      you,
      deleteNode(node("orders_gen")),
    );
    const live = undone(
      undo(
        undone(revertTo(edited, seq(1), at, "owner")),
        { _tag: "event", seq: seq(1) },
        at,
        "owner",
      ),
    );
    expect(replay(start.contents, live.events)).toEqual(live);
  });
});
