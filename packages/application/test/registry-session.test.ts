import { describe, expect, it } from "@effect/vitest";
import { WorkspaceTitle } from "@pokus/domain";
import { Duration, Effect, Layer, Option, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  manualAlarm,
  memoryStorage,
  memoryPurger,
  memoryRegistryStore,
  openRegistry,
  ulidIds,
} from "../src/index.ts";
import { open, seed } from "./support.ts";

const title = Schema.decodeUnknownSync(WorkspaceTitle);

const openOn = (storage: Effect.Success<typeof memoryStorage>) =>
  Effect.gen(function* () {
    const alarm = yield* manualAlarm;
    const registry = yield* Effect.provide(
      openRegistry,
      Layer.mergeAll(memoryRegistryStore(storage), alarm.layer, memoryPurger(storage), ulidIds),
    );
    return { registry, alarm };
  });

describe("RegistrySession", () => {
  it.effect("restores a deleted workspace, and purges it 7 days after it was deleted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = yield* memoryStorage;
        const { registry, alarm } = yield* openOn(storage);

        const { id } = yield* registry.create(title("Demo"), "owner");
        const workspace = yield* open(storage, id);
        yield* workspace.session.create(seed, "manual");
        expect((yield* registry.list).map((entry) => entry.title)).toEqual(["Demo"]);

        const refused = yield* Effect.flip(registry.delete(id, "demo"));
        expect(refused._tag).toBe("ConfirmationMismatch");
        yield* registry.delete(id, "Demo");
        expect(yield* registry.list).toEqual([]);
        expect(Option.isSome(yield* alarm.next)).toBe(true);

        yield* registry.restore(id);
        expect((yield* registry.list).map((entry) => entry.id)).toEqual([id]);
        expect(yield* alarm.next).toEqual(Option.none());

        yield* registry.rename(id, title("Renamed"));
        yield* registry.delete(id, "Renamed");
        yield* TestClock.adjust(Duration.days(7));
        expect(yield* alarm.takeDue).toBe(true);
        yield* registry.alarm;

        expect((yield* registry.entries).has(id)).toBe(false);
        expect((yield* Ref.get(storage.logs)).has(id)).toBe(false);
        const gone = yield* Effect.flip(registry.restore(id));
        expect(gone._tag).toBe("WorkspaceNotFound");
        expect(yield* alarm.next).toEqual(Option.none());

        // What was saved is what the registry opens with again.
        const reopened = yield* openOn(storage);
        expect(yield* reopened.registry.entries).toEqual(yield* registry.entries);
      }),
    ),
  );

  it.effect("keeps a deleted workspace until its purge time", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = yield* memoryStorage;
        const { registry, alarm } = yield* openOn(storage);
        const { id } = yield* registry.create(title("Demo"), "owner");
        yield* registry.delete(id, "Demo");
        yield* TestClock.adjust(Duration.days(6));
        expect(yield* alarm.takeDue).toBe(false);
        yield* registry.alarm;
        expect((yield* registry.entries).has(id)).toBe(true);
        yield* registry.restore(id);
        expect((yield* registry.list).map((entry) => entry.id)).toEqual([id]);
      }),
    ),
  );

  it.effect("purges a deleted workspace on request once its 7 days are up, never before", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = yield* memoryStorage;
        const { registry } = yield* openOn(storage);
        const { id } = yield* registry.create(title("Demo"), "owner");
        yield* registry.delete(id, "Demo");
        const early = yield* Effect.flip(registry.purge(id));
        expect(early._tag).toBe("NotDueForPurge");
        expect((yield* registry.entries).has(id)).toBe(true);
        yield* TestClock.adjust(Duration.days(7));
        yield* registry.purge(id);
        expect((yield* registry.entries).has(id)).toBe(false);
      }),
    ),
  );
});
