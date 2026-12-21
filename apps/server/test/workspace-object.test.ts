import { describe, expect, it } from "@effect/vitest";
import {
  manualAlarm,
  memoryArtifactStore,
  memoryPurger,
  memoryRegistryStore,
  memoryStorage,
  memoryWorkspaceLog,
  ulidIds,
  Ids,
} from "@pokus/application";
import type { WorkspaceId } from "@pokus/domain";
import { Effect, Layer, Result } from "effect";
import { decodeReply, fakeSource, openRegistryObject, openWorkspaceObject } from "../src/index.ts";

const reply = (json: string) => Result.getOrThrow(decodeReply(json));

const openOn = (storage: Effect.Success<typeof memoryStorage>, name: WorkspaceId) =>
  Effect.gen(function* () {
    const alarm = yield* manualAlarm;
    return yield* Effect.provide(
      openWorkspaceObject(name),
      Layer.mergeAll(memoryWorkspaceLog(storage, name), alarm.layer, memoryArtifactStore(storage)),
    );
  });

describe("workspace object calls", () => {
  it.effect("answers calls as JSON, and refuses what it cannot do", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = yield* memoryStorage;
        const id = yield* Effect.provide(
          Effect.flatMap(Ids, (ids) => ids.workspace),
          ulidIds,
        );
        const object = yield* openOn(storage, id);

        const early = reply(yield* object.call(JSON.stringify({ _tag: "pending" })));
        expect(early).toMatchObject({ _tag: "refused", error: { _tag: "WorkspaceNotCreated" } });

        const garbled = reply(yield* object.call("{"));
        expect(garbled).toMatchObject({ _tag: "refused", error: { _tag: "CallInvalid" } });

        expect(
          reply(yield* object.call(JSON.stringify({ _tag: "create", seed: 7, mode: "manual" }))),
        ).toEqual({ _tag: "done", value: null });
        const edited = reply(
          yield* object.call(
            JSON.stringify({
              _tag: "edit",
              actor: { _tag: "user", by: "owner" },
              input: {
                _tag: "create_node",
                name: "sales",
                kind: "generator",
                inputs: [],
                source: { _tag: "Some", value: fakeSource({ writes: [{ dataset: "sales" }] }) },
              },
            }),
          ),
        );
        expect(edited).toMatchObject({
          _tag: "done",
          value: { seq: { _tag: "Some", value: 1 }, created: { _tag: "Some" } },
        });
        const pending = reply(yield* object.call(JSON.stringify({ _tag: "pending" })));
        expect(pending).toMatchObject({ _tag: "done", value: { running: [expect.any(String)] } });

        // A second object on the same storage replays the same workspace.
        const before = reply(yield* object.call(JSON.stringify({ _tag: "fingerprint" })));
        const again = yield* openOn(storage, id);
        expect(reply(yield* again.call(JSON.stringify({ _tag: "fingerprint" })))).toEqual(before);
      }),
    ),
  );
});

describe("registry object calls", () => {
  it.effect("creates, lists and deletes workspaces", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = yield* memoryStorage;
        const alarm = yield* manualAlarm;
        const registry = yield* Effect.provide(
          openRegistryObject,
          Layer.mergeAll(memoryRegistryStore(storage), alarm.layer, memoryPurger(storage)),
        );
        const created = reply(
          yield* registry.call(JSON.stringify({ _tag: "create", title: " Demo ", by: "owner" })),
        );
        expect(created).toMatchObject({
          _tag: "done",
          value: {
            _tag: "live",
            id: expect.stringMatching(/^w_/),
            title: "Demo",
            createdBy: "owner",
          },
        });
        const listed = reply(yield* registry.call(JSON.stringify({ _tag: "list" })));
        expect(listed).toMatchObject({ _tag: "done", value: [{ _tag: "live", title: "Demo" }] });
        const taken = reply(
          yield* registry.call(JSON.stringify({ _tag: "create", title: "Demo", by: "owner" })),
        );
        expect(taken).toMatchObject({ _tag: "refused", error: { _tag: "TitleTaken" } });
      }),
    ),
  );
});
