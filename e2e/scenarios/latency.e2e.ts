import { expect } from "@effect/vitest";
import { Clock, Console, Effect, Option } from "effect";
import type { ParamKey } from "@pokus/contracts";
import { pipeline } from "../src/fake.ts";
import { scenarios } from "../src/scenarios.ts";
import { Suite, testWorkspace } from "../src/suite.ts";

/** From the README: a param change reaches a downstream chart within this, with a warm runner. */
const targetMillis = 500;

scenarios("latency", (it) => {
  // The fake runner takes 10 ms per node, so this measures pokus's own overhead: the edit, the
  // scheduling of two runs downstream, storage, and the three requests. It says nothing about Python.
  it.effect("a param change reaches the downstream chart within 500 ms, on a warm runner", () =>
    Effect.gen(function* () {
      const { pokus } = yield* Suite;
      const { params, command, node, settle } = yield* testWorkspace("latency");
      const { created } = yield* command(pipeline.param);
      const made = Option.getOrThrow(created);
      const param: ParamKey = made._tag === "param" ? made.key : yield* Effect.die("not a param");
      yield* node(pipeline.sales);
      yield* node(pipeline.byRegion);
      const chart = yield* node(pipeline.chart);

      /** Sets the param, waits, and reads which payload the chart draws. */
      const change = Effect.fn("change")(function* (value: number) {
        const started = yield* Clock.currentTimeMillis;
        yield* command({ _tag: "set_param", param, value });
        yield* settle;
        const { view } = yield* pokus.reads.chart({ params: { ...params, node: chart } });
        const taken = (yield* Clock.currentTimeMillis) - started;
        const { data } = Option.getOrThrow(view);
        if (data._tag !== "ready") return expect.fail(`the chart's data is ${data._tag}`);
        return { taken, payloads: [...data.payloads.values()].map(({ payload }) => payload) };
      });

      const warmUp = yield* change(200);
      const seen = new Set(warmUp.payloads);
      const measured: Array<number> = [];
      for (const value of [300, 400, 500, 600, 700]) {
        const { taken, payloads } = yield* change(value);
        // Each change must have reached the chart: its data is one never seen before.
        for (const payload of payloads) expect(seen.has(payload)).toBe(false);
        for (const payload of payloads) seen.add(payload);
        measured.push(taken);
      }
      yield* Console.log(`param change to chart: ${measured.join(", ")} ms`);
      for (const taken of measured) expect(taken).toBeLessThan(targetMillis);
    }),
  );
});
