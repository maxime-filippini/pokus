import { retried } from "@pokus/cli";
import { expect } from "@effect/vitest";
import { Effect, Option } from "effect";
import { scenarios } from "../src/scenarios.ts";
import { Suite } from "../src/suite.ts";

// The only file that runs in production, so it only reads.
scenarios("smoke", (it) => {
  it.effect("lists workspaces, all of them automation's own", () =>
    Effect.gen(function* () {
      const { pokus } = yield* Suite;
      const { items } = yield* retried(
        pokus.workspaces.list({
          query: { status: Option.none(), cursor: Option.none(), limit: Option.none() },
        }),
      );
      for (const { createdBy } of items) expect(createdBy).toBe("automation");
    }),
  );
});
