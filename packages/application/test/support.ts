import { ContentHash, RuntimeVersion, Seed, type Actor, type RunId } from "@pokus/domain";
import { Duration, Effect, Layer, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  fakeRunner,
  Ids,
  isSettled,
  manualAlarm,
  memoryArtifactStore,
  memoryStorage,
  memoryWorkspaceLog,
  openWorkspace,
  Runner,
  RuntimeImage,
  ulidIds,
  webCryptoHasher,
  type MemoryStorage,
  type Pending,
  type WorkspaceSession,
} from "../src/index.ts";

export const you: Actor = { _tag: "user", by: "owner" };
export const seed = Schema.decodeUnknownSync(Seed)(42);

const hash = (digit: string) => Schema.decodeUnknownSync(ContentHash)(digit.repeat(64));

export const image = {
  version: Schema.decodeUnknownSync(RuntimeVersion)("2026.12.1"),
  dependencies: { packages: new Map(), pyproject: hash("a"), lockfile: hash("b") },
};

/** How long every fake run takes. */
export const runTime = Duration.seconds(1);

/** The fake runner, recording which runs it was interrupted on. */
const watchedRunner = (storage: MemoryStorage, interrupted: Ref.Ref<ReadonlyArray<RunId>>) =>
  Layer.effect(
    Runner,
    Effect.map(Runner, (inner) => ({
      ...inner,
      run: (job: Parameters<typeof inner.run>[0]) =>
        Effect.onInterrupt(inner.run(job), () =>
          Ref.update(interrupted, (runs) => [...runs, job.run.id]),
        ),
    })),
  ).pipe(
    Layer.provide(fakeRunner({ delay: runTime })),
    Layer.provide(Layer.merge(webCryptoHasher, memoryArtifactStore(storage))),
  );

/** Everything a workspace session needs, on storage that outlives it. */
export const workspaceLayer = (
  storage: MemoryStorage,
  id: Parameters<typeof memoryWorkspaceLog>[1],
) =>
  Effect.gen(function* () {
    const alarm = yield* manualAlarm;
    const interrupted = yield* Ref.make<ReadonlyArray<RunId>>([]);
    return {
      alarm,
      interrupted: Ref.get(interrupted),
      layer: Layer.mergeAll(
        memoryWorkspaceLog(storage, id),
        alarm.layer,
        watchedRunner(storage, interrupted),
        ulidIds,
        webCryptoHasher,
        Layer.succeed(RuntimeImage, image),
      ),
    };
  });

export interface Opened {
  readonly session: WorkspaceSession;
  readonly storage: MemoryStorage;
  /** Moves the test clock on, firing the alarm when it is due, until the workspace settles. */
  readonly settle: Effect.Effect<Pending, unknown>;
  /** Moves the test clock on by this much, firing the alarm if it comes due. */
  readonly advance: (by: Duration.Input) => Effect.Effect<void, unknown>;
  /** The runs the runner was interrupted on. */
  readonly interrupted: Effect.Effect<ReadonlyArray<RunId>>;
}

/** Lets every fiber that can run do so. */
const drain = Effect.repeat(Effect.yieldNow, { times: 20 });

/** Opens a workspace on this storage, creating it there first when it is new. */
export const open = (storage: MemoryStorage, id: Parameters<typeof memoryWorkspaceLog>[1]) =>
  Effect.gen(function* () {
    const { alarm, layer, interrupted } = yield* workspaceLayer(storage, id);
    const session = yield* Effect.provide(openWorkspace(id), layer);
    const fire = Effect.gen(function* () {
      yield* drain;
      if (yield* alarm.takeDue) yield* session.alarm;
      yield* drain;
    });
    const advance = (by: Duration.Input) => Effect.andThen(TestClock.adjust(by), fire);
    const settle = Effect.gen(function* () {
      for (let step = 0; step < 50; step++) {
        yield* drain;
        const pending = yield* session.pending;
        if (isSettled(pending)) return pending;
        yield* advance(Duration.millis(250));
      }
      return yield* session.pending;
    });
    return { session, storage, settle, advance, interrupted } satisfies Opened;
  });

/** A new workspace in fresh storage, in Manual mode. */
export const newWorkspace = (workspaceSeed: Seed = seed) =>
  Effect.gen(function* () {
    const storage = yield* memoryStorage;
    const id = yield* Effect.provide(
      Effect.flatMap(Ids, (ids) => ids.workspace),
      ulidIds,
    );
    const opened = yield* open(storage, id);
    yield* opened.session.create(workspaceSeed, "manual");
    return opened;
  });
