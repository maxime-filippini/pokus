import { AgentUnavailable, PokusApi } from "@pokus/contracts";
import { Seed, WorkspaceEntry } from "@pokus/domain";
import { Effect, Option, Random, Schema } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { reaches } from "../authorization.ts";
import {
  authorize,
  authorizeOn,
  declaring,
  entryFor,
  keyedWrite,
  onRegistry,
  onWorkspace,
  RequestKey,
} from "./handling.ts";
import { pageOf } from "./pages.ts";

/** Handlers of the contract's `workspaces` group. */
export const WorkspacesLive = HttpApiBuilder.group(PokusApi, "workspaces", (handlers) =>
  handlers
    .handle("list", ({ query }) =>
      Effect.gen(function* () {
        const principal = yield* authorize("workspaces.list");
        const status = Option.getOrElse(query.status, () => "live" as const);
        const entries = yield* declaring(
          [],
          false,
        )(onRegistry({ _tag: "entries" }, Schema.Array(WorkspaceEntry)));
        const listed = entries
          .filter((entry) => entry._tag === status && reaches(principal, entry))
          .toSorted((a, b) => {
            const at = (entry: WorkspaceEntry) =>
              entry._tag === "deleted"
                ? entry.deletedAt.epochMilliseconds
                : entry.createdAt.epochMilliseconds;
            return at(b) - at(a);
          });
        return yield* pageOf(listed, (entry) => entry.id, query.cursor, query.limit);
      }),
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const principal = yield* authorize("workspaces.create");
        // The agent's first turn does not exist yet, so a domain prompt cannot be honoured.
        if (Option.isSome(payload.prompt))
          return yield* Effect.fail(new AgentUnavailable({ reason: "not_configured" }));
        const seed = yield* Option.match(payload.seed, {
          onSome: Effect.succeed,
          onNone: () => Effect.map(Random.nextIntBetween(0, 2 ** 31), (each) => Seed.make(each)),
        });
        const key = yield* RequestKey;
        const entry = yield* keyedWrite("TitleTaken")(
          onRegistry({ _tag: "create", title: payload.title, by: principal, key }, WorkspaceEntry),
        );
        // A retry gets the entry back from the registry's receipt and finishes the creation
        // the first attempt may not have reached.
        yield* declaring(
          [],
          true,
        )(
          Effect.catchTag(
            onWorkspace(entry.id, { _tag: "create", seed, mode: "manual" }, Schema.Null),
            "WorkspaceAlreadyCreated",
            () => Effect.succeed(null),
          ),
        );
        return entry;
      }),
    )
    .handle("rename", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* authorizeOn("workspaces.rename", params.id);
        const key = yield* RequestKey;
        return yield* keyedWrite(
          "TitleTaken",
          "WorkspaceNotFound",
          "WorkspaceDeleted",
        )(
          onRegistry(
            { _tag: "rename", workspace: params.id, title: payload.title, key },
            WorkspaceEntry,
          ),
        );
      }),
    )
    .handle("delete", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* authorizeOn("workspaces.delete", params.id);
        const key = yield* RequestKey;
        return yield* keyedWrite(
          "ConfirmationMismatch",
          "WorkspaceNotFound",
          "WorkspaceDeleted",
        )(
          onRegistry(
            { _tag: "delete", workspace: params.id, confirmation: payload.confirmation, key },
            WorkspaceEntry,
          ),
        );
      }),
    )
    .handle("restore", ({ params }) =>
      Effect.gen(function* () {
        const principal = yield* authorize("workspaces.restore");
        yield* entryFor(principal, params.id);
        const key = yield* RequestKey;
        return yield* keyedWrite(
          "WorkspaceNotFound",
          "WorkspaceNotDeleted",
          "RecoveryExpired",
          "TitleTaken",
        )(onRegistry({ _tag: "restore", workspace: params.id, key }, WorkspaceEntry));
      }),
    )
    .handle("purge", ({ params }) =>
      Effect.gen(function* () {
        const principal = yield* authorize("workspaces.purge");
        yield* entryFor(principal, params.id);
        yield* keyedWrite(
          "WorkspaceNotFound",
          "WorkspaceNotDeleted",
          "NotDueForPurge",
        )(onRegistry({ _tag: "purge", workspace: params.id, key: yield* RequestKey }, Schema.Void));
      }),
    ),
);
