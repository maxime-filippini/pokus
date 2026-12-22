import { NodeServices } from "@effect/platform-node";
import { ConfigProvider, Effect, Exit, Layer, Runtime, Stdio, type Schema } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  UrlParams,
  type HttpClientRequest,
} from "effect/http";
import { TestConsole } from "effect/testing";
import { pokus } from "../src/cli.ts";

/** Synthetic keys only, valid for the contract's schemas. */
const ulid = (digit: string) => digit.repeat(26);
export const workspaceId = `w_${ulid("1")}`;
export const nodeKey = `n_${ulid("2")}`;
export const runId = `r_${ulid("3")}`;
export const hash = "ab".repeat(32);

export const entry = {
  _tag: "live",
  id: workspaceId,
  title: "Sales demo",
  createdAt: "2026-12-20T10:00:00.000Z",
  createdBy: "automation",
};

/** What the API answers one request with, or `lost` when the reply never arrives. */
export type Reply = Response | "lost";

export const json = (body: Schema.Json, status = 200): Response => Response.json(body, { status });

/** An API that gives these replies in turn, and keeps every request it was sent. */
export const scripted = (...replies: ReadonlyArray<Reply>) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const client = HttpClient.make((request) =>
    Effect.suspend(() => {
      const reply = replies[requests.length];
      requests.push(request);
      return reply === undefined || reply === "lost"
        ? Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request }),
            }),
          )
        : Effect.succeed(HttpClientResponse.fromWeb(request, reply));
    }),
  );
  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

/** The body of a request, as it was sent. */
export const bodyOf = ({ body }: HttpClientRequest.HttpClientRequest): string =>
  body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : "";

/** What a request asked for, after the API's prefix: `/workspaces?status=live`. */
export const pathOf = (request: HttpClientRequest.HttpClientRequest): string => {
  const query = UrlParams.toString(request.urlParams);
  const path = request.url.replace("http://localhost:1337/api/v1", "");
  return query === "" ? path : `${path}?${query}`;
};

export interface CliRun {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one command line in this process, with only this environment. */
export const runCli = (
  args: ReadonlyArray<string>,
  api: Layer.Layer<HttpClient.HttpClient>,
  env: Readonly<{ [name: string]: string }> = {},
): Effect.Effect<CliRun> =>
  Effect.gen(function* () {
    const ended = yield* Effect.exit(pokus);
    return {
      exit: Exit.match(ended, {
        onSuccess: () => 0,
        onFailure: () => {
          let code = -1;
          Runtime.defaultTeardown(ended, (each) => {
            code = each;
          });
          return code;
        },
      }),
      stdout: (yield* TestConsole.logLines).map(String).join("\n"),
      stderr: (yield* TestConsole.errorLines).map(String).join("\n"),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        api,
        // Fresh, so each command line in a test has a console of its own.
        Layer.fresh(TestConsole.layer),
        Stdio.layerTest({ args: Effect.succeed(args) }),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
