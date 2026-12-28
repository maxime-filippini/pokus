import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { newKey, type ConnectionSettings } from "@pokus/cli";
import { WorkspaceId, WorkspaceTitle } from "@pokus/contracts";
import { Cause, Effect, Exit, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse, UrlParams, type HttpClientRequest } from "effect/http";
import { clientFor, ProductionIsReadOnly, profileOf, type Profile } from "../src/target.ts";
import { RunId, sweep } from "../src/suite.ts";

const at = (origin: string): ConnectionSettings => ({ origin, credentials: Option.none() });
const withToken = (origin: string): ConnectionSettings => ({
  origin,
  credentials: Option.some({
    clientId: Redacted.make("client.access"),
    clientSecret: Redacted.make("not a secret"),
  }),
});

const ulid = (digit: string) => digit.repeat(26);
const params = { id: WorkspaceId.make(`w_${ulid("1")}`) };
const title = Schema.decodeUnknownSync(WorkspaceTitle)("test:0123abcd:one");
const entry = (digit: string, name: string) => ({
  _tag: "live",
  id: `w_${ulid(digit)}`,
  title: name,
  createdAt: "2026-12-20T10:00:00.000Z",
  createdBy: "automation",
});

/** An API that keeps every request, and answers each with what `reply` makes of it. */
const recorded = (reply: (request: HttpClientRequest.HttpClientRequest) => Schema.Json) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      return HttpClientResponse.fromWeb(request, Response.json(reply(request)));
    }),
  );
  return {
    requests,
    layer: Layer.merge(Layer.succeed(HttpClient.HttpClient, client), NodeServices.layer),
  };
};
const noWorkspaces = () => ({ items: [], next: { _tag: "None" } });
const everyWorkspace = { status: Option.none(), cursor: Option.none(), limit: Option.none() };

/** What a call died of, or nothing when it answered or failed as it may. */
const defectOf = <A, E>(call: Effect.Effect<A, E>) =>
  Effect.map(Effect.exit(call), (exit) =>
    Exit.isFailure(exit) && Cause.hasDies(exit.cause) ? Cause.squash(exit.cause) : undefined,
  );

describe("the profile of an address", () => {
  it.each<[string, Profile]>([
    ["http://localhost:1337", "local"],
    ["http://127.0.0.1:1338", "local"],
    ["https://preview.example.com", "preview"],
    ["https://preview-api.example.com", "preview"],
    ["https://pokus-preview.example.com", "preview"],
    ["https://pokus.example.com", "production"],
    ["https://pokus.preview.example.com", "production"],
    ["https://previews.example.com", "production"],
    ["https://localhost.example.com", "production"],
  ])("%s is %s", (origin, profile) => {
    expect(profileOf(at(origin))).toBe(profile);
  });

  it("is production when credentials go to this machine, as through a tunnel", () => {
    expect(profileOf(withToken("http://localhost:1337"))).toBe("production");
  });
});

describe("the client", () => {
  const production = { profile: "production", settings: at("https://pokus.example.com") } as const;

  it.effect("reads in production, and refuses every change before it is sent", () => {
    const api = recorded(noWorkspaces);
    return Effect.gen(function* () {
      const pokus = yield* clientFor(production);
      yield* pokus.workspaces.list({ query: everyWorkspace });
      expect(api.requests).toHaveLength(1);

      const headers = { "idempotency-key": yield* newKey };
      const payload = { title, seed: Option.none(), prompt: Option.none() };
      const defects = [
        yield* defectOf(pokus.workspaces.create({ headers, payload })),
        yield* defectOf(pokus.workspaces.rename({ headers, params, payload: { title } })),
        yield* defectOf(
          pokus.workspaces.delete({ headers, params, payload: { confirmation: title } }),
        ),
        yield* defectOf(pokus.workspaces.restore({ headers, params })),
        yield* defectOf(pokus.workspaces.purge({ headers, params })),
        yield* defectOf(pokus.edits.redo({ headers, params })),
      ];
      for (const defect of defects) expect(defect).toBeInstanceOf(ProductionIsReadOnly);
      expect(api.requests).toHaveLength(1);
    }).pipe(Effect.provide(api.layer));
  });

  it.effect("names itself automation on a local stage only", () => {
    const api = recorded(noWorkspaces);
    return Effect.gen(function* () {
      for (const [profile, origin] of [
        ["local", "http://localhost:1337"],
        ["preview", "https://preview.example.com"],
        ["production", "https://pokus.example.com"],
      ] as const) {
        const pokus = yield* clientFor({ profile, settings: at(origin) });
        yield* pokus.workspaces.list({ query: everyWorkspace });
      }
      const principals = api.requests.map(({ headers }) => headers["x-pokus-principal"]);
      expect(principals).toEqual(["automation", undefined, undefined]);
    }).pipe(Effect.provide(api.layer));
  });
});

describe("the sweep", () => {
  it.effect("deletes what its own run left behind, on every page, and nothing else", () => {
    const first = {
      items: [entry("2", "test:0123abcd:one"), entry("3", "test:9999ffff:one")],
      next: { _tag: "Some", value: "page-2" },
    };
    const second = {
      items: [entry("4", "test:0123abcd:two"), entry("5", "Sales, test:0123abcd:")],
      next: { _tag: "None" },
    };
    const api = recorded(({ method, urlParams }) => {
      if (method === "DELETE") return entry("2", "test:0123abcd:one");
      return Option.isSome(UrlParams.getFirst(urlParams, "cursor")) ? second : first;
    });
    return Effect.gen(function* () {
      const pokus = yield* clientFor({ profile: "local", settings: at("http://localhost:1337") });
      expect(yield* sweep(pokus, RunId.make("0123abcd"))).toBe(2);
      const deleted = api.requests.filter(({ method }) => method === "DELETE");
      expect(deleted.map(({ url }) => url.split("/").at(-1))).toEqual([
        `w_${ulid("2")}`,
        `w_${ulid("4")}`,
      ]);
    }).pipe(Effect.provide(api.layer));
  });
});
