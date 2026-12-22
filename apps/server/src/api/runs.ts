import { PokusApi, RunView } from "@pokus/contracts";
import { RunId } from "@pokus/domain";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { authorizeOn, keyedWrite, onWorkspace, RequestKey } from "./handling.ts";

/** Handlers of the contract's `runs` group. */
export const RunsLive = HttpApiBuilder.group(PokusApi, "runs", (handlers) =>
  handlers
    .handle("request", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        const run = yield* keyedWrite(
          "NotFound",
          "InputsMissing",
        )(
          onWorkspace(
            params.id,
            { _tag: "request_run", node: params.node, key: yield* RequestKey },
            RunId,
          ),
        );
        return { run };
      }),
    )
    .handle("stop", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* keyedWrite(
          "RunNotFound",
          "RunAlreadyFinished",
        )(
          onWorkspace(
            params.id,
            { _tag: "stop_run", run: params.run, key: yield* RequestKey },
            RunView,
          ),
        );
      }),
    ),
);
