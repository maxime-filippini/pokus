import * as Cloudflare from "@alchemy.run/cloudflare";
import { apiPrefix, routes } from "@pokus/server";
import type { HttpEffect } from "alchemy/Http";
import { makeExecutionMemo } from "alchemy/Runtime/ExecutionMemo";
import { Effect } from "effect";
import { HttpRouter } from "effect/http";
import RegistryObject from "./registry-object.ts";
import WorkspaceObject from "./workspace-object.ts";

/**
 * The web app's Vite build, produced by `pnpm build` before Alchemy runs. Absolute, because
 * Alchemy resolves relative asset paths against its working directory, which differs between
 * `pnpm dev` (infra/) and the integration tests (the repository root).
 */
const webBuild = decodeURIComponent(new URL("../../apps/web/dist", import.meta.url).pathname);

/**
 * Cloudflare Worker hosting pokus: the web app's static build, the server's routes under
 * `/api`, and the Durable Objects holding each workspace and the registry.
 *
 * The server's routes know nothing about Cloudflare. This Worker turns them into its Effect
 * `fetch` handler. Bindings, once there are any, become the server's service Layers here.
 */
export default class PokusWorker extends Cloudflare.Worker<PokusWorker>()(
  "PokusWorker",
  {
    main: import.meta.url,
    // The newest date the workerd bundled with Alchemy 2.0.0-beta.88 supports.
    compatibility: { date: "2026-11-24" },
    assets: {
      directory: webBuild,
      // A page load of a deep link gets the app shell. API calls always reach the Worker.
      notFoundHandling: "single-page-application",
      runWorkerFirst: [`${apiPrefix}/*`],
    },
    // Alchemy enables invocation logs and the workers.dev route by default. Anankai's
    // observability and security guides start with both off.
    observability: { enabled: false, logs: { enabled: false, invocationLogs: false } },
    workersDev: false,
  },
  Effect.gen(function* () {
    // Hosts the workspace and registry objects. No route reaches them until the server
    // verifies Cloudflare Access on every request.
    yield* WorkspaceObject;
    yield* RegistryObject;
    // The constructor scope lives as long as the isolate and is never closed, so the
    // router is built per request instead and released when that request settles.
    const router = yield* makeExecutionMemo(HttpRouter.toHttpEffect(routes));
    const fetch: HttpEffect = Effect.flatten(router);
    return { fetch };
  }),
) {}
