import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { runCli, scripted } from "./support.ts";

/** Every command, as it is typed. The help of the ones above them lists no others. */
const commands = [
  [],
  ["workspaces"],
  ["workspaces", "list"],
  ["workspaces", "create"],
  ["workspaces", "rename"],
  ["workspaces", "delete"],
  ["workspaces", "restore"],
  ["cmd"],
  ["undo"],
  ["redo"],
  ["revert"],
  ["run"],
  ["stop"],
  ["settle"],
  ["show"],
  ["node"],
  ["history"],
  ["log"],
  ["preview"],
  ["chart"],
];

// `pnpm vitest run --project unit apps/cli -u` rewrites the file after a deliberate change.
it.effect("documents every command in test/help.txt", () =>
  Effect.gen(function* () {
    const pages: Array<string> = [];
    for (const command of commands) {
      const help = yield* runCli([...command, "--help"], scripted().layer);
      expect(help).toMatchObject({ exit: 0, stderr: "" });
      pages.push(`$ ${["pokus", ...command, "--help"].join(" ")}\n\n${help.stdout.trimEnd()}\n`);
    }
    yield* Effect.promise(() => expect(pages.join("\n\n")).toMatchFileSnapshot("help.txt"));
  }),
);
