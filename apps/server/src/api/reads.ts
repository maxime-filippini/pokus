import {
  ChartResponse,
  Cursor,
  DatasetPreview,
  defaultSettleTimeout,
  GraphView,
  NodeDetail,
  PokusApi,
  RunLogView,
  WorkspaceSummary,
} from "@pokus/contracts";
import { HistoryEvent } from "@pokus/domain";
import { Duration, Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { ArtifactBytesJson, HistoryPageSchema } from "../workspace-object.ts";
import { authorizeOn, declaring, onWorkspace } from "./handling.ts";
import { beforeOf, defaultPageSize } from "./pages.ts";

/** Handlers of the contract's `reads` group. */
export const ReadsLive = HttpApiBuilder.group(PokusApi, "reads", (handlers) =>
  handlers
    .handle("summary", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* declaring(
          [],
          false,
        )(onWorkspace(params.id, { _tag: "summary" }, WorkspaceSummary));
      }),
    )
    .handle("settled", ({ endpoint, params, query }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        const timeout = Duration.toMillis(
          Option.getOrElse(query.timeout, () => defaultSettleTimeout),
        );
        return yield* declaring(
          ["NotSettled"],
          false,
        )(onWorkspace(params.id, { _tag: "settled", timeout }, WorkspaceSummary));
      }),
    )
    .handle("node", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* declaring(
          ["NotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "node", node: params.node }, NodeDetail));
      }),
    )
    .handle("runLog", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* declaring(
          ["RunNotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "run_log", run: params.run }, RunLogView));
      }),
    )
    .handle("preview", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* declaring(
          ["DatasetNotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "preview", dataset: params.name }, DatasetPreview));
      }),
    )
    .handle("chart", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* declaring(
          ["NotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "chart", node: params.node }, ChartResponse));
      }),
    )
    .handle("artifact", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* declaring(
          ["ArtifactNotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "artifact", hash: params.hash }, ArtifactBytesJson));
      }),
    )
    .handle("graph", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* declaring([], false)(onWorkspace(params.id, { _tag: "graph" }, GraphView));
      }),
    )
    .handle("history", ({ endpoint, params, query }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        const before = yield* beforeOf(query.cursor);
        const page = yield* declaring(
          [],
          false,
        )(
          onWorkspace(
            params.id,
            {
              _tag: "history",
              node: query.node,
              actor: query.actor,
              turn: query.turn,
              before,
              limit: Option.getOrElse(query.limit, () => defaultPageSize),
            },
            HistoryPageSchema,
          ),
        );
        return {
          items: page.items,
          next: Option.map(page.next, (seq) => Cursor.make(`h${seq}`)),
        };
      }),
    )
    .handle("historyEvent", ({ endpoint, params }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        return yield* declaring(
          ["EventNotFound"],
          false,
        )(onWorkspace(params.id, { _tag: "history_event", seq: params.seq }, HistoryEvent));
      }),
    ),
);
