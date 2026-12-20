import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { workspaceObject } from "../src/workspace-object.ts";

/**
 * A workspace object that the integration test can restart. It behaves as `WorkspaceObject`
 * does, and adds `instance`, which differs in every isolate, and `restart`, which resets the
 * object as the platform does when it evicts one.
 */
export class ReplayObject extends Cloudflare.DurableObject<ReplayObject>()(
  "ReplayObject",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const workspace = yield* workspaceObject;
    return Effect.gen(function* () {
      const instance = crypto.randomUUID();
      const object = yield* workspace;
      return {
        ...object,
        instance: () => Effect.succeed(instance),
        restart: () => state.abort("restarted by the integration test"),
      };
    });
  }),
) {}

const route = /^\/objects\/([^/]+)\/(call|instance|restart)$/;

/**
 * A Worker for the integration test only, deployed to local `test-*` stages. It passes
 * `POST /objects/:name/call` bodies to the named object, and reads or restarts its instance.
 */
export default class ReplayWorker extends Cloudflare.Worker<ReplayWorker>()(
  "ReplayWorker",
  {
    main: import.meta.url,
    compatibility: { date: "2026-11-24" },
    observability: { enabled: false, logs: { enabled: false, invocationLogs: false } },
    workersDev: false,
  },
  Effect.gen(function* () {
    const objects = yield* ReplayObject;
    const fetch = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const match = route.exec(new URL(request.url, "http://local").pathname);
      if (match === null || request.method !== "POST")
        return HttpServerResponse.empty({ status: 404 });
      const object = objects.getByName(match[1] ?? "");
      switch (match[2]) {
        case "call":
          return HttpServerResponse.text(yield* object.call(yield* Effect.orDie(request.text)));
        case "instance":
          return HttpServerResponse.text(yield* object.instance());
        default:
          // Resetting the object fails the call that asked for it.
          yield* Effect.exit(object.restart());
          return HttpServerResponse.empty({ status: 204 });
      }
    });
    return { fetch };
  }),
) {}
