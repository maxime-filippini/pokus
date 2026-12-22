import { Forbidden, Unauthenticated } from "@pokus/contracts";
import type { Principal } from "@pokus/domain";
import { Clock, Context, Duration, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import { HttpClient, HttpClientResponse, type HttpServerRequest } from "effect/http";
import { createLocalJWKSet, errors, jwtVerify } from "jose";

/**
 * Who sent the request being served, once Access proved it. Request-local: the guard
 * provides it to each request, and nothing long-lived ever holds one.
 */
export class Caller extends Context.Service<Caller, { readonly principal: Principal }>()(
  "pokus/server/Caller",
) {}

/**
 * Where a build runs, from its Alchemy stage:
 *
 * - `local`: `alchemy dev` on stage `local` or `test-*`. Synthetic data, local state.
 * - `preview`: a remote stage named `preview` or `preview-*`, with synthetic data.
 * - `production`: every other stage name, including ones nobody planned for.
 */
export const Deployment = Schema.Literals(["local", "preview", "production"]);
export type Deployment = typeof Deployment.Type;

/** Stages the infra stack runs only under `alchemy dev`. */
export const localStage = /^(local|test-[a-z0-9-]+)$/;
const previewStage = /^preview(-[a-z0-9-]+)?$/;

/** The deployment a stage is. An unknown stage is production, the strictest. */
export const deploymentOf = (stage: string): Deployment =>
  localStage.test(stage) ? "local" : previewStage.test(stage) ? "preview" : "production";

/**
 * The one Access application pokus answers to on a deployed stage, from the Worker's
 * configuration. None of it is secret: the service token's secret never reaches the Worker.
 */
export const AccessSettings = Schema.Struct({
  /** The team's Access domain, which issues the assertions: `https://<team>.cloudflareaccess.com`. */
  teamDomain: Schema.String.check(
    Schema.isPattern(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/),
  ),
  /** The application's audience tag. */
  audience: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  /** The one email Access lets in as the owner. */
  ownerEmail: Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+$/), Schema.isMaxLength(254)),
  /** The client id of this stage's service token, which Access puts in `common_name`. */
  automationClientId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}\.access$/)),
});
export type AccessSettings = typeof AccessSettings.Type;

/** One RSA signing key as Access publishes it. Other fields are ignored. */
const SigningKey = Schema.Struct({
  kty: Schema.Literal("RSA"),
  kid: Schema.String,
  n: Schema.String,
  e: Schema.String,
});

/** The team's signing keys, as Access publishes them. */
export const SigningKeys = Schema.Struct({ keys: Schema.Array(SigningKey) });
export type SigningKeys = typeof SigningKeys.Type;

/** The keys could not be fetched or read. Requests fail closed meanwhile. */
export class SigningKeysUnavailable extends Schema.TaggedError<SigningKeysUnavailable>()(
  "SigningKeysUnavailable",
  { reason: Schema.String },
) {}

/** Where the team's current signing keys come from. */
export class AccessKeys extends Context.Service<
  AccessKeys,
  { readonly fetch: Effect.Effect<SigningKeys, SigningKeysUnavailable> }
>()("pokus/server/AccessKeys") {}

/** Fetches the keys from the team's `/cdn-cgi/access/certs`, within 5 seconds. */
export const accessKeysFromTeam = (teamDomain: string) =>
  Layer.effect(
    AccessKeys,
    Effect.map(HttpClient.HttpClient, (client) =>
      AccessKeys.of({
        fetch: client.get(`${teamDomain}/cdn-cgi/access/certs`).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(SigningKeys)),
          Effect.timeout(Duration.seconds(5)),
          Effect.mapError((error) => new SigningKeysUnavailable({ reason: error.message })),
        ),
      }),
    ),
  );

/** Proves who sent a request, or refuses it. */
export class AccessIdentity extends Context.Service<
  AccessIdentity,
  {
    readonly identify: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<Principal, Unauthenticated | Forbidden>;
  }
>()("pokus/server/AccessIdentity") {}

/** The header Access adds to every request it lets through. */
export const assertionHeader = "cf-access-jwt-assertion";

/**
 * The least time between two fetches of the keys. A token naming an unknown key refetches
 * them, so forged key ids cannot make every request reach the team's domain.
 */
export const keysRefetchCooldown = Duration.seconds(30);

const Claims = Schema.Struct({
  email: Schema.OptionFromOptionalKey(Schema.String),
  common_name: Schema.OptionFromOptionalKey(Schema.String),
});
type Claims = typeof Claims.Type;
const decodeClaims = Schema.decodeUnknownOption(Claims);

/** The principal a verified token is: the owner's email, or this stage's service token. */
const principalOf = (
  settings: AccessSettings,
  { email, common_name }: Claims,
): Option.Option<Principal> => {
  if (Option.exists(email, (each) => each.toLowerCase() === settings.ownerEmail.toLowerCase()))
    return Option.some("owner");
  if (Option.isNone(email) && Option.contains(common_name, settings.automationClientId))
    return Option.some("automation");
  return Option.none();
};

type Verified =
  | { readonly _tag: "verified"; readonly claims: Claims }
  | { readonly _tag: "unknown_key" }
  | { readonly _tag: "invalid" };

/**
 * Verifies `Cf-Access-Jwt-Assertion` on every request: RS256 only, signed by one of the
 * team's keys, from the team's issuer, for this application's audience, within `nbf` and
 * `exp`, which it must have. Anything else fails closed with `Unauthenticated`. A valid
 * token for anyone but the owner or this stage's service token is `Forbidden`.
 *
 * Keys are cached for the isolate's life and fetched again when a token names a key the
 * cache lacks, as happens after Access rotates them, at most once per cooldown.
 */
export const accessIdentity = (settings: AccessSettings) =>
  Layer.effect(
    AccessIdentity,
    Effect.gen(function* () {
      const source = yield* AccessKeys;
      const cache = yield* Ref.make(Option.none<{ keys: SigningKeys; at: number }>());
      const fetching = yield* Semaphore.make(1);

      /** The cached keys, fetched first if there are none or `refresh` and the cooldown passed. */
      const keys = (refresh: boolean) =>
        fetching.withPermits(1)(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const cached = yield* Ref.get(cache);
            const fresh = Option.exists(
              cached,
              (each) => !refresh || now - each.at < Duration.toMillis(keysRefetchCooldown),
            );
            if (fresh && Option.isSome(cached)) return cached.value.keys;
            const fetched = yield* source.fetch;
            yield* Ref.set(cache, Option.some({ keys: fetched, at: now }));
            return fetched;
          }),
        );

      const verify = (token: string, signing: SigningKeys) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.promise((): Promise<Verified> =>
            jwtVerify(token, createLocalJWKSet({ keys: [...signing.keys] }), {
              algorithms: ["RS256"],
              issuer: settings.teamDomain,
              audience: settings.audience,
              requiredClaims: ["exp"],
              currentDate: new Date(now),
            }).then(
              ({ payload }) =>
                Option.match(decodeClaims(payload), {
                  onNone: () => ({ _tag: "invalid" }),
                  onSome: (claims) => ({ _tag: "verified", claims }),
                }),
              (error) =>
                error instanceof errors.JWKSNoMatchingKey
                  ? { _tag: "unknown_key" }
                  : { _tag: "invalid" },
            ),
          ),
        );

      const unauthenticated = Effect.fail(new Unauthenticated());

      return AccessIdentity.of({
        identify: Effect.fn("AccessIdentity.identify")(
          function* (request) {
            const token = Option.fromNullishOr(request.headers[assertionHeader]);
            if (Option.isNone(token)) return yield* unauthenticated;
            const first = yield* verify(token.value, yield* keys(false));
            const verified =
              first._tag === "unknown_key" ? yield* verify(token.value, yield* keys(true)) : first;
            if (verified._tag !== "verified") return yield* unauthenticated;
            return yield* Option.match(principalOf(settings, verified.claims), {
              onNone: () => Effect.fail(new Forbidden({ reason: "identity" })),
              onSome: Effect.succeed,
            });
          },
          Effect.catchTag("SigningKeysUnavailable", (error) =>
            Effect.andThen(
              Effect.logWarning("Access signing keys are unavailable; refusing the request", error),
              Effect.fail(new Unauthenticated()),
            ),
          ),
        ),
      });
    }),
  );

/** The header a local caller sets to act as automation. */
export const localPrincipalHeader = "x-pokus-principal";

/**
 * Stands in for Access under `alchemy dev` on a local stage: every request is the owner's,
 * or automation's when it says so in `x-pokus-principal`. No proof is checked, so only
 * `identityFor` builds it, and only for the `local` deployment.
 */
const localIdentity = Layer.succeed(
  AccessIdentity,
  AccessIdentity.of({
    identify: (request) => {
      const asked = request.headers[localPrincipalHeader];
      if (asked === undefined || asked === "owner") return Effect.succeed("owner");
      if (asked === "automation") return Effect.succeed("automation");
      return Effect.fail(new Forbidden({ reason: "identity" }));
    },
  }),
);

/** Refuses every request: a deployed stage whose Access settings are missing fails closed. */
const refuseAll = Layer.succeed(
  AccessIdentity,
  AccessIdentity.of({ identify: () => Effect.fail(new Unauthenticated()) }),
);

/**
 * How a build proves who sent each request. Only the `local` deployment gets the local
 * identity; every other one verifies Access with the keys `keysOf` gives for its settings,
 * or refuses everything without them.
 */
export const identityFor = <R>(
  deployment: Deployment,
  settings: Option.Option<AccessSettings>,
  keysOf: (settings: AccessSettings) => Layer.Layer<AccessKeys, never, R>,
): Layer.Layer<AccessIdentity, never, R> => {
  if (deployment === "local") return localIdentity;
  return Option.match(settings, {
    onNone: () => refuseAll,
    onSome: (each) => accessIdentity(each).pipe(Layer.provide(keysOf(each))),
  });
};
