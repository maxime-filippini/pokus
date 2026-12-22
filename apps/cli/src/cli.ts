import { Console, Effect, Layer, Stdio } from "effect";
import { CliConfig, CliOutput, Command, GlobalFlag } from "effect/cli";
import { commands } from "./commands.ts";
import { CommandFailed, exitCodes } from "./failures.ts";
import { Format } from "./output.ts";

const root = Command.make("pokus").pipe(
  Command.withDescription(
    [
      "Drive pokus from the command line, through the API the web app uses.",
      "",
      "Results are JSON on stdout, and errors JSON on stderr. Only a command line it cannot read",
      "is answered in plain text.",
      "",
      "Exit codes: 0 done, 2 bad arguments or settings, 3 refused by the API,",
      "4 not settled in time, 5 no usable answer.",
      "",
      "Environment:",
      "  POKUS_URL                      where pokus is, http://localhost:1337 by default",
      "  POKUS_ACCESS_CLIENT_ID         the stage's Access service token,",
      "  POKUS_ACCESS_CLIENT_SECRET     for deployed stages only",
      "  POKUS_ACCESS_CREDENTIALS_FILE  or a file holding it, readable only by you:",
      '                                 {"clientId": "…", "clientSecret": "…"}',
    ]
      // The formatter indents only the first line.
      .map((line, index) => (index === 0 || line === "" ? line : `  ${line}`))
      .join("\n"),
  ),
  Command.withSubcommands(commands),
  Command.withGlobalFlags([Format]),
);

/** Help goes to stdout when it was asked for. A wrong command line prints only its errors. */
const presenter = CliOutput.layerPresenter({
  present: (event) =>
    event._tag === "InvalidInvocation"
      ? Effect.gen(function* () {
          const formatter = yield* CliOutput.Formatter;
          yield* Console.error(formatter.formatErrors(event.errors));
          yield* Console.error(`\nSee ${event.commandPath.join(" ")} --help`);
        })
      : CliOutput.defaultPresenter.present(event),
});

const services = Layer.mergeAll(
  presenter,
  CliOutput.layer(CliOutput.defaultFormatter({ colors: false })),
  CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Completions] }),
);

/** Runs the command line `Stdio` holds. It fails with the exit code, once the error is printed. */
export const pokus = Effect.flatMap(Stdio.Stdio, ({ args }) =>
  Effect.flatMap(args, Command.runWith(root, { version: "0.0.0" })),
).pipe(
  Effect.provide(services),
  Effect.catchTag("ShowHelp", ({ errors }) =>
    errors.length === 0 ? Effect.void : Effect.fail(new CommandFailed({ exit: exitCodes.usage })),
  ),
);
