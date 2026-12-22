import { expect } from "@effect/vitest";
import { newKey, writing } from "@pokus/cli";
import { Effect, Option } from "effect";
import { datasetName, pipeline } from "../src/fake.ts";
import { scenarios } from "../src/scenarios.ts";
import { Suite, testWorkspace } from "../src/suite.ts";

scenarios("history", (it) => {
  it.effect("undoes, redoes and reverts a param, reusing the runs made before", () =>
    Effect.gen(function* () {
      const { pokus } = yield* Suite;
      const { params, command, node, settle } = yield* testWorkspace("history");
      const { created, seq: atFirst } = yield* command(pipeline.param);
      const made = Option.getOrThrow(created);
      if (made._tag !== "param") return expect.fail("not a param");
      const sales = yield* node(pipeline.sales);
      yield* settle;

      const state = Effect.gen(function* () {
        yield* settle;
        const { version } = yield* pokus.reads.preview({
          params: { ...params, name: datasetName("sales") },
        });
        const { runs, freshness } = yield* pokus.reads.node({ params: { ...params, node: sales } });
        expect(freshness._tag).toBe("fresh");
        // A reused run is listed again, so runs are told apart by their id.
        return { version: version.hash, runs: new Set(runs.map(({ id }) => id)).size };
      });

      const before = yield* state;
      expect(before.runs).toBe(1);
      yield* command({ _tag: "set_param", param: made.key, value: 200 });
      const after = yield* state;
      expect(after.version).not.toBe(before.version);
      expect(after.runs).toBe(2);

      const payload = { unit: Option.none() };
      yield* writing(yield* newKey, (headers) => pokus.edits.undo({ params, headers, payload }));
      expect(yield* state).toEqual({ version: before.version, runs: 2 });

      yield* writing(yield* newKey, (headers) => pokus.edits.redo({ params, headers }));
      expect(yield* state).toEqual({ version: after.version, runs: 2 });

      // Back to just after the node was made: the param has its first value again.
      const seq = Option.getOrThrow(atFirst);
      const history = yield* pokus.reads.history({
        params,
        query: {
          node: Option.none(),
          actor: Option.none(),
          turn: Option.none(),
          cursor: Option.none(),
          limit: Option.none(),
        },
      });
      const nodeMade = history.items.findLast((entry) => entry.seq > seq);
      if (nodeMade === undefined) return expect.fail("the node's creation is not in the history");
      yield* writing(yield* newKey, (headers) =>
        pokus.edits.revert({ params, headers, payload: { seq: nodeMade.seq } }),
      );
      expect(yield* state).toEqual({ version: before.version, runs: 2 });

      const kinds = yield* Effect.map(
        pokus.reads.history({
          params,
          query: {
            node: Option.none(),
            actor: Option.none(),
            turn: Option.none(),
            cursor: Option.none(),
            limit: Option.none(),
          },
        }),
        ({ items }) => items.map(({ kind, by }) => `${kind} by ${by}`),
      );
      expect(kinds).toEqual([
        "revert by automation",
        "redo by automation",
        "undo by automation",
        "edit by automation",
        "edit by automation",
        "edit by automation",
      ]);
    }),
  );
});
