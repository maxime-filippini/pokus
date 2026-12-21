import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  AccessIdentity,
  accessKeysFromTeam,
  AccessSettings,
  apiPrefix,
  deploymentOf,
  identityFor,
  ObjectUnreachable,
  Objects,
  routes,
  ServedDeployment,
} from "@pokus/server";
import * as Alchemy from "alchemy";
import type { HttpEffect } from "alchemy/Http";
import { makeExecutionMemo } from "alchemy/Runtime/ExecutionMemo";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Cause, Config, Effect, Layer, Option, Schema } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import LedgerObject, { ledgerName } from "./ledger-object.ts";
import RegistryObject, { registryName } from "./registry-object.ts";
import WorkspaceObject from "./workspace-object.ts";

/**
 * Access settings of a deployed stage, bound as secrets at deploy time. A deploy without
 * them fails. Local stages never read them.
 */
const accessSettings = Config.all({
  teamDomain: Config.String("POKUS_ACCESS_TEAM_DOMAIN"),
  audience: Config.String("POKUS_ACCESS_AUDIENCE"),
  ownerEmail: Config.String("POKUS_OWNER_EMAIL"),
  automationClientId: Config.String("POKUS_AUTOMATION_CLIENT_ID"),
}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(AccessSettings)), Effect.orDie);

/** Reports anything an object call throws or fails with as the object being unreachable. */
const reaching = <E>(call: Effect.Effect<string, E>) =>
  call.pipe(
    Effect.catchCause((cause) =>
      Effect.fail(new ObjectUnreachable({ reason: Cause.pretty(cause) })),
    ),
  );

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
 * `fetch` handler and gives them what they need: how to prove who sent a request, which
 * depends on the stage, and the objects, reached over Durable Object RPC.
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
    const workspaces = yield* WorkspaceObject;
    const registry = yield* RegistryObject;
    const ledger = yield* LedgerObject;
    const deployment = deploymentOf(yield* Alchemy.Stage);
    const settings = deployment === "local" ? Option.none() : Option.some(yield* accessSettings);
    // Built once per isolate, so the cached signing keys outlive a request.
    const identity = yield* Effect.provide(
      AccessIdentity,
      identityFor(deployment, settings, (each) => accessKeysFromTeam(each.teamDomain)).pipe(
        Layer.provide(FetchHttpClient.layer),
      ),
    );
    // The constructor scope lives as long as the isolate and is never closed, so the
    // router is built per request instead and released when that request settles.
    const router = yield* makeExecutionMemo(HttpRouter.toHttpEffect(routes));
    const fetch: HttpEffect<RuntimeContext> = Effect.gen(function* () {
      const runtime = yield* RuntimeContext;
      const reach = (call: Effect.Effect<string, unknown, RuntimeContext>) =>
        reaching(Effect.provideService(call, RuntimeContext, runtime));
      const objects = Objects.of({
        workspace: (id, json) => reach(workspaces.getByName(id).call(json)),
        registry: (json) => reach(registry.getByName(registryName).call(json)),
        ledger: (json) => reach(ledger.getByName(ledgerName).call(json)),
      });
      return yield* Effect.flatten(router).pipe(
        Effect.provideService(AccessIdentity, identity),
        Effect.provideService(Objects, objects),
        Effect.provideService(ServedDeployment, deployment),
      );
    });
    return { fetch };
  }),
) {}
