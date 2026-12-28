import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { readTarget } from "../src/target.ts";

const { profile, settings } = await Effect.runPromise(
  Effect.provide(readTarget, NodeServices.layer),
);

/** Asks for the workspaces with only these headers: none of the suite's own credentials. */
const statusWith = (headers: Readonly<{ [name: string]: string }>) =>
  HttpClient.get(`${settings.origin}/api/v1/workspaces`, { headers }).pipe(
    Effect.map(({ status }) => status),
    // A redirect to a login page is an answer too, and not the expected one.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.provide(FetchHttpClient.layer),
  );

// A local stage has no Access in front of it, so there is nothing to prove there.
it.live.skipIf(profile !== "preview")("no token is refused with 401", () =>
  Effect.gen(function* () {
    expect(yield* statusWith({})).toBe(401);
  }),
);

it.live.skipIf(profile !== "preview")("a token Access does not know is refused with 401", () =>
  Effect.gen(function* () {
    const status = yield* statusWith({
      "cf-access-client-id": "00000000000000000000000000000000.access",
      "cf-access-client-secret": "0".repeat(64),
    });
    expect(status).toBe(401);
  }),
);
