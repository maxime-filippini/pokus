import * as Cloudflare from "@alchemy.run/cloudflare";
import { openLedgerObject } from "@pokus/server";
import { Effect } from "effect";
import { sqliteLedgerRows } from "./object-storage.ts";

/** The name of the one ledger object. */
export const ledgerName = "ledger";

/**
 * The idempotency ledger, in one object named `ledger`. It takes one call at a time, so two
 * requests with the same key never both run. `call` takes and answers JSON text: see
 * `LedgerCall` and `ObjectReply` in the server.
 */
export default class LedgerObject extends Cloudflare.DurableObject<LedgerObject>()(
  "LedgerObject",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const ledger = yield* openLedgerObject.pipe(
        Effect.provide(sqliteLedgerRows(state.storage)),
        Effect.orDie,
      );
      return { call: (json: string) => ledger.call(json) };
    });
  }),
) {}
