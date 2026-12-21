import { Layer } from "effect";
import type { HttpRouter } from "effect/http";

/**
 * Path prefix of every server route. The host serves the web app's assets everywhere else,
 * so this prefix must stay in step with the Worker's `runWorkerFirst` rule in `infra/`.
 */
export const apiPrefix = "/api";

/**
 * HTTP routes of the pokus server, built with `effect/http`.
 *
 * Hosts turn this Layer into a handler, for example with `HttpRouter.toHttpEffect` or
 * `HttpRouter.toWebHandler`. Deliberately empty, so every request answers 404. Verify the
 * Cloudflare Access assertion on every request, WebSocket upgrades included, before adding
 * the first route.
 */
export const routes: Layer.Layer<never, never, HttpRouter.HttpRouter> = Layer.empty;

export * from "./registry-object.ts";
export * from "./workspace-object.ts";
