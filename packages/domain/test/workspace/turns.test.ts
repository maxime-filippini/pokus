import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option, Result, Schema } from "effect";
import {
  addCost,
  checkYourEdit,
  completeTurn,
  failTurn,
  maxFailedRuns,
  recordFailedRun,
  recordToolCall,
  startTurn,
  stopTurn,
  switchMode,
  TurnId,
  fromDollars,
  type RunningTurn,
  type Turn,
} from "../../src/index.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-12-20T${time}Z`);
const id = Schema.decodeUnknownSync(TurnId)("t_01jfq3w8x2v6k9m4p7r5t0yzab");
const dollars = (amount: number) => Result.getOrThrow(fromDollars(amount));

const running: RunningTurn = Result.getOrThrow(
  startTurn(Option.none(), { by: "owner", id, origin: { _tag: "chat" }, at: at("10:00:00") }),
);
const finished: Turn = Result.getOrThrow(completeTurn(running, at("10:01:00")));

const tagOf = <E extends { readonly _tag: string }>(result: Result.Result<unknown, E>) =>
  Result.getFailure(result).pipe(Option.map((error) => error._tag));

describe("starting a turn", () => {
  it("starts with no cost, no tool calls and no failed runs", () => {
    expect(running).toMatchObject({ _tag: "running", cost: 0, failedRuns: 0, tools: [] });
  });

  it("refuses a second turn while one is running, and allows one after it ends", () => {
    const next = {
      id,
      origin: { _tag: "chat" } as const,
      by: "owner" as const,
      at: at("10:02:00"),
    };
    expect(tagOf(startTurn(Option.some(running), next))).toEqual(Option.some("TurnInProgress"));
    expect(Result.isSuccess(startTurn(Option.some(finished), next))).toBe(true);
  });
});

describe("during a turn", () => {
  it("adds up its cost, even after it ends", () => {
    const costed = addCost(addCost(running, dollars(0.012)), dollars(0.003));
    expect(costed.cost).toBe(15_000);
    expect(addCost(finished, dollars(0.001)).cost).toBe(1_000);
  });

  it("records tool calls, with the reason a refused one was refused", () => {
    const called = Result.getOrThrow(
      recordToolCall(running, {
        tool: "set_param",
        at: at("10:00:10"),
        refused: Option.some("n_rows allows at most 1000"),
      }),
    );
    expect(called.tools.map((call) => call.tool)).toEqual(["set_param"]);
    expect(
      tagOf(
        recordToolCall(finished, { tool: "run_node", at: at("10:02:00"), refused: Option.none() }),
      ),
    ).toEqual(Option.some("TurnAlreadyFinished"));
  });

  it(`fails the turn once ${maxFailedRuns} of its runs have failed`, () => {
    const once = Result.getOrThrow(recordFailedRun(running, at("10:00:20")));
    const twice = Result.getOrThrow(recordFailedRun(once, at("10:00:30")));
    const thrice = Result.getOrThrow(recordFailedRun(twice, at("10:00:40")));
    expect([once._tag, twice._tag]).toEqual(["running", "running"]);
    expect(thrice).toMatchObject({
      _tag: "finished",
      end: { _tag: "failed", reason: { _tag: "attempts_exhausted" } },
    });
  });
});

describe("ending a turn", () => {
  it("completes, fails or stops a running turn, once", () => {
    expect(finished).toMatchObject({ _tag: "finished", end: { _tag: "completed" } });
    const failed = failTurn(running, { _tag: "spend_limit" }, at("10:00:50"));
    expect(Result.map(failed, (turn) => turn.end)).toEqual(
      Result.succeed({ _tag: "failed", reason: { _tag: "spend_limit" } }),
    );
    expect(tagOf(stopTurn(finished, at("10:02:00")))).toEqual(Option.some("TurnAlreadyFinished"));
  });
});

describe("what you can edit", () => {
  it("locks every edit of yours while a turn runs", () => {
    expect(tagOf(checkYourEdit("manual", Option.some(running), "other"))).toEqual(
      Option.some("EditLocked"),
    );
  });

  it("keeps code read-only in Agent mode, and everything else editable between turns", () => {
    expect(tagOf(checkYourEdit("agent", Option.some(finished), "code"))).toEqual(
      Option.some("EditLocked"),
    );
    expect(Result.isSuccess(checkYourEdit("agent", Option.some(finished), "other"))).toBe(true);
    expect(Result.isSuccess(checkYourEdit("manual", Option.none(), "code"))).toBe(true);
  });

  it("switches mode only between turns", () => {
    expect(tagOf(switchMode("agent", Option.some(running)))).toEqual(Option.some("TurnInProgress"));
    expect(switchMode("agent", Option.some(finished))).toEqual(Result.succeed("agent"));
  });
});
