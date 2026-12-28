import {
  ChartResponse,
  CommandRequest,
  Cursor,
  DatasetName,
  DatasetPreview,
  EditResult,
  EventSeq,
  HistoryEntry,
  IdempotencyKey,
  NodeDetail,
  NodeKey,
  Page,
  PageLimit,
  RunAccepted,
  RunId,
  RunLogView,
  RunView,
  Seed,
  SettleTimeout,
  TurnId,
  WorkspaceEntry,
  WorkspaceId,
  WorkspaceSummary,
  WorkspaceTitle,
  type PokusClient,
  type UndoUnit,
} from "@pokus/contracts";
import { Effect, FileSystem, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { newKey, Pokus, retried, writing, type WriteHeaders } from "./connection.ts";
import {
  CommandFailed,
  describeFailure,
  failureReport,
  InputInvalid,
  type Failure,
} from "./failures.ts";
import { printFailure, printResult } from "./output.ts";

/** Prints a failure and ends the command with its exit code. */
const failing = (key: Option.Option<IdempotencyKey>) => (failure: Failure) => {
  const { exit, error } = describeFailure(failure);
  return Effect.andThen(printFailure(failureReport(error, key)), new CommandFailed({ exit }));
};

/** Sends a read, and prints what the API answered. */
const read = <A, I, E extends Failure>(
  schema: Schema.Codec<A, I>,
  call: (pokus: PokusClient) => Effect.Effect<A, E>,
) =>
  Pokus.use((pokus) => retried(call(pokus))).pipe(
    Effect.provide(Pokus.layer),
    Effect.catch(failing(Option.none())),
    Effect.flatMap((value) => printResult(schema, value)),
  );

/** Sends a write under one idempotency key, and prints what the API answered. */
const write = <A, I, E extends Failure>(
  schema: Schema.Codec<A, I>,
  given: Option.Option<IdempotencyKey>,
  call: (pokus: PokusClient, headers: WriteHeaders) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const pokus = yield* Effect.provide(Pokus, Pokus.layer).pipe(
      Effect.catch(failing(Option.none())),
    );
    const key = yield* Option.match(given, { onNone: () => newKey, onSome: Effect.succeed });
    const value = yield* writing(key, (headers) => call(pokus, headers)).pipe(
      Effect.catch(failing(Option.some(key))),
    );
    yield* printResult(schema, value);
  });

const workspace = Argument.String("workspace").pipe(
  Argument.withDescription("The workspace's id, w_…"),
  Argument.withSchema(WorkspaceId),
);
const node = Argument.String("node").pipe(
  Argument.withDescription("The node's key, n_…, as `show` lists it"),
  Argument.withSchema(NodeKey),
);
const runArgument = Argument.String("run").pipe(
  Argument.withDescription("The run's id, r_…"),
  Argument.withSchema(RunId),
);
const title = Argument.String("title").pipe(
  Argument.withDescription("A title no other live workspace has, at most 80 characters"),
  Argument.withSchema(WorkspaceTitle),
);

/** Every write takes one, so a caller whose command was cut short can repeat it safely. */
const key = Flag.String("idempotency-key").pipe(
  Flag.withDescription("Repeat an earlier write under its key, so that it happens at most once"),
  Flag.withSchema(IdempotencyKey),
  Flag.optional,
);

/** What every paged list takes. */
const paging = {
  limit: Flag.Int("limit").pipe(
    Flag.withDescription("How many to list, at most 100. The server's default is 50"),
    Flag.withSchema(PageLimit),
    Flag.optional,
  ),
  cursor: Flag.String("cursor").pipe(
    Flag.withDescription("Continue after the page that gave this in `next`"),
    Flag.withSchema(Cursor),
    Flag.optional,
  ),
};

const list = Command.make(
  "list",
  {
    status: Flag.Literals("status", ["live", "deleted"]).pipe(
      Flag.withDescription("Live workspaces, or deleted ones that can still be restored"),
      Flag.withDefault("live"),
    ),
    ...paging,
  },
  ({ status, limit, cursor }) =>
    read(Page(WorkspaceEntry), (pokus) =>
      pokus.workspaces.list({ query: { status: Option.some(status), limit, cursor } }),
    ),
).pipe(Command.withDescription("List workspaces, newest first"));

const create = Command.make(
  "create",
  {
    title,
    seed: Flag.Int("seed").pipe(
      Flag.withDescription("The workspace's random seed. The server picks one by default"),
      Flag.withSchema(Seed),
      Flag.optional,
    ),
    key,
  },
  (input) =>
    write(WorkspaceEntry, input.key, (pokus, headers) =>
      pokus.workspaces.create({
        headers,
        payload: { title: input.title, seed: input.seed, prompt: Option.none() },
      }),
    ),
).pipe(Command.withDescription("Create an empty workspace, in Manual mode"));

const rename = Command.make("rename", { workspace, title, key }, (input) =>
  write(WorkspaceEntry, input.key, (pokus, headers) =>
    pokus.workspaces.rename({
      headers,
      params: { id: input.workspace },
      payload: { title: input.title },
    }),
  ),
).pipe(Command.withDescription("Change a workspace's title"));

const remove = Command.make(
  "delete",
  {
    workspace,
    confirm: Flag.String("confirm").pipe(
      Flag.withDescription("The workspace's title, typed back exactly"),
    ),
    key,
  },
  (input) =>
    write(WorkspaceEntry, input.key, (pokus, headers) =>
      pokus.workspaces.delete({
        headers,
        params: { id: input.workspace },
        payload: { confirmation: input.confirm },
      }),
    ),
).pipe(Command.withDescription("Delete a workspace. It can be restored for 7 days"));

const restore = Command.make("restore", { workspace, key }, (input) =>
  write(WorkspaceEntry, input.key, (pokus, headers) =>
    pokus.workspaces.restore({ headers, params: { id: input.workspace } }),
  ),
).pipe(Command.withDescription("Bring back a workspace deleted less than 7 days ago"));

const workspaces = Command.make("workspaces").pipe(
  Command.withDescription("List, create, rename, delete and restore workspaces"),
  Command.withSubcommands([list, create, rename, remove, restore]),
);

/** Refuses a misspelt field, which the API would ignore. */
const decodeCommand = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(CommandRequest)),
  { onExcessProperty: "error" },
);

/** The edit an argument holds: JSON, or `@` and the path of a file holding it. */
const readCommand = Effect.fn("readCommand")(function* (text: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = text.slice(1);
  const json = text.startsWith("@")
    ? yield* Effect.mapError(
        fs.readFileString(path),
        () => new InputInvalid({ reason: `cannot read ${path}` }),
      )
    : text;
  return yield* Effect.mapError(
    decodeCommand(json),
    (error) => new InputInvalid({ reason: `not a workspace command: ${error.message}` }),
  );
});

const cmd = Command.make(
  "cmd",
  {
    workspace,
    command: Argument.String("command").pipe(
      Argument.withDescription("The command as JSON, or @ and the path of a file holding it"),
    ),
    key,
  },
  (input) =>
    readCommand(input.command).pipe(
      Effect.catch(failing(Option.none())),
      Effect.flatMap((payload) =>
        write(EditResult, input.key, (pokus, headers) =>
          pokus.edits.command({ headers, params: { id: input.workspace }, payload }),
        ),
      ),
    ),
).pipe(
  Command.withDescription(
    "Edit a workspace with any CommandRequest: nodes, params, lib modules and packages",
  ),
  Command.withExamples([
    {
      command: `pokus cmd w_… '{"_tag":"create_param","name":"n_rows","setting":{"_tag":"int","min":1,"max":1000,"step":1,"value":100}}'`,
      description: "Create a param",
    },
    { command: "pokus cmd w_… @node.json", description: "Send a command written in a file" },
  ]),
);

const undo = Command.make(
  "undo",
  {
    workspace,
    event: Flag.Int("event").pipe(
      Flag.withDescription("Undo this history event instead of the latest change"),
      Flag.withSchema(EventSeq),
      Flag.optional,
    ),
    turn: Flag.String("turn").pipe(
      Flag.withDescription("Undo everything this agent turn did instead"),
      Flag.withSchema(TurnId),
      Flag.optional,
    ),
    key,
  },
  (input) => {
    if (Option.isSome(input.event) && Option.isSome(input.turn))
      return failing(Option.none())(
        new InputInvalid({ reason: "give --event or --turn, not both" }),
      );
    const unit = Option.orElse(
      Option.map(input.event, (seq): UndoUnit => ({ _tag: "event", seq })),
      () => Option.map(input.turn, (turn): UndoUnit => ({ _tag: "turn", turn })),
    );
    return write(EditResult, input.key, (pokus, headers) =>
      pokus.edits.undo({ headers, params: { id: input.workspace }, payload: { unit } }),
    );
  },
).pipe(Command.withDescription("Undo the latest change, or one named change"));

const redo = Command.make("redo", { workspace, key }, (input) =>
  write(EditResult, input.key, (pokus, headers) =>
    pokus.edits.redo({ headers, params: { id: input.workspace } }),
  ),
).pipe(Command.withDescription("Redo what was undone last"));

const revert = Command.make(
  "revert",
  {
    workspace,
    seq: Argument.Int("seq").pipe(
      Argument.withDescription("The history event to go back to"),
      Argument.withSchema(EventSeq),
    ),
    key,
  },
  (input) =>
    write(EditResult, input.key, (pokus, headers) =>
      pokus.edits.revert({
        headers,
        params: { id: input.workspace },
        payload: { seq: input.seq },
      }),
    ),
).pipe(Command.withDescription("Put everything back to how it was just after a history event"));

const run = Command.make("run", { workspace, node, key }, (input) =>
  write(RunAccepted, input.key, (pokus, headers) =>
    pokus.runs.request({ headers, params: { id: input.workspace, node: input.node } }),
  ),
).pipe(Command.withDescription("Run a node now. Follow it with `settle`, then `node`"));

const stop = Command.make("stop", { workspace, run: runArgument, key }, (input) =>
  write(RunView, input.key, (pokus, headers) =>
    pokus.runs.stop({ headers, params: { id: input.workspace, run: input.run } }),
  ),
).pipe(Command.withDescription("Stop a run in flight"));

const settle = Command.make(
  "settle",
  {
    workspace,
    timeout: Flag.String("timeout").pipe(
      Flag.withDescription("How long to wait, such as 500ms or 20s, at most 30s. 10s by default"),
      Flag.withSchema(SettleTimeout),
      Flag.optional,
    ),
  },
  ({ workspace: id, timeout }) =>
    read(WorkspaceSummary, (pokus) => pokus.reads.settled({ params: { id }, query: { timeout } })),
).pipe(
  Command.withDescription(
    "Wait until nothing is left to run, then show the workspace. Exits with 4 when time runs out",
  ),
);

const show = Command.make("show", { workspace }, ({ workspace: id }) =>
  read(WorkspaceSummary, (pokus) => pokus.reads.summary({ params: { id } })),
).pipe(Command.withDescription("Show a workspace's nodes, params and runs in flight"));

const nodeCommand = Command.make("node", { workspace, node }, (input) =>
  read(NodeDetail, (pokus) =>
    pokus.reads.node({ params: { id: input.workspace, node: input.node } }),
  ),
).pipe(Command.withDescription("Show a node's code, freshness, datasets and latest runs"));

const history = Command.make(
  "history",
  {
    workspace,
    node: Flag.String("node").pipe(
      Flag.withDescription("Only changes to this node"),
      Flag.withSchema(NodeKey),
      Flag.optional,
    ),
    actor: Flag.Literals("actor", ["user", "agent"]).pipe(
      Flag.withDescription("Only changes made directly, or only by the agent"),
      Flag.optional,
    ),
    turn: Flag.String("turn").pipe(
      Flag.withDescription("Only changes made in this agent turn"),
      Flag.withSchema(TurnId),
      Flag.optional,
    ),
    ...paging,
  },
  ({ workspace: id, ...query }) =>
    read(Page(HistoryEntry), (pokus) => pokus.reads.history({ params: { id }, query })),
).pipe(Command.withDescription("List a workspace's changes, newest first"));

const log = Command.make("log", { workspace, run: runArgument }, (input) =>
  read(RunLogView, (pokus) =>
    pokus.reads.runLog({ params: { id: input.workspace, run: input.run } }),
  ),
).pipe(Command.withDescription("Show the end of a finished run's log"));

const preview = Command.make(
  "preview",
  {
    workspace,
    dataset: Argument.String("dataset").pipe(
      Argument.withDescription("The dataset's name"),
      Argument.withSchema(DatasetName),
    ),
  },
  (input) =>
    read(DatasetPreview, (pokus) =>
      pokus.reads.preview({ params: { id: input.workspace, name: input.dataset } }),
    ),
).pipe(Command.withDescription("Show a dataset's columns and first rows"));

const chart = Command.make("chart", { workspace, node }, (input) =>
  read(ChartResponse, (pokus) =>
    pokus.reads.chart({ params: { id: input.workspace, node: input.node } }),
  ),
).pipe(Command.withDescription("Show what a chart is drawn from: its option and data, by hash"));

/** Every command, in the order the help lists them. */
export const commands = [
  workspaces,
  cmd,
  undo,
  redo,
  revert,
  run,
  stop,
  settle,
  show,
  nodeCommand,
  history,
  log,
  preview,
  chart,
] as const;
