import {
  manualAlarm,
  memoryArtifactStore,
  memoryPurger,
  memoryReceipts,
  memoryRegistryStore,
  memoryStorage,
  memoryWorkspaceLog,
} from "@pokus/application";
import { pokusClient } from "@pokus/contracts";
import type { WorkspaceId } from "@pokus/domain";
import { Effect, Layer, Option, Scope, Semaphore } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import {
  AccessKeys,
  assertionHeader,
  localPrincipalHeader,
  identityFor,
  Objects,
  ObjectUnreachable,
  openRegistryObject,
  openWorkspaceObject,
  routes,
  ServedDeployment,
  type AccessSettings,
  type Deployment,
  type SigningKeys,
} from "../src/index.ts";

/**
 * How many of the next workspace replies to lose. A lost reply is lost after the object made
 * the change, as a dropped connection loses one.
 */
export interface ReplyLoss {
  next: number;
}

/** Every object pokus holds, in memory, as the Worker reaches them over RPC. */
export const memoryObjects = (loss: ReplyLoss = { next: 0 }) =>
  Layer.effect(
    Objects,
    Effect.gen(function* () {
      const storage = yield* memoryStorage;
      const scope = yield* Effect.scope;
      const alarm = yield* manualAlarm;
      const registry = yield* openRegistryObject.pipe(
        Effect.provide(
          Layer.mergeAll(
            memoryRegistryStore(storage),
            memoryReceipts(storage),
            alarm.layer,
            memoryPurger(storage),
          ),
        ),
      );
      const opened = new Map<WorkspaceId, (json: string) => Effect.Effect<string>>();
      const opening = yield* Semaphore.make(1);
      const workspace = (id: WorkspaceId) =>
        opening.withPermits(1)(
          Effect.gen(function* () {
            const known = opened.get(id);
            if (known !== undefined) return known;
            const objectAlarm = yield* manualAlarm;
            const object = yield* openWorkspaceObject(id).pipe(
              Effect.provide(
                Layer.mergeAll(
                  memoryWorkspaceLog(storage, id),
                  memoryReceipts(storage),
                  objectAlarm.layer,
                  memoryArtifactStore(storage),
                ),
              ),
              Scope.provide(scope),
              Effect.orDie,
            );
            opened.set(id, object.call);
            return object.call;
          }),
        );
      const losing = Effect.suspend(() => {
        if (loss.next === 0) return Effect.void;
        loss.next -= 1;
        return Effect.fail(new ObjectUnreachable({ reason: "the reply was lost" }));
      });
      return Objects.of({
        workspace: (id, json) =>
          Effect.flatMap(workspace(id), (call) => Effect.tap(call(json), () => losing)),
        registry: registry.call,
      });
    }),
  );

export const settings: AccessSettings = {
  teamDomain: "https://pokus-test.cloudflareaccess.com",
  audience: "a".repeat(64),
  ownerEmail: "owner@example.com",
  automationClientId: `${"0".repeat(32)}.access`,
};

/** A signing key, as Access would hold one, and the public half it publishes. */
export const signingKey = (kid: string) =>
  Effect.promise(async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
    const jwk = await exportJWK(publicKey);
    return {
      kid,
      privateKey,
      published: { kty: "RSA" as const, kid, n: jwk.n ?? "", e: jwk.e ?? "" },
    };
  });
export type SigningKey = Effect.Success<ReturnType<typeof signingKey>>;

/** Signs an assertion as Access does: an hour long, for this app, unless the claims say. */
export const assertion = (
  key: SigningKey,
  claims: JWTPayload,
  options: { readonly expires?: string | number } = {},
) =>
  Effect.promise(() =>
    new SignJWT({
      iss: settings.teamDomain,
      aud: [settings.audience],
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: key.kid })
      .setIssuedAt()
      .setExpirationTime(options.expires ?? "1h")
      .sign(key.privateKey),
  );

/** Keys served from a list the test can change, counting fetches. */
export const servedKeys = (published: { keys: SigningKeys["keys"]; fetches: number }) =>
  Layer.succeed(
    AccessKeys,
    AccessKeys.of({
      fetch: Effect.sync(() => {
        published.fetches += 1;
        return { keys: published.keys };
      }),
    }),
  );

/** The server's routes as a web handler, on in-memory objects. */
export const serve = (
  deployment: Deployment,
  keys: Layer.Layer<AccessKeys> = servedKeys({ keys: [], fetches: 0 }),
  stage: { readonly settings: boolean } = { settings: true },
  loss: ReplyLoss = { next: 0 },
) =>
  HttpRouter.toWebHandler(
    routes.pipe(
      Layer.provide(
        Layer.mergeAll(
          identityFor(
            deployment,
            stage.settings ? Option.some(settings) : Option.none(),
            () => keys,
          ),
          memoryObjects(loss),
          Layer.succeed(ServedDeployment, deployment),
        ),
      ),
    ),
    { disableLogger: true },
  );

export type Served = ReturnType<typeof serve>;

/** What a caller presents: an Access assertion, a local principal, or neither. */
export type Presented = Partial<{
  readonly [assertionHeader]: string;
  readonly [localPrincipalHeader]: string;
}>;

/** A typed client that reaches the handler in-process, presenting these headers. */
export const clientOf = (served: Served, headers: Presented = {}) =>
  pokusClient({ baseUrl: "http://pokus.test" }).pipe(
    Effect.provide(
      Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, (client) =>
          HttpClient.mapRequest(client, HttpClientRequest.setHeaders(headers)),
        ),
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch, (input: RequestInfo | URL, init?: RequestInit) =>
            served.handler(new Request(input, init)),
          ),
        ),
      ),
    ),
  );
