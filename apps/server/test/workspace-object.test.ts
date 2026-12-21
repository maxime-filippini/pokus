import { describe, expect, it } from "@effect/vitest";
import {
  manualAlarm,
  memoryArtifactStore,
  memoryPurger,
  memoryReceipts,
  memoryRegistryStore,
  memoryStorage,
  memoryWorkspaceLog,
  ulidIds,
  Ids,
} from "@pokus/application";
import type { WorkspaceId } from "@pokus/domain";
import { Effect, Layer, Ref, Result } from "effect";
import { decodeReply, fakeSource, openRegistryObject, openWorkspaceObject } from "../src/index.ts";

const reply = (json: string) => Result.getOrThrow(decodeReply(json));

const openOn = (storage: Effect.Success<typeof memoryStorage>, name: WorkspaceId) =>
  Effect.gen(function* () {
    const alarm = yield* manualAlarm;
    return yield* Effect.provide(
      openWorkspaceObject(name),
      Layer.mergeAll(
        memoryWorkspaceLog(storage, name),
        memoryReceipts(storage),
        alarm.layer,
        memoryArtifactStore(storage),
      ),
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
          Layer.mergeAll(
            memoryRegistryStore(storage),
            memoryReceipts(storage),
            alarm.layer,
            memoryPurger(storage),
          ),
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

/** A synthetic idempotency key for a call, with the digest of the body it stands for. */
const keyed = (key: string, digit: string) => ({
  principal: "owner",
  operation: "POST /api/v1/workspaces/w_test/commands",
  key,
  digest: digit.repeat(64),
});

const createNode = (name: string, key: ReturnType<typeof keyed>) =>
  JSON.stringify({
    _tag: "edit",
    actor: { _tag: "user", by: "owner" },
    input: {
      _tag: "create_node",
      name,
      kind: "generator",
      inputs: [],
      source: { _tag: "None" },
    },
    key,
  });

describe("keyed writes", () => {
  it.effect("apply once per key, replay their reply, and refuse the key with another body", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = yield* memoryStorage;
        const id = yield* Effect.provide(
          Effect.flatMap(Ids, (ids) => ids.workspace),
          ulidIds,
        );
        const object = yield* openOn(storage, id);
        yield* object.call(JSON.stringify({ _tag: "create", seed: 7, mode: "manual" }));
        const events = Effect.map(Ref.get(storage.logs), (logs) => logs.get(id)?.events.length);

        const first = yield* object.call(createNode("sales", keyed("key-0000000000000001", "a")));
        expect(reply(first)).toMatchObject({ _tag: "done" });
        const afterFirst = yield* events;

        // The same key and body: the first reply, where running again would answer NameTaken,
        // and nothing applied again.
        expect(yield* object.call(createNode("sales", keyed("key-0000000000000001", "a")))).toBe(
          first,
        );
        expect(yield* events).toBe(afterFirst);

        // The same key with another body is refused, and nothing is applied.
        expect(
          reply(yield* object.call(createNode("orders", keyed("key-0000000000000001", "b")))),
        ).toMatchObject({ _tag: "refused", error: { _tag: "IdempotencyKeyReused" } });
        expect(yield* events).toBe(afterFirst);

        // A refusal is replayed too, even once the reason for it has gone.
        const taken = yield* object.call(createNode("sales", keyed("key-0000000000000002", "c")));
        expect(reply(taken)).toMatchObject({ _tag: "refused", error: { _tag: "NameTaken" } });
        yield* object.call(JSON.stringify({ _tag: "undo", unit: { _tag: "None" }, by: "owner" }));
        expect(yield* object.call(createNode("sales", keyed("key-0000000000000002", "c")))).toBe(
          taken,
        );

        // Duplicates sent together wait for the first, and get its reply.
        const [one, two] = yield* Effect.all(
          [
            object.call(createNode("orders", keyed("key-0000000000000003", "d"))),
            object.call(createNode("orders", keyed("key-0000000000000003", "d"))),
          ],
          { concurrency: "unbounded" },
        );
        expect(reply(one)).toMatchObject({ _tag: "done" });
        // Run twice, the second would have been refused with NameTaken.
        expect(two).toBe(one);
      }),
    ),
  );
});
