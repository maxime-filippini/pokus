import { describe, expect, it } from "@effect/vitest";
import { NodeName, WorkspaceTitle } from "@pokus/domain";
import { Effect, Layer, Option, Ref, Schema } from "effect";
import {
  fakeSource,
  Ids,
  manualAlarm,
  memoryPurger,
  memoryRegistryStore,
  memoryStorage,
  memoryWorkspaceLog,
  openRegistry,
  openWorkspace,
  ulidIds,
  WorkspaceLog,
  type EditOutcome,
  type MemoryStorage,
  type Receipt,
} from "../src/index.ts";
import { seed, workspaceLayer, you } from "./support.ts";

const nodeName = Schema.decodeUnknownSync(NodeName);

const title = Schema.decodeUnknownSync(WorkspaceTitle);

const sales = {
  _tag: "create_node",
  name: nodeName("sales"),
  kind: "generator",
  inputs: new Set([]),
  source: Option.some(fakeSource({ writes: [{ dataset: "sales" }] })),
} as const;

/** A receipt that holds what the change answered. */
const receiptOf =
  (id: string) =>
  <A>(result: A): Option.Option<Receipt> =>
    Option.some({ id, body: JSON.stringify(result), expires: 1 });

interface Append {
  readonly events: number;
  readonly receipt: Option.Option<string>;
}

/** The memory log, recording what each append carried. */
const recordingLog = (
  storage: MemoryStorage,
  id: Parameters<typeof memoryWorkspaceLog>[1],
  appends: Ref.Ref<ReadonlyArray<Append>>,
) =>
  Layer.effect(
    WorkspaceLog,
    Effect.map(WorkspaceLog, (inner) =>
      WorkspaceLog.of({
        ...inner,
        append: (events, receipt) =>
          Effect.andThen(
            Ref.update(appends, (all) => [
              ...all,
              { events: events.length, receipt: Option.map(receipt, (each) => each.id) },
            ]),
            inner.append(events, receipt),
          ),
      }),
    ),
  ).pipe(Layer.provide(memoryWorkspaceLog(storage, id)));

const storedReceipt = (storage: MemoryStorage, id: string) =>
  Effect.map(Ref.get(storage.receipts), (receipts) =>
    Option.map(Option.fromNullishOr(receipts.get(id)), (each) => each.body),
  );

describe("receipts", () => {
  it.effect("are appended in the same write as the events of the change they answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = yield* memoryStorage;
        const id = yield* Effect.provide(
          Effect.flatMap(Ids, (ids) => ids.workspace),
          ulidIds,
        );
        const appends = yield* Ref.make<ReadonlyArray<Append>>([]);
        const { layer } = yield* workspaceLayer(storage, id);
        const session = yield* Effect.provide(
          openWorkspace(id),
          Layer.merge(layer, recordingLog(storage, id, appends)),
        );
        yield* session.create(seed, "manual");

        const outcome: EditOutcome = yield* session.edit(you, sales, receiptOf("first"));
        const receipted = (yield* Ref.get(appends)).filter((each) => Option.isSome(each.receipt));
        expect(receipted).toEqual([{ events: 1, receipt: Option.some("first") }]);
        expect(yield* storedReceipt(storage, "first")).toEqual(
          Option.some(JSON.stringify(outcome)),
        );

        // A refused change stores nothing, its receipt included.
        const refused = yield* Effect.flip(session.edit(you, sales, receiptOf("again")));
        expect(refused._tag).toBe("NameTaken");
        expect(yield* storedReceipt(storage, "again")).toEqual(Option.none());
        expect(
          (yield* Ref.get(appends)).some(
            (each) => Option.isSome(each.receipt) && each.receipt.value === "again",
          ),
        ).toBe(false);

        // A change with no events of its own still stores its receipt.
        const mode = yield* session.setMode("manual", receiptOf("mode"));
        expect(yield* storedReceipt(storage, "mode")).toEqual(Option.some(JSON.stringify(mode)));
      }),
    ),
  );

  it.effect("are saved with the registry, and never for a refused change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = yield* memoryStorage;
        const alarm = yield* manualAlarm;
        const registry = yield* Effect.provide(
          openRegistry,
          Layer.mergeAll(memoryRegistryStore(storage), alarm.layer, memoryPurger(storage), ulidIds),
        );
        const entry = yield* registry.create(title("Demo"), "owner", receiptOf("create"));
        expect(yield* storedReceipt(storage, "create")).toEqual(Option.some(JSON.stringify(entry)));
        expect(Option.isSome(yield* Ref.get(storage.registry))).toBe(true);

        yield* registry.create(title("Other"), "owner");
        const refused = yield* Effect.flip(
          registry.rename(entry.id, title("Other"), receiptOf("rename")),
        );
        expect(refused._tag).toBe("TitleTaken");
        expect(yield* storedReceipt(storage, "rename")).toEqual(Option.none());
      }),
    ),
  );
});
