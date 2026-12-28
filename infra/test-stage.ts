/**
 * Serves pokus from a local `test-*` stage of its own, for the end-to-end suite.
 *
 *   node infra/test-stage.ts test-<name>
 *
 * It prints `{"url": "…"}` on a line of stdout once pokus answers there, and serves until its
 * stdin closes or it is told to stop. Then it takes the stage down and removes everything the
 * stage stored. A caller that dies closes the pipe, so a stage never outlives its suite.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Core from "@alchemy.run/test/Core";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, FileSystem, Path, Schema, Stdio, Stream } from "effect";
import { pokus } from "./alchemy.run.ts";

/** One stage's name. The random part keeps parallel suites on this machine apart. */
const TestStage = Schema.String.check(Schema.isPattern(/^test-[a-z0-9-]{1,40}$/));

const serve = Effect.gen(function* () {
  const { args, stdin } = yield* Stdio.Stdio;
  const [name] = yield* args;
  const stage = yield* Schema.decodeUnknownEffect(TestStage)(name);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "../.alchemy");
  const files = path.join(root, "e2e", stage);
  yield* Effect.addFinalizer(() =>
    Effect.ignore(fs.remove(files, { recursive: true, force: true })),
  );

  // Alchemy reads these when it runs, and hands them to the processes it starts.
  process.env["ALCHEMY_HOME"] = path.join(root, "home");
  process.env["ALCHEMY_TELEMETRY_DISABLED"] = "1";

  const options: Core.MakeOptions = {
    providers: Cloudflare.providers(),
    adopt: false,
    dev: true,
    stage,
    dotAlchemy: files,
  };
  const stack = Core.scratchStack(options, "Pokus");
  const sidecar = yield* Effect.acquireRelease(
    Effect.sync(() => Core.makeSidecarHandle(options)),
    (handle) => handle?.close ?? Effect.void,
  );
  const scope = yield* Effect.scope;
  const served = Effect.gen(function* () {
    const { url } = yield* stack.deploy(pokus);
    yield* Console.log(JSON.stringify({ url: new URL("/", url).origin }));
    yield* Effect.ignore(Stream.runDrain(stdin));
  });
  yield* Core.toEffect(
    Core.withProviders(served, options, stack.name).pipe(
      Effect.ensuring(Effect.ignore(stack.destroy())),
    ),
    { ...options, state: stack.state },
    scope,
    sidecar,
  );
});

// A caller that was killed no longer reads what this prints. Node would end the process at the
// first line it logs after that, before the stage is down.
for (const output of [process.stdout, process.stderr]) output.on("error", () => {});

NodeRuntime.runMain(serve.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
