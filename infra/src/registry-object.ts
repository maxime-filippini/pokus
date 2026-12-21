import * as Cloudflare from "@alchemy.run/cloudflare";
import { openRegistryObject, StorageFailure, WorkspacePurger } from "@pokus/server";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Effect, Layer } from "effect";
import { objectAlarm, sqliteReceipts, sqliteRegistryStore } from "./object-storage.ts";
import WorkspaceObject from "./workspace-object.ts";

/** The name of the one registry object. */
export const registryName = "registry";

/**
 * The registry of every workspace, in one object named `registry`. Its alarm purges deleted
 * workspaces once their recovery period is over, by asking each one's object to delete its
 * storage.
 */
export default class RegistryObject extends Cloudflare.DurableObject<RegistryObject>()(
  "RegistryObject",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const workspaces = yield* WorkspaceObject;
    return Effect.gen(function* () {
      const runtime = yield* RuntimeContext;
      const purger = Layer.succeed(
        WorkspacePurger,
        WorkspacePurger.of({
          purge: (workspace) =>
            workspaces
              .getByName(workspace)
              .purge()
              .pipe(
                Effect.provideService(RuntimeContext, runtime),
                Effect.catchDefect((defect) =>
                  Effect.fail(
                    new StorageFailure({ operation: "purge a workspace", reason: String(defect) }),
                  ),
                ),
              ),
        }),
      );
      const registry = yield* openRegistryObject.pipe(
        Effect.provide(
          Layer.mergeAll(
            sqliteRegistryStore(state.storage),
            sqliteReceipts(state.storage),
            objectAlarm(state.storage),
            purger,
          ),
        ),
        Effect.orDie,
      );
      return {
        call: (json: string) => registry.call(json),
        alarm: () => registry.alarm,
      };
    });
  }),
) {}
