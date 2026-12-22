import { webCryptoHasher } from "@pokus/application";
import { PokusApi } from "@pokus/contracts";
import { Layer } from "effect";
import { HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { EditsLive } from "./api/edits.ts";
import { guard } from "./api/guard.ts";
import { ReadsLive } from "./api/reads.ts";
import { RunsLive } from "./api/runs.ts";
import { TurnsLive } from "./api/turns.ts";
import { WorkspacesLive } from "./api/workspaces.ts";

export { RequestKey, ServedDeployment } from "./api/handling.ts";

/**
 * HTTP routes of the pokus server: the `PokusApi` contract under `/api/v1`, behind the guard.
 *
 * Hosts turn this Layer into a handler, with `HttpRouter.toHttpEffect` or
 * `HttpRouter.toWebHandler`, and provide how requests are identified, the objects that hold
 * the state, and the deployment.
 */
export const routes = HttpApiBuilder.layer(PokusApi).pipe(
  Layer.provide(Layer.mergeAll(WorkspacesLive, EditsLive, RunsLive, TurnsLive, ReadsLive)),
  Layer.provide(guard),
  Layer.provide(webCryptoHasher),
  Layer.provide(HttpServer.layerServices),
);
