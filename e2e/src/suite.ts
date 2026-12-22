import { newKey, retried, writing } from "@pokus/cli";
import {
  maxSettleTimeout,
  WorkspaceTitle,
  type CommandRequest,
  type Cursor,
  type NodeKey,
  type PokusClient,
  type WorkspaceEntry,
} from "@pokus/contracts";
import { Config, Context, Effect, Layer, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { clientFor, readTarget, type Target } from "./target.ts";

/** One run of the suite: 8 lowercase characters, in the title of every workspace it makes. */
export const RunId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}$/)).pipe(
  Schema.brand("E2eRunId"),
);
export type RunId = typeof RunId.Type;

/** How the runner hands the run id to the scenarios. */
export const runIdVariable = "POKUS_E2E_RUN_ID";

const titlePrefix = (run: RunId) => `test:${run}:`;

/** What every scenario works with. */
export class Suite extends Context.Service<
  Suite,
  { readonly target: Target; readonly run: RunId; readonly pokus: PokusClient }
>()("pokus/e2e/Suite") {
  /** From the environment `pnpm e2e` sets. Alone, a scenario has no run id and fails here. */
  static readonly layer = Layer.effect(
    Suite,
    Effect.gen(function* () {
      const target = yield* readTarget;
      const run = yield* Config.schema(RunId, runIdVariable);
      return { target, run, pokus: yield* clientFor(target) };
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

const create = Effect.fn("create")(function* (name: string) {
  const { pokus, run } = yield* Suite;
  const title = yield* Schema.decodeUnknownEffect(WorkspaceTitle)(`${titlePrefix(run)}${name}`);
  return yield* writing(yield* newKey, (headers) =>
    pokus.workspaces.create({
      headers,
      payload: { title, seed: Option.none(), prompt: Option.none() },
    }),
  );
});

/** Deletes a workspace, unless the scenario did. */
const remove = Effect.fn("remove")(function* (pokus: PokusClient, entry: WorkspaceEntry) {
  yield* writing(yield* newKey, (headers) =>
    pokus.workspaces.delete({
      headers,
      params: { id: entry.id },
      payload: { confirmation: entry.title },
    }),
  ).pipe(Effect.catchTag("WorkspaceDeleted", () => Effect.void));
});

/** A workspace of the scenario's own, deleted when the scenario ends, however it ends. */
export const testWorkspace = (name: string) =>
  Effect.gen(function* () {
    const { pokus } = yield* Suite;
    const entry = yield* Effect.acquireRelease(create(name), (made) =>
      Effect.orDie(remove(pokus, made)),
    );
    const params = { id: entry.id };
    const command = Effect.fn("command")(function* (payload: CommandRequest) {
      return yield* writing(yield* newKey, (headers) =>
        pokus.edits.command({ params, headers, payload }),
      );
    });
    return {
      entry,
      params,
      command,
      /** Creates a node, and answers with its key. */
      node: (payload: Extract<CommandRequest, { _tag: "create_node" }>) =>
        Effect.flatMap(command(payload), ({ created }) =>
          Option.match(created, {
            onSome: (made): Effect.Effect<NodeKey> =>
              made._tag === "node" ? Effect.succeed(made.key) : Effect.die("not a node"),
            onNone: () => Effect.die("nothing was created"),
          }),
        ),
      /** Waits until every change so far has been worked through. */
      settle: retried(
        pokus.reads.settled({ params, query: { timeout: Option.some(maxSettleTimeout) } }),
      ),
    };
  });

/** Every live workspace of one run. */
const leftOver = Effect.fn("leftOver")(function* (pokus: PokusClient, run: RunId) {
  const found: Array<WorkspaceEntry> = [];
  let cursor = Option.none<Cursor>();
  do {
    const page = yield* retried(
      pokus.workspaces.list({
        query: { status: Option.some("live"), cursor, limit: Option.none() },
      }),
    );
    found.push(...page.items.filter(({ title }) => title.startsWith(titlePrefix(run))));
    cursor = page.next;
  } while (Option.isSome(cursor));
  return found;
});

/**
 * Deletes what a run left behind, because a scenario's process died before it could. It touches
 * only titles with the run's id, and answers with how many there were.
 */
export const sweep = Effect.fn("sweep")(function* (pokus: PokusClient, run: RunId) {
  const left = yield* leftOver(pokus, run);
  yield* Effect.forEach(left, (entry) => remove(pokus, entry));
  return left.length;
});
