import {
  Array as Arr,
  Data,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  Schema,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";

/** Building the web app and starting workerd took 20 s on a slow machine. */
const startTimeout = Duration.minutes(2);
const stopTimeout = Duration.seconds(30);

/** How much of a stage's output is kept, to print when something fails. */
const keptLines = 60;

export class StageFailed extends Data.TaggedError("StageFailed")<{
  readonly reason: string;
  readonly output: ReadonlyArray<string>;
}> {
  override get message() {
    return [this.reason, ...this.output].join("\n");
  }
}

const Announcement = Schema.fromJsonString(Schema.Struct({ url: Schema.String }));
const readAnnouncement = Schema.decodeUnknownOption(Announcement);

/** The Worker serves the web app too, so its build must exist. */
const buildWebApp = Effect.gen(function* () {
  const build = yield* ChildProcess.make("pnpm", ["build"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  if ((yield* build.exitCode) !== 0)
    return yield* new StageFailed({ reason: "pnpm build failed", output: [] });
});

/**
 * A local stage of the suite's own, taken down with everything it stored when the scope closes.
 * It runs in its own process, and stops when the pipe to it closes: even if this process is
 * killed, it does not stay behind.
 */
export const localStage = Effect.fn("localStage")(function* (name: string) {
  yield* Effect.scoped(buildWebApp);
  const stop = yield* Deferred.make<void>();
  const announced = yield* Deferred.make<string>();
  const output: Array<string> = [];

  const stage = yield* ChildProcess.make("node", ["infra/test-stage.ts", name], {
    stdin: Stream.fromEffectDrain(Deferred.await(stop)),
  });
  const reading = yield* stage.all.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.gen(function* () {
        output.push(line);
        if (output.length > keptLines) output.shift();
        for (const { url } of Option.toArray(readAnnouncement(line)))
          yield* Deferred.succeed(announced, url);
      }),
    ),
    Effect.forkScoped,
  );
  const failed = (reason: string) => new StageFailed({ reason, output: Arr.fromIterable(output) });

  yield* Effect.addFinalizer(() =>
    Deferred.succeed(stop, undefined).pipe(
      Effect.andThen(stage.exitCode),
      Effect.timeout(stopTimeout),
      Effect.catch(() => Effect.logError(failed(`stage ${name} did not stop cleanly`).message)),
    ),
  );

  const url = yield* Deferred.await(announced).pipe(
    Effect.raceFirst(
      Effect.andThen(
        Fiber.await(reading),
        Effect.suspend(() => failed(`stage ${name} ended`)),
      ),
    ),
    Effect.timeoutOrElse({
      duration: startTimeout,
      orElse: () => failed(`stage ${name} did not start in time`),
    }),
  );
  return { url, output: Effect.sync(() => output.join("\n")) };
});
