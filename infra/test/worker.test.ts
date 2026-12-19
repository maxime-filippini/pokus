import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { pokus } from "../alchemy.run.ts";

const { test } = Test.make({
  providers: Cloudflare.providers(),
  adopt: false,
  dev: true,
  stage: "test-worker",
});

/** Fetches a page, as a browser's page load does when `navigate` is set. */
const get = (url: string, navigate = false) =>
  Effect.promise(async () => {
    const response = await fetch(url, {
      headers: navigate ? { "sec-fetch-mode": "navigate" } : {},
    });
    return {
      status: response.status,
      type: response.headers.get("content-type") ?? "",
      body: await response.text(),
    };
  });

// The pages and routes are tested in apps/. This proves the Worker hosts both on workerd.
test.provider(
  "serves the web build and the server routes from one local Worker",
  (stack) =>
    Effect.gen(function* () {
      const { url } = yield* stack.deploy(pokus);

      const home = yield* get(new URL("/", url).href);
      expect(home.status).toBe(200);
      expect(home.type).toMatch(/text\/html/);
      expect(home.body).toContain("<title>Pokus</title>");

      // A page load of a deep link gets the app shell, so client-side routing can take over.
      const deepLink = yield* get(new URL("/workspaces/demo", url).href, true);
      expect(deepLink.status).toBe(200);
      expect(deepLink.body).toContain("<title>Pokus</title>");

      // API paths reach the server even on a page load, and it serves no route yet.
      const api = yield* get(new URL("/api/workspaces", url).href, true);
      expect(api.status).toBe(404);
      expect(api.body).not.toContain("<title>Pokus</title>");
    }),
  { timeout: 120_000 },
);
