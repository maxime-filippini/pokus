import { expect } from "@effect/vitest";
import { exitCodes } from "@pokus/cli";
import { RunId } from "@pokus/contracts";
import { Duration, Effect, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { createNode, fakeSource } from "../src/fake.ts";
import { scenarios } from "../src/scenarios.ts";
import { testWorkspace } from "../src/suite.ts";

const program = new URL("../node_modules/.bin/pokus", import.meta.url).pathname;

/** One command takes about 1 s and 200 MB, most of it Node starting. So they run one at a time. */
const commandLimit = Duration.seconds(30);

/**
 * Runs `pokus` as an agent would, with the address and credentials in the environment. One that
 * never ends fails by name, rather than as the whole scenario running out of time.
 */
const pokus = (...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const running = yield* ChildProcess.make(program, args, { stdin: "ignore" });
    const text = (stream: typeof running.stdout) => Stream.mkString(Stream.decodeText(stream));
    const [stdout, stderr, exit] = yield* Effect.all(
      [text(running.stdout), text(running.stderr), running.exitCode],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr, exit: Number(exit) };
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: commandLimit,
      orElse: () => Effect.die(new Error(`pokus ${args.join(" ")} did not end in 30 s`)),
    }),
  );

const Created = Schema.fromJsonString(
  Schema.Struct({ nodes: Schema.Array(Schema.Struct({ key: Schema.String })) }),
);
const Unsettled = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      _tag: Schema.Literal("NotSettled"),
      pending: Schema.Struct({ running: Schema.NonEmptyArray(RunId) }),
    }),
  }),
);

scenarios("the pokus command", (it) => {
  it.effect(
    "edits, waits, reads and stops, with exit codes a script can branch on",
    () =>
      Effect.gen(function* () {
        const { entry, command } = yield* testWorkspace("cli");
        const sales = {
          _tag: "create_node",
          name: "sales",
          kind: "generator",
          inputs: [],
          source: fakeSource({ writes: [{ dataset: "sales", columns: ["region"] }] }),
        };
        expect(yield* pokus("cmd", entry.id, JSON.stringify(sales))).toMatchObject({
          exit: 0,
          stderr: "",
        });
        const settled = yield* pokus("settle", entry.id);
        expect(settled.exit).toBe(0);
        expect(Schema.decodeUnknownSync(Created)(settled.stdout).nodes).toHaveLength(1);

        const preview = yield* pokus("preview", entry.id, "sales");
        const missing = yield* pokus("preview", entry.id, "orders");
        expect(preview.exit).toBe(0);
        expect(JSON.parse(preview.stdout)).toMatchObject({
          dataset: "sales",
          table: { columns: [{ name: "region" }] },
        });
        expect(missing).toMatchObject({ exit: exitCodes.refused, stdout: "" });
        expect(JSON.parse(missing.stderr)).toEqual({
          error: { _tag: "DatasetNotFound", dataset: "orders" },
        });

        // Slow enough to be running still when the wait is over and when it is stopped.
        yield* command(createNode("generator", "slow", [], { delay: 60_000 }));
        const waited = yield* pokus("settle", entry.id, "--timeout", "100ms");
        expect(waited).toMatchObject({ exit: exitCodes.notSettled, stdout: "" });
        const { pending } = Schema.decodeUnknownSync(Unsettled)(waited.stderr).error;
        const stopped = yield* pokus("stop", entry.id, pending.running[0]);
        expect(JSON.parse(stopped.stdout)).toMatchObject({ outcome: { _tag: "cancelled" } });
      }),
    Duration.toMillis(Duration.times(commandLimit, 6)),
  );
});
