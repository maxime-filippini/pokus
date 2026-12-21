/**
 * Path prefix of every server route. The host serves the web app's assets everywhere else,
 * so this prefix must stay in step with the Worker's `runWorkerFirst` rule in `infra/`.
 */
export const apiPrefix = "/api";

export * from "./access.ts";
export * from "./api.ts";
export * from "./authorization.ts";
export * from "./objects.ts";
export * from "./receipts.ts";
export * from "./registry-object.ts";
export * from "./workspace-object.ts";

/**
 * The API contract and its typed client, for hosts that drive the server as a client does,
 * such as `infra/`'s integration test, which may import only this app.
 */
export * as contracts from "@pokus/contracts";
