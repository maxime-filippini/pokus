import { DateTime, Option, Result, Schema } from "effect";
import { RecordedPrincipal, type Principal } from "../principal.ts";
import { NodeKey, TurnId } from "./names.ts";
import { ErrorMessage } from "./runs.ts";

/**
 * Who drives the workspace between turns. In Agent mode your code is always read-only and
 * you work through the agent. In Manual mode you edit, and ⌘K still asks the agent for one
 * turn. The mode changes only between turns.
 */
export const AgentMode = Schema.Literals(["agent", "manual"]);
export type AgentMode = typeof AgentMode.Type;

/** Where a turn was asked for: the chat, or ⌘K on one node. */
export const TurnOrigin = Schema.Union([
  Schema.TaggedStruct("chat", {}),
  Schema.TaggedStruct("inline", { node: NodeKey }),
]).annotate({ identifier: "TurnOrigin" });
export type TurnOrigin = typeof TurnOrigin.Type;

/**
 * An amount in millionths of a US dollar, as a whole number, so costs add up exactly. A
 * single small request costs a few hundred to a few thousand.
 */
export const Microdollars = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.brand("Microdollars"),
);
export type Microdollars = typeof Microdollars.Type;

/** A gateway cost in dollars, rounded to the nearest microdollar once, at the boundary. */
export const fromDollars = (dollars: number) =>
  Schema.decodeUnknownResult(Microdollars)(Math.round(dollars * 1_000_000));

/** The tools the agent can call. */
export const AgentTool = Schema.Literals([
  "edit_node",
  "create_node",
  "add_dependency",
  "create_param",
  "set_param",
  "run_node",
  "read_output",
  "uv_add",
]);
export type AgentTool = typeof AgentTool.Type;

/**
 * One tool call, as the Agent tab lists it. Its arguments and result stay in the transcript.
 * A refused call carries the reason the agent was given.
 */
export const ToolCall = Schema.Struct({
  tool: AgentTool,
  at: Schema.DateTimeUtc,
  refused: Schema.Option(ErrorMessage),
}).annotate({ identifier: "ToolCall" });
export type ToolCall = typeof ToolCall.Type;

/** How many of a turn's runs may fail before the turn gives up. */
export const maxFailedRuns = 3;

/** Why a turn failed. */
export const TurnFailure = Schema.Union([
  /** Its runs failed `maxFailedRuns` times. */
  Schema.TaggedStruct("attempts_exhausted", {}),
  /** The gateway refused with a 429: the monthly spend limit is reached. */
  Schema.TaggedStruct("spend_limit", {}),
  Schema.TaggedStruct("provider_error", { message: ErrorMessage }),
]);
export type TurnFailure = typeof TurnFailure.Type;

/**
 * How a turn ended. Whatever the end, its edits stay as one undoable unit: a stopped or
 * failed turn is undone like any other.
 */
export const TurnEnd = Schema.Union([
  Schema.TaggedStruct("completed", {}),
  Schema.TaggedStruct("failed", { reason: TurnFailure }),
  Schema.TaggedStruct("stopped", {}),
]);
export type TurnEnd = typeof TurnEnd.Type;

/**
 * The fields every turn has. Its transcript is kept in R2 under the turn's id, outside the
 * workspace, so it never weighs on the event log.
 */
const turnFields = {
  id: TurnId,
  origin: TurnOrigin,
  /** The principal that asked for the turn. The agent's edits in it are recorded as theirs. */
  by: RecordedPrincipal,
  startedAt: Schema.DateTimeUtc,
  /** What the turn has cost so far. Billing can arrive after it ends. */
  cost: Microdollars,
  failedRuns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  tools: Schema.Array(ToolCall),
};

/** A turn the agent is working on. Your edits are locked until it ends. */
export const RunningTurn = Schema.TaggedStruct("running", turnFields).annotate({
  identifier: "RunningTurn",
});
export type RunningTurn = typeof RunningTurn.Type;

export const FinishedTurn = Schema.TaggedStruct("finished", {
  ...turnFields,
  finishedAt: Schema.DateTimeUtc,
  end: TurnEnd,
}).annotate({ identifier: "FinishedTurn" });
export type FinishedTurn = typeof FinishedTurn.Type;

/** One request to the agent, and everything it did to answer it. */
export const Turn = Schema.Union([RunningTurn, FinishedTurn]).annotate({ identifier: "Turn" });
export type Turn = typeof Turn.Type;

/** A turn is running, so a new one or a mode switch must wait. Nothing changed. */
export class TurnInProgress extends Schema.TaggedError<TurnInProgress>()("TurnInProgress", {
  turn: TurnId,
}) {}

/** The turn already ended, for example because you stopped it. Nothing changed. */
export class TurnAlreadyFinished extends Schema.TaggedError<TurnAlreadyFinished>()(
  "TurnAlreadyFinished",
  { turn: TurnId },
) {}

/** Why your edit is not allowed right now. Nothing changed. */
export class EditLocked extends Schema.TaggedError<EditLocked>()("EditLocked", {
  reason: Schema.Literals(["turn_running", "agent_mode"]),
}) {}

const inProgress = (latest: Option.Option<Turn>) =>
  Option.filter(latest, (turn): turn is RunningTurn => turn._tag === "running");

export interface TurnStart {
  readonly id: TurnId;
  readonly origin: TurnOrigin;
  readonly by: Principal;
  readonly at: DateTime.Utc;
}

/** Starts a turn, unless the workspace's latest turn is still running. */
export const startTurn = (
  latest: Option.Option<Turn>,
  start: TurnStart,
): Result.Result<RunningTurn, TurnInProgress> =>
  Option.match(inProgress(latest), {
    onSome: (turn) => Result.fail(new TurnInProgress({ turn: turn.id })),
    onNone: () =>
      Result.succeed({
        _tag: "running",
        id: start.id,
        origin: start.origin,
        by: start.by,
        startedAt: start.at,
        cost: Microdollars.make(0),
        failedRuns: 0,
        tools: [],
      }),
  });

/** Adds the cost of one request. A request in flight when the turn ended still counts. */
export const addCost = <T extends Turn>(turn: T, cost: Microdollars): T => ({
  ...turn,
  cost: Microdollars.make(turn.cost + cost),
});

const whileRunning = <A>(
  turn: Turn,
  f: (turn: RunningTurn) => A,
): Result.Result<A, TurnAlreadyFinished> =>
  turn._tag === "running"
    ? Result.succeed(f(turn))
    : Result.fail(new TurnAlreadyFinished({ turn: turn.id }));

const finish = (turn: RunningTurn, end: TurnEnd, at: DateTime.Utc): FinishedTurn => ({
  ...turn,
  _tag: "finished",
  finishedAt: at,
  end,
});

export const recordToolCall = (
  turn: Turn,
  call: ToolCall,
): Result.Result<RunningTurn, TurnAlreadyFinished> =>
  whileRunning(turn, (running) => ({ ...running, tools: [...running.tools, call] }));

/**
 * Counts a failed run the agent started. The agent reads the traceback and tries again,
 * until `maxFailedRuns` have failed and the turn fails.
 */
export const recordFailedRun = (
  turn: Turn,
  at: DateTime.Utc,
): Result.Result<Turn, TurnAlreadyFinished> =>
  whileRunning(turn, (running): Turn => {
    const failedRuns = running.failedRuns + 1;
    return failedRuns >= maxFailedRuns
      ? finish(
          { ...running, failedRuns },
          { _tag: "failed", reason: { _tag: "attempts_exhausted" } },
          at,
        )
      : { ...running, failedRuns };
  });

export const completeTurn = (turn: Turn, at: DateTime.Utc) =>
  whileRunning(turn, (running) => finish(running, { _tag: "completed" }, at));

export const failTurn = (turn: Turn, reason: TurnFailure, at: DateTime.Utc) =>
  whileRunning(turn, (running) => finish(running, { _tag: "failed", reason }, at));

/** Stops a turn you no longer want. Its edits so far are kept, as one unit you can undo. */
export const stopTurn = (turn: Turn, at: DateTime.Utc) =>
  whileRunning(turn, (running) => finish(running, { _tag: "stopped" }, at));

/**
 * Whether you may edit now. While a turn runs every edit of yours is locked, so you and the
 * agent never edit the same thing at once. In Agent mode your code stays read-only between
 * turns too; params, inputs, names and new nodes stay yours.
 */
export const checkYourEdit = (
  mode: AgentMode,
  latest: Option.Option<Turn>,
  edit: "code" | "other",
): Result.Result<void, EditLocked> =>
  Option.isSome(inProgress(latest))
    ? Result.fail(new EditLocked({ reason: "turn_running" }))
    : mode === "agent" && edit === "code"
      ? Result.fail(new EditLocked({ reason: "agent_mode" }))
      : Result.void;

/** Switches between Agent and Manual mode, only between turns. */
export const switchMode = (
  mode: AgentMode,
  latest: Option.Option<Turn>,
): Result.Result<AgentMode, TurnInProgress> =>
  Option.match(inProgress(latest), {
    onSome: (turn) => Result.fail(new TurnInProgress({ turn: turn.id })),
    onNone: () => Result.succeed(mode),
  });
