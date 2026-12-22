import { expect } from "@effect/vitest";
import { Effect, Option } from "effect";
import { datasetName, pipeline } from "../src/fake.ts";
import { scenarios } from "../src/scenarios.ts";
import { Suite, testWorkspace } from "../src/suite.ts";

scenarios("building a workspace", (it) => {
  it.effect("runs a generator and previews what it wrote", () =>
    Effect.gen(function* () {
      const { pokus } = yield* Suite;
      const { entry, params, command, node, settle } = yield* testWorkspace("generator");
      expect(entry).toMatchObject({ _tag: "live", createdBy: "automation" });

      yield* command(pipeline.param);
      const sales = yield* node(pipeline.sales);
      expect(yield* settle).toMatchObject({
        settled: true,
        nodes: [{ key: sales, latest: { value: { outcome: "succeeded" } } }],
      });

      const preview = yield* pokus.reads.preview({
        params: { ...params, name: datasetName("sales") },
      });
      expect(preview.writer).toBe(sales);
      expect(preview.table.columns.map(({ name }) => name)).toEqual(["region", "amount"]);
      expect(preview.table.rows.length).toBeGreaterThan(0);
    }),
  );

  it.effect("charts a transform, and serves the option and the data by hash", () =>
    Effect.gen(function* () {
      const { pokus } = yield* Suite;
      const { params, command, node, settle } = yield* testWorkspace("chart");
      yield* command(pipeline.param);
      const sales = yield* node(pipeline.sales);
      const byRegion = yield* node(pipeline.byRegion);
      const chart = yield* node(pipeline.chart);
      yield* settle;

      const { nodes } = yield* pokus.reads.graph({ params });
      const edges = nodes.map(({ key, inputs, writes }) => ({ key, inputs, writes }));
      expect(edges).toHaveLength(3);
      expect(edges).toEqual(
        expect.arrayContaining([
          { key: sales, inputs: [], writes: ["sales"] },
          { key: byRegion, inputs: ["sales"], writes: ["by_region"] },
          { key: chart, inputs: ["by_region"], writes: [] },
        ]),
      );

      const { view } = yield* pokus.reads.chart({ params: { ...params, node: chart } });
      const { option, data } = Option.getOrThrow(view);
      if (data._tag !== "ready") return expect.fail(`the chart's data is ${data._tag}`);
      expect([...data.payloads.keys()]).toEqual(["by_region"]);
      for (const { hash, size } of [
        option,
        ...[...data.payloads.values()].map(({ payload, size }) => ({ hash: payload, size })),
      ]) {
        const bytes = yield* pokus.reads.artifact({ params: { ...params, hash } });
        expect(bytes.byteLength).toBe(size);
      }
    }),
  );
});
