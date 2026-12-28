import { describe, expect, it } from "@effect/vitest";
import {
  DatasetName,
  datasetsNow,
  latestUndoable,
  NodeName,
  ParamName,
  runsOf,
  type FinishedRun,
  type NodeKey,
  type ParamKey,
  type Workspace,
} from "@pokus/domain";
import { Duration, Effect, Fiber, Option, Result, Schema } from "effect";
import { fakeSource, isSettled, memoryStorage, type EditOutcome } from "../src/index.ts";
import { newWorkspace, open, runTime, seed, you, type Opened } from "./support.ts";

const dataset = Schema.decodeUnknownSync(DatasetName);
const nodeName = Schema.decodeUnknownSync(NodeName);
const paramName = Schema.decodeUnknownSync(ParamName);

const nodeKey = (outcome: EditOutcome): NodeKey =>
  Option.getOrThrow(
    Option.flatMap(outcome.created, (created) =>
      created._tag === "node" ? Option.some(created.key) : Option.none(),
    ),
  );

const paramKey = (outcome: EditOutcome): ParamKey =>
  Option.getOrThrow(
    Option.flatMap(outcome.created, (created) =>
      created._tag === "param" ? Option.some(created.key) : Option.none(),
    ),
  );

const node = (name: string, kind: "generator" | "transform", source: string, ...inputs: string[]) =>
  ({
    _tag: "create_node",
    name: nodeName(name),
    kind,
    inputs: new Set(inputs.map((each) => dataset(each))),
    source: Option.some(source),
  }) as const;

/** A generator writing `sales` from param `n_rows`, and a transform summarising it. */
const salesPipeline = (opened: Opened) =>
  Effect.gen(function* () {
    const { session } = opened;
    const rows = paramKey(
      yield* session.edit(you, {
        _tag: "create_param",
        name: paramName("n_rows"),
        setting: { _tag: "int", min: 1, max: 1_000, step: 1, value: 100 },
      }),
    );
    const sales = nodeKey(
      yield* session.edit(
        you,
        node(
          "sales",
          "generator",
          fakeSource({
            writes: [{ dataset: "sales", columns: ["region", "amount"] }],
            params: ["n_rows"],
          }),
        ),
      ),
    );
    const summary = nodeKey(
      yield* session.edit(
        you,
        node("summary", "transform", fakeSource({ writes: [{ dataset: "summary" }] }), "sales"),
      ),
    );
    return { rows, sales, summary };
  });

const outcomes = (workspace: Workspace, key: NodeKey) =>
  runsOf(workspace, key).map((run: FinishedRun) =>
    run.outcome._tag === "cancelled" ? `cancelled:${run.outcome.reason}` : run.outcome._tag,
  );

const freshness = (opened: Opened, key: NodeKey) =>
  Effect.map(opened.session.node(key), (state) => state.freshness._tag);

describe("WorkspaceSession", () => {
  it.effect("runs a new generator and transform until both are fresh", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        const { sales, summary } = yield* salesPipeline(opened);

        // The generator starts at once; the transform waits for the dataset it reads.
        const started = yield* opened.session.pending;
        expect(started.running).toHaveLength(1);

        const pending = yield* opened.settle;
        expect(pending).toEqual({ running: [], ready: [], turn: Option.none(), projections: 0 });
        expect(yield* freshness(opened, sales)).toBe("fresh");
        expect(yield* freshness(opened, summary)).toBe("fresh");

        const workspace = yield* opened.session.current;
        expect(outcomes(workspace, sales)).toEqual(["succeeded"]);
        expect(outcomes(workspace, summary)).toEqual(["succeeded"]);
        expect([...datasetsNow(workspace).keys()].sort()).toEqual(["sales", "summary"]);
        expect((yield* opened.session.node(sales)).readers).toEqual([summary]);
      }),
    ),
  );

  it.effect("supersedes the run in flight when a param it read changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        const { rows, sales, summary } = yield* salesPipeline(opened);
        yield* opened.settle;

        yield* opened.session.edit(you, { _tag: "set_param", param: rows, value: 200 });
        const first = (yield* opened.session.pending).running;
        expect(first).toHaveLength(1);

        // Changed again before the run reported: that run can no longer be right.
        yield* opened.advance(Duration.millis(500));
        yield* opened.session.edit(you, { _tag: "set_param", param: rows, value: 300 });
        const second = (yield* opened.session.pending).running;
        expect(second).toHaveLength(1);
        expect(second).not.toEqual(first);

        yield* opened.settle;
        const workspace = yield* opened.session.current;
        expect(outcomes(workspace, sales)).toEqual([
          "succeeded",
          "cancelled:superseded",
          "succeeded",
        ]);
        const latest = Option.getOrThrow(Option.fromNullishOr(runsOf(workspace, sales).at(-1)));
        expect(
          latest.outcome._tag === "succeeded" &&
            latest.outcome.reads.params.get(paramName("n_rows")),
        ).toBe(300);
        // The superseded run never reported: its runner was interrupted.
        expect(yield* opened.interrupted).toEqual(first);
        expect(yield* freshness(opened, summary)).toBe("fresh");
      }),
    ),
  );

  it.effect("reuses the earlier dataset on undo, without running anything", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        const { rows, sales, summary } = yield* salesPipeline(opened);
        yield* opened.settle;
        const before = datasetsNow(yield* opened.session.current);

        yield* opened.session.edit(you, { _tag: "set_param", param: rows, value: 200 });
        yield* opened.settle;
        const changed = datasetsNow(yield* opened.session.current);
        expect(changed.get(dataset("sales"))?.hash).not.toBe(before.get(dataset("sales"))?.hash);
        const runs = (yield* opened.session.current).runs;

        const unit = Option.getOrThrow(latestUndoable((yield* opened.session.current).history));
        yield* opened.session.undo(unit, "owner");

        // No clock moved: both nodes are fresh again from earlier runs.
        const workspace = yield* opened.session.current;
        expect(workspace.inFlight.size).toBe(0);
        expect(yield* freshness(opened, sales)).toBe("fresh");
        expect(yield* freshness(opened, summary)).toBe("fresh");
        expect(datasetsNow(workspace)).toEqual(before);
        const ids = (runsOf: ReadonlyMap<NodeKey, ReadonlyArray<FinishedRun>>) =>
          new Set([...runsOf.values()].flat().map((run) => run.id));
        expect(ids(workspace.runs)).toEqual(ids(runs));
      }),
    ),
  );

  it.effect(
    "ends a run that never reports as lost after its deadline, and holds back after two",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* newWorkspace();
          const silent = nodeKey(
            yield* opened.session.edit(
              you,
              node("silent", "generator", fakeSource({ outcome: { _tag: "hang" } })),
            ),
          );
          expect((yield* opened.session.pending).running).toHaveLength(1);

          // The default timeout is 5 minutes, and a lost run gets 1 more to report.
          yield* opened.advance(Duration.minutes(5));
          expect((yield* opened.session.pending).running).toHaveLength(1);
          yield* opened.advance(Duration.minutes(1));
          expect(outcomes(yield* opened.session.current, silent)).toEqual(["cancelled:lost"]);

          // Lost once, it starts again by itself. Lost twice, it waits for you.
          expect((yield* opened.session.pending).running).toHaveLength(1);
          yield* opened.advance(Duration.minutes(6));
          expect(outcomes(yield* opened.session.current, silent)).toEqual([
            "cancelled:lost",
            "cancelled:lost",
          ]);
          expect(yield* opened.session.pending).toEqual({
            running: [],
            ready: [],
            turn: Option.none(),
            projections: 0,
          });

          yield* opened.session.requestRun(silent);
          expect((yield* opened.session.pending).running).toHaveLength(1);
        }),
      ),
  );

  it.effect("holds a node you stopped until you ask for a run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        const slow = nodeKey(
          yield* opened.session.edit(
            you,
            node("slow", "generator", fakeSource({ writes: [{ dataset: "slow" }], delay: 60_000 })),
          ),
        );
        const [running] = (yield* opened.session.pending).running;
        yield* opened.session.stopRun(Option.getOrThrow(Option.fromNullishOr(running)));
        yield* opened.settle;
        expect(outcomes(yield* opened.session.current, slow)).toEqual(["cancelled:stopped"]);

        yield* opened.session.requestRun(slow);
        yield* opened.advance(Duration.minutes(1));
        yield* opened.settle;
        expect(outcomes(yield* opened.session.current, slow)).toEqual([
          "cancelled:stopped",
          "succeeded",
        ]);
      }),
    ),
  );

  const salesChart = (opened: Opened, columns: readonly [string, ...string[]]) =>
    Effect.map(
      opened.session.edit(you, {
        _tag: "create_node",
        name: nodeName("sales_chart"),
        kind: "chart",
        inputs: new Set([dataset("sales")]),
        source: Option.some(fakeSource({ charts: [{ dataset: "sales", columns }] })),
      }),
      nodeKey,
    );

  it.effect("projects a dataset for as long as the script that wrote it ran", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        const sales = { writes: [{ dataset: "sales", columns: ["region"] }], delay: 10 } as const;
        yield* opened.session.edit(you, node("sales", "generator", fakeSource(sales)));
        yield* opened.advance("10 millis");
        yield* salesChart(opened, ["region"]);
        yield* opened.advance(runTime);
        expect((yield* opened.session.pending).projections).toBe(1);
        yield* opened.advance("10 millis");
        expect(isSettled(yield* opened.session.pending)).toBe(true);
      }),
    ),
  );

  it.effect("projects the payloads a chart shows", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        yield* salesPipeline(opened);
        const chart = yield* salesChart(opened, ["region", "amount"]);
        yield* opened.settle;
        const view = Option.getOrThrow(yield* opened.session.chart(chart));
        expect(view.data._tag).toBe("ready");
      }),
    ),
  );

  it.effect("reports a column the dataset does not have as missing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        yield* salesPipeline(opened);
        const chart = yield* salesChart(opened, ["region", "profit"]);
        yield* opened.settle;
        const view = Option.getOrThrow(yield* opened.session.chart(chart));
        expect(view.data).toMatchObject({ _tag: "column_missing", columns: ["profit"] });
      }),
    ),
  );

  it.effect("rebuilds the same workspace from its log when it opens again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        const { rows } = yield* salesPipeline(opened);
        yield* opened.settle;
        yield* opened.session.edit(you, { _tag: "set_param", param: rows, value: 200 });
        yield* opened.settle;
        const live = yield* opened.session.current;

        const reopened = yield* open(opened.storage, opened.session.id);
        expect(yield* reopened.session.current).toEqual(live);
      }),
    ),
  );

  it.effect("waits until the workspace settles, or answers with what is pending", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        yield* salesPipeline(opened);

        const early = yield* opened.session.awaitSettled(Duration.zero);
        expect(Result.isFailure(early)).toBe(true);

        const waiting = yield* Effect.forkChild(opened.session.awaitSettled(Duration.seconds(10)));
        yield* opened.settle;
        const settled = yield* Fiber.join(waiting);
        expect(Result.isSuccess(settled)).toBe(true);
      }),
    ),
  );

  it.effect("refuses to create a workspace twice, and to edit one never created", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* newWorkspace();
        const again = yield* Effect.flip(opened.session.create(seed, "manual"));
        expect(again._tag).toBe("WorkspaceAlreadyCreated");

        const storage = yield* memoryStorage;
        const never = yield* open(storage, opened.session.id);
        const refused = yield* Effect.flip(never.session.edit(you, node("x", "generator", "")));
        expect(refused._tag).toBe("WorkspaceNotCreated");
      }),
    ),
  );
});
