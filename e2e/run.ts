/**
 * Runs the end-to-end scenarios against `POKUS_URL`, or against a local stage of its own.
 *
 *   pnpm e2e [vitest file filter]
 *
 * It owns everything the scenarios need and leave behind, so that a failure, a crash or Ctrl-C
 * still deletes the workspaces of this run and takes the stage down.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Console, Data, Effect, Layer, Option, Runtime, Stdio } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import { localStage } from "./src/stage.ts";
import { RunId, runIdVariable, sweep } from "./src/suite.ts";
import { clientFor, isTargetGiven, readTarget, type Target } from "./src/target.ts";

/** The suite did not pass, or did not run. */
class SuiteFailed extends Data.TaggedError("SuiteFailed")<{ readonly reason: string }> {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

/** Local stages run nodes on the fake runner. Another one is refused, not silently ignored. */
const checkRunner = Effect.gen(function* () {
  const runner = yield* Config.String("POKUS_RUNNER").pipe(Config.withDefault("fake"));
  if (runner !== "fake")
    return yield* new SuiteFailed({
      reason: `POKUS_RUNNER=${runner} is not supported: real Python needs the local runner (#10). Leave it unset.`,
    });
});

/** The scenarios, in a process of their own. It is stopped if this one is interrupted. */
const runScenarios = Effect.fn("runScenarios")(function* (
  { profile, settings }: Target,
  run: RunId,
  filters: ReadonlyArray<string>,
) {
  // The client refuses to change production whatever runs. This leaves out what it would refuse.
  const files = profile === "production" ? ["e2e/scenarios/smoke"] : filters;
  // A local stage takes no credentials, so it is not handed any that are lying around.
  const withheld =
    profile === "local"
      ? {
          POKUS_ACCESS_CLIENT_ID: "",
          POKUS_ACCESS_CLIENT_SECRET: "",
          POKUS_ACCESS_CREDENTIALS_FILE: "",
        }
      : {};
  const vitest = yield* ChildProcess.make("vitest", ["run", "--project", "e2e", ...files], {
    env: { ...withheld, POKUS_URL: settings.origin, [runIdVariable]: run },
    extendEnv: true,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    forceKillAfter: "5 seconds",
  });
  return yield* vitest.exitCode;
});

/** Deletes what the scenarios left behind, and says so when it cannot. */
const cleanUp = (target: Target, run: RunId) =>
  Effect.gen(function* () {
    if (target.profile === "production") return;
    const left = yield* sweep(yield* clientFor(target), run);
    yield* Console.log(
      `e2e ${run}: ${left === 0 ? "no workspace was left behind" : `deleted ${left} workspaces that were left behind`}`,
    );
  }).pipe(
    Effect.catch(() =>
      Console.error(`e2e ${run}: could not check for workspaces titled test:${run}:…, so look`),
    ),
  );

const main = Effect.gen(function* () {
  yield* checkRunner;
  const run = RunId.make(crypto.randomUUID().slice(0, 8));
  const { args } = yield* Stdio.Stdio;
  const filters = yield* args;

  const stage = (yield* isTargetGiven)
    ? Option.none()
    : Option.some(yield* localStage(`test-${run}`));
  const target: Target = Option.isSome(stage)
    ? { profile: "local", settings: { origin: stage.value.url, credentials: Option.none() } }
    : yield* readTarget;
  yield* Console.log(`e2e ${run}: ${target.profile} profile on ${target.settings.origin}`);

  yield* Effect.addFinalizer(() => cleanUp(target, run));
  const exit = yield* Effect.scoped(runScenarios(target, run, filters));
  if (exit !== 0) {
    for (const { output } of Option.toArray(stage)) yield* Console.error(yield* output);
    return yield* new SuiteFailed({ reason: `the scenarios failed (vitest exited with ${exit})` });
  }
});

main.pipe(
  Effect.scoped,
  Effect.tapError((error) =>
    Console.error(
      `e2e: ${error._tag === "SettingsInvalid" || error._tag === "SuiteFailed" ? error.reason : error.message}`,
    ),
  ),
  Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
  (program) => NodeRuntime.runMain(program, { disableErrorReporting: true }),
);
