import { AgentUnavailable, PokusApi } from "@pokus/contracts";
import { FinishedTurn } from "@pokus/domain";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { authorizeOn, keyedWrite, onWorkspace, RequestKey } from "./handling.ts";

/** Handlers of the contract's `turns` group. */
export const TurnsLive = HttpApiBuilder.group(PokusApi, "turns", (handlers) =>
  handlers
    .handle("start", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        // No agent loop drives a turn yet: one started now would hold your edits forever.
        return yield* Effect.fail(new AgentUnavailable({ reason: "not_configured" }));
      }),
    )
    .handle("stop", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* keyedWrite(
          "TurnNotFound",
          "TurnAlreadyFinished",
        )(
          onWorkspace(
            params.id,
            { _tag: "stop_turn", turn: params.turn, key: yield* RequestKey },
            FinishedTurn,
          ),
        );
      }),
    ),
);
