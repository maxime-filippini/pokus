import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { contracts, fakeSource } from "@pokus/server";
import { Effect, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { pokus } from "../alchemy.run.ts";

const { DatasetName, IdempotencyKey, NodeName, pokusClient, WorkspaceTitle } = contracts;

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

      // API paths reach the server even on a page load, and the local stage serves them to
      // the owner without Access.
      const api = yield* get(new URL("/api/v1/workspaces", url).href, true);
      expect(api.status).toBe(200);
      expect(api.type).toMatch(/application\/json/);
      const unknown = yield* get(new URL("/api/workspaces", url).href, true);
      expect(unknown.status).toBe(404);
      expect(unknown.body).not.toContain("<title>Pokus</title>");
    }),
  { timeout: 120_000 },
);

/** A fresh idempotency key for each write, since local object storage outlives a run. */
const write = () => ({ "idempotency-key": IdempotencyKey.make(crypto.randomUUID()) });

test.provider(
  "drives a workspace through the typed client on the local Worker, with the fake runner",
  (stack) =>
    Effect.gen(function* () {
      const { url } = yield* stack.deploy(pokus);
      const api = yield* pokusClient({ baseUrl: new URL("/", url).origin }).pipe(
        Effect.provide(FetchHttpClient.layer),
      );

      const entry = yield* api.workspaces.create({
        headers: write(),
        payload: {
          title: Schema.decodeUnknownSync(WorkspaceTitle)(`Sales demo ${crypto.randomUUID()}`),
          seed: Option.none(),
          prompt: Option.none(),
        },
      });
      expect(entry).toMatchObject({ _tag: "live", createdBy: "owner" });
      const params = { id: entry.id };

      yield* api.edits.command({
        params,
        headers: write(),
        payload: {
          _tag: "create_node",
          name: Schema.decodeUnknownSync(NodeName)("sales"),
          kind: "generator",
          inputs: new Set(),
          source: Option.some(
            fakeSource({ writes: [{ dataset: "sales", columns: ["region", "amount"] }] }),
          ),
        },
      });

      const settled = yield* api.reads.settled({ params, query: { timeout: Option.none() } });
      expect(settled.settled).toBe(true);

      const preview = yield* api.reads.preview({
        params: { ...params, name: Schema.decodeUnknownSync(DatasetName)("sales") },
      });
      expect(preview.table.columns.map((column) => column.name)).toEqual(["region", "amount"]);
      expect(preview.table.rows).toHaveLength(5);
    }),
  { timeout: 120_000 },
);
