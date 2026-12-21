import * as Cloudflare from "@alchemy.run/cloudflare";
import { openWorkspaceObject } from "@pokus/server";
import { Effect, Exit, Layer, Ref, Scope } from "effect";
import {
  deleteEverything,
  objectAlarm,
  sqliteArtifactStore,
  sqliteReceipts,
  sqliteWorkspaceLog,
} from "./object-storage.ts";

/**
 * What a workspace's object does, for every class that hosts one. Its storage is a SQLite
 * log, replayed whenever the object wakes, its artifacts, and the receipts of the API's
 * writes. The workspace's id is the
 * object's name.
 *
 * `call` takes and answers JSON text: see `WorkspaceCall` and `ObjectReply` in the server.
 * `purge` deletes everything the object stored and starts it over, empty.
 */
export const workspaceObject = Effect.gen(function* () {
  const state = yield* Cloudflare.DurableObjectState;
  return Effect.gen(function* () {
    const name = state.id.name;
    if (name === undefined) return yield* Effect.die("a workspace object is reached by its name");
    const storage = Layer.mergeAll(
      sqliteWorkspaceLog(state.storage),
      objectAlarm(state.storage),
      sqliteArtifactStore(state.storage),
      sqliteReceipts(state.storage),
    );
    const openFresh = Effect.gen(function* () {
      const scope = yield* Scope.make();
      const object = yield* openWorkspaceObject(name).pipe(
        Effect.provide(storage),
        Scope.provide(scope),
        Effect.orDie,
      );
      return { object, scope };
    });
    const current = yield* Ref.make(yield* openFresh);
    return {
      call: (json: string) => Effect.flatMap(Ref.get(current), ({ object }) => object.call(json)),
      purge: () =>
        Effect.gen(function* () {
          const { scope } = yield* Ref.get(current);
          yield* Scope.close(scope, Exit.void);
          yield* Effect.orDie(deleteEverything(state.storage));
          yield* Ref.set(current, yield* openFresh);
        }),
      alarm: () => Effect.flatMap(Ref.get(current), ({ object }) => object.alarm),
    };
  });
});

/** One workspace per object, named by its id. */
export default class WorkspaceObject extends Cloudflare.DurableObject<WorkspaceObject>()(
  "WorkspaceObject",
  workspaceObject,
) {}
