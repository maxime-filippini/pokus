import { IdempotencyKey, pokusClient, ServiceFailure, type PokusClient } from "@pokus/contracts";
import { Context, Duration, Effect, Layer, Option, Redacted, Schedule } from "effect";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
} from "effect/http";
import { readSettings, type ConnectionSettings } from "./settings.ts";

const clientIdHeader = "cf-access-client-id";
const clientSecretHeader = "cf-access-client-secret";

/** Longer than the 30 s `settled` may hold a request open. */
const answerTimeout = Duration.seconds(45);

/**
 * Adds the credentials to every request, and keeps them with this origin:
 *
 * - a redirect is an answer, never followed. `fetch` would send the same headers to wherever it
 *   points;
 * - the headers are redacted wherever a request is printed or traced.
 */
const authenticated = (credentials: ConnectionSettings["credentials"]) =>
  Effect.map(HttpClient.HttpClient, (client) =>
    client.pipe(
      HttpClient.mapRequest((request) =>
        Option.match(credentials, {
          onNone: () => request,
          onSome: ({ clientId, clientSecret }) =>
            HttpClientRequest.setHeaders(request, {
              [clientIdHeader]: Redacted.value(clientId),
              [clientSecretHeader]: Redacted.value(clientSecret),
            }),
        }),
      ),
      HttpClient.timeout(answerTimeout),
      HttpClient.transform((sent) =>
        Effect.flatMap(Headers.CurrentRedactedNames, (names) =>
          sent.pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
            Effect.provideService(Headers.CurrentRedactedNames, [
              ...names,
              clientIdHeader,
              clientSecretHeader,
            ]),
          ),
        ),
      ),
    ),
  );

/** The typed client for these settings. It needs an `HttpClient` to send with. */
export const connect = Effect.fn("connect")(function* (settings: ConnectionSettings) {
  return yield* pokusClient({ baseUrl: settings.origin }).pipe(
    Effect.provideServiceEffect(HttpClient.HttpClient, authenticated(settings.credentials)),
  );
});

/** The pokus the environment names. */
export class Pokus extends Context.Service<Pokus, PokusClient>()("pokus/cli/Pokus") {
  static readonly layer = Layer.effect(Pokus, Effect.flatMap(readSettings, connect));
}

/**
 * No answer came, a gateway answered for the server, or the server failed. Sending the same
 * request again may work, and with the same idempotency key it is safe.
 */
const isTransient = (cause: unknown) =>
  cause instanceof ServiceFailure ||
  (HttpClientError.isHttpClientError(cause) &&
    (cause.reason._tag === "TransportError" ||
      Option.exists(Option.fromNullishOr(cause.response), ({ status }) => status >= 500)));

/** Sends a request again when the failure is transient: up to four attempts within seconds. */
export const retried = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.retry(call, {
    schedule: Schedule.exponential("200 millis"),
    times: 3,
    while: isTransient,
  });

/** The header every write carries. */
export interface WriteHeaders {
  readonly "idempotency-key": IdempotencyKey;
}

/** A new key, for one change. */
export const newKey = Effect.sync(() => IdempotencyKey.make(crypto.randomUUID()));

/**
 * Sends a write, and sends it again when the failure is transient. Every attempt carries the
 * same key, so the change happens at most once even when a reply was lost.
 */
export const writing = <A, E, R>(
  key: IdempotencyKey,
  call: (headers: WriteHeaders) => Effect.Effect<A, E, R>,
) => retried(call({ "idempotency-key": key }));
