import { expect } from "@effect/vitest";
import { newKey, writing } from "@pokus/cli";
import { DateTime, Effect } from "effect";
import { scenarios } from "../src/scenarios.ts";
import { Suite, testWorkspace } from "../src/suite.ts";

scenarios("deleting a workspace", (it) => {
  it.effect("can be undone for 7 days, during which it cannot be purged", () =>
    Effect.gen(function* () {
      const { pokus } = yield* Suite;
      const { entry, params } = yield* testWorkspace("lifecycle");
      const remove = Effect.gen(function* () {
        return yield* writing(yield* newKey, (headers) =>
          pokus.workspaces.delete({ params, headers, payload: { confirmation: entry.title } }),
        );
      });

      const mistyped = yield* Effect.flip(
        writing(yield* newKey, (headers) =>
          pokus.workspaces.delete({ params, headers, payload: { confirmation: "another title" } }),
        ),
      );
      expect(mistyped._tag).toBe("ConfirmationMismatch");

      expect((yield* remove)._tag).toBe("deleted");
      const unreachable = yield* Effect.flip(pokus.reads.summary({ params }));
      expect(unreachable._tag).toBe("WorkspaceDeleted");

      const restored = yield* writing(yield* newKey, (headers) =>
        pokus.workspaces.restore({ params, headers }),
      );
      expect(restored).toEqual(entry);
      expect((yield* pokus.reads.summary({ params })).settled).toBe(true);

      const deleted = yield* remove;
      if (deleted._tag !== "deleted") return expect.fail("the workspace is still live");
      const kept = DateTime.distance(deleted.deletedAt, deleted.purgeAt);
      expect(kept).toEqual(
        DateTime.distance(entry.createdAt, DateTime.add(entry.createdAt, { days: 7 })),
      );

      // Purging for good cannot be proven here: nothing may shorten the 7 days.
      const early = yield* Effect.flip(
        writing(yield* newKey, (headers) => pokus.workspaces.purge({ params, headers })),
      );
      expect(early._tag).toBe("NotDueForPurge");
    }),
  );
});
