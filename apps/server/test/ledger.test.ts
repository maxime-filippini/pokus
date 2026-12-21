import { describe, expect, it } from "@effect/vitest";
import { IdempotencyKey } from "@pokus/contracts";
import { Effect, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  keyLease,
  keyLifetime,
  memoryLedgerRows,
  openLedger,
  type LedgerScope,
} from "../src/index.ts";

const scope: LedgerScope = {
  principal: "owner",
  operation: "POST /api/v1/workspaces",
  key: IdempotencyKey.make("ledger-key-000000001"),
};
const digest = (digit: string) => digit.repeat(64);
const reply = { status: 201, contentType: Option.some("application/json"), body: "{}" };

describe("the idempotency ledger", () => {
  it.effect("holds a key while its request runs, and lets a retry take over a lapsed one", () =>
    Effect.gen(function* () {
      const ledger = yield* Effect.provide(openLedger, memoryLedgerRows);
      expect(yield* ledger.begin(scope, digest("a"))).toEqual({ _tag: "fresh" });
      expect(yield* ledger.begin(scope, digest("a"))).toEqual({ _tag: "in_flight" });
      expect(yield* ledger.begin(scope, digest("b"))).toEqual({ _tag: "reused" });
      // Another principal's key of the same text is its own.
      expect(yield* ledger.begin({ ...scope, principal: "automation" }, digest("b"))).toEqual({
        _tag: "fresh",
      });

      yield* TestClock.adjust(keyLease);
      expect(yield* ledger.begin(scope, digest("a"))).toEqual({ _tag: "fresh" });
      yield* ledger.finish(scope, reply);
      expect(yield* ledger.begin(scope, digest("a"))).toEqual({ _tag: "replay", reply });

      yield* TestClock.adjust(keyLifetime);
      expect(yield* ledger.begin(scope, digest("b"))).toEqual({ _tag: "fresh" });
      yield* ledger.release(scope);
      expect(yield* ledger.begin(scope, digest("c"))).toEqual({ _tag: "fresh" });
    }),
  );
});
