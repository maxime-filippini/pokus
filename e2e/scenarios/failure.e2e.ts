import { expect } from "@effect/vitest";
import { Effect, Option } from "effect";
import { createNode, fakeSource, pipeline } from "../src/fake.ts";
import { scenarios } from "../src/scenarios.ts";
import { Suite, testWorkspace } from "../src/suite.ts";

scenarios("a failing node", (it) => {
  it.effect("settles, says why, keeps its log, and builds once it is fixed", () =>
    Effect.gen(function* () {
      const { pokus } = yield* Suite;
      const { params, command, node, settle } = yield* testWorkspace("failure");
      const writes = [{ dataset: "sales", columns: ["region", "amount"] }];
      const sales = yield* node(
        createNode("generator", "sales", [], {
          writes,
          outcome: { _tag: "fail", message: "no column named amuont" },
        }),
      );
      const byRegion = yield* node(pipeline.byRegion);
      expect((yield* settle).settled).toBe(true);

      const failed = yield* pokus.reads.node({ params: { ...params, node: sales } });
      const [run] = failed.runs;
      if (run === undefined) return expect.fail("the node never ran");
      expect(run.outcome).toMatchObject({ _tag: "failed", message: "no column named amuont" });
      const { log } = yield* pokus.reads.runLog({ params: { ...params, run: run.id } });
      expect(Option.getOrThrow(log).tail).not.toBe("");
      const waiting = yield* pokus.reads.node({ params: { ...params, node: byRegion } });
      expect(waiting.runs).toEqual([]);

      yield* command({
        _tag: "save_code",
        node: sales,
        edit: { baseRevision: failed.node.code.revision, source: fakeSource({ writes }) },
      });
      const { nodes } = yield* settle;
      const outcomes = nodes.map(({ latest }) => Option.getOrThrow(latest).outcome);
      expect(outcomes).toEqual(["succeeded", "succeeded"]);
    }),
  );
});
