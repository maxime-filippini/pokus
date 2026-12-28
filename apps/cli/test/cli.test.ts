import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import {
  bodyOf,
  entry,
  hash,
  json,
  pathOf,
  nodeKey,
  runCli,
  runId,
  scripted,
  workspaceId,
  type Reply,
} from "./support.ts";

const id = workspaceId;
const page = { items: [entry], next: { _tag: "None" } };
const edited = { seq: { _tag: "Some", value: 1 }, changes: [], created: { _tag: "None" } };
const summary = {
  id,
  mode: "manual",
  lastEvent: { _tag: "None" },
  undo: { _tag: "None" },
  redo: false,
  nodes: [],
  params: [],
  running: [],
  latestTurn: { _tag: "None" },
  settled: true,
};
const chartView = { node: nodeKey, view: { _tag: "None" } };
const runLog = { run: runId, log: { _tag: "Some", value: { tail: "a\nb\n", truncated: false } } };
const preview = {
  dataset: "sales",
  writer: nodeKey,
  version: { hash, size: 10, rows: 1, preview: hash },
  table: { columns: [{ name: "region", type: "String" }], rows: [["north"]] },
};
const param = { _tag: "set_param", param: `p_${"4".repeat(26)}`, value: 3 };

/** Runs a command while the clock moves, so retries and timeouts cost no real time. */
const runPatiently = (...input: Parameters<typeof runCli>) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(runCli(...input));
    yield* TestClock.adjust("5 minutes");
    return yield* Fiber.join(running);
  });

const keysOf = (api: ReturnType<typeof scripted>) =>
  api.requests.map((request) => request.headers["idempotency-key"]);

const ErrorReport = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.StructWithRest(Schema.Struct({ _tag: Schema.String }), [
      Schema.Record(Schema.String, Schema.Json),
    ]),
    idempotencyKey: Schema.optionalKey(Schema.String),
  }),
);
const reportOf = Schema.decodeUnknownSync(ErrorReport);

describe("each command sends one request and prints the API's JSON", () => {
  const cases: ReadonlyArray<{
    readonly args: ReadonlyArray<string>;
    readonly sends: string;
    readonly body?: Schema.Json;
    readonly answers: Schema.Json;
    readonly status?: number;
  }> = [
    { args: ["workspaces", "list"], sends: "GET /workspaces?status=live", answers: page },
    {
      args: ["workspaces", "list", "--status", "deleted", "--limit", "5", "--cursor", "after:1"],
      sends: "GET /workspaces?status=deleted&cursor=after%3A1&limit=5",
      answers: page,
    },
    {
      args: ["workspaces", "create", "Sales demo", "--seed", "7"],
      sends: "POST /workspaces",
      body: { title: "Sales demo", seed: 7 },
      answers: entry,
      status: 201,
    },
    {
      args: ["workspaces", "rename", id, "Sales"],
      sends: `PATCH /workspaces/${id}`,
      body: { title: "Sales" },
      answers: entry,
    },
    {
      args: ["workspaces", "delete", id, "--confirm", "Sales demo"],
      sends: `DELETE /workspaces/${id}`,
      body: { confirmation: "Sales demo" },
      answers: entry,
    },
    {
      args: ["workspaces", "restore", id],
      sends: `POST /workspaces/${id}/restore`,
      answers: entry,
    },
    {
      args: ["cmd", id, JSON.stringify(param)],
      sends: `POST /workspaces/${id}/commands`,
      body: param,
      answers: edited,
    },
    { args: ["undo", id], sends: `POST /workspaces/${id}/undo`, body: {}, answers: edited },
    {
      args: ["undo", id, "--event", "3"],
      sends: `POST /workspaces/${id}/undo`,
      body: { unit: { _tag: "event", seq: 3 } },
      answers: edited,
    },
    { args: ["redo", id], sends: `POST /workspaces/${id}/redo`, answers: edited },
    {
      args: ["revert", id, "2"],
      sends: `POST /workspaces/${id}/revert`,
      body: { seq: 2 },
      answers: edited,
    },
    {
      args: ["run", id, nodeKey],
      sends: `POST /workspaces/${id}/nodes/${nodeKey}/runs`,
      answers: { run: runId },
      status: 202,
    },
    {
      args: ["settle", id, "--timeout", "500ms"],
      sends: `GET /workspaces/${id}/settled?timeout=500ms`,
      answers: summary,
    },
    { args: ["show", id], sends: `GET /workspaces/${id}`, answers: summary },
    {
      args: ["history", id, "--actor", "user", "--node", nodeKey],
      sends: `GET /workspaces/${id}/history?node=${nodeKey}&actor=user`,
      answers: { items: [], next: { _tag: "None" } },
    },
    {
      args: ["log", id, runId],
      sends: `GET /workspaces/${id}/runs/${runId}/log`,
      answers: runLog,
    },
    {
      args: ["preview", id, "sales"],
      sends: `GET /workspaces/${id}/datasets/sales/preview`,
      answers: preview,
    },
    {
      args: ["chart", id, nodeKey],
      sends: `GET /workspaces/${id}/charts/${nodeKey}`,
      answers: chartView,
    },
  ];

  it.effect.each(cases)("$args", ({ args, sends, body, answers, status = 200 }) =>
    Effect.gen(function* () {
      const api = scripted(json(answers, status));
      const result = yield* runCli(args, api.layer);
      expect(result).toMatchObject({ exit: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toEqual(answers);
      expect(result.stdout).not.toContain("\n");

      const [request] = api.requests;
      expect(api.requests).toHaveLength(1);
      const path = request === undefined ? "" : pathOf(request);
      expect(`${request?.method} ${path}`).toBe(sends);
      const sent = request === undefined ? "" : bodyOf(request);
      if (body !== undefined) expect(JSON.parse(sent)).toEqual(body);
      const isWrite = request?.method !== "GET";
      expect(request?.headers["idempotency-key"] !== undefined).toBe(isWrite);
    }),
  );
});

describe("a write", () => {
  it.effect("is retried under the same key when no reply comes, or the server fails", () =>
    Effect.gen(function* () {
      const failed = { _tag: "ServiceFailure", correlation: "abcd1234", outcome: "unknown" };
      const replies: ReadonlyArray<Reply> = [
        "lost",
        json(failed, 500),
        new Response("bad gateway", { status: 502 }),
        json(entry, 201),
      ];
      const api = scripted(...replies);
      const result = yield* runPatiently(["workspaces", "create", "Sales demo"], api.layer);
      expect(result.exit).toBe(0);
      expect(api.requests).toHaveLength(4);
      expect(new Set(keysOf(api)).size).toBe(1);
    }),
  );

  it.effect("reports its key when it gives up, and repeats under a key it is given", () =>
    Effect.gen(function* () {
      const silent = scripted();
      const gaveUp = yield* runPatiently(["redo", id], silent.layer);
      expect(gaveUp).toMatchObject({ exit: 5, stdout: "" });
      const { error, idempotencyKey = "" } = reportOf(gaveUp.stderr);
      expect(error._tag).toBe("NoAnswer");
      expect(new Set(keysOf(silent))).toEqual(new Set([idempotencyKey]));

      const back = scripted(json(edited));
      yield* runCli(["redo", id, "--idempotency-key", idempotencyKey], back.layer);
      expect(keysOf(back)).toEqual([idempotencyKey]);
    }),
  );

  it.effect("takes a new key each time, and is not retried when the API refuses it", () =>
    Effect.gen(function* () {
      const refusal = { _tag: "TitleTaken", title: "Sales demo" };
      const api = scripted(json(refusal, 409), json(refusal, 409));
      const first = yield* runCli(["workspaces", "create", "Sales demo"], api.layer);
      yield* runCli(["workspaces", "create", "Sales demo"], api.layer);
      expect(first).toMatchObject({ exit: 3, stdout: "" });
      expect(reportOf(first.stderr).error).toEqual(refusal);
      expect(api.requests).toHaveLength(2);
      expect(new Set(keysOf(api)).size).toBe(2);
    }),
  );
});

describe("exit codes", () => {
  it.effect("4 when the workspace does not settle in time", () =>
    Effect.gen(function* () {
      const pending = { running: [runId], ready: [], turn: { _tag: "None" }, projections: 0 };
      const api = scripted(json({ _tag: "NotSettled", pending }, 408));
      const result = yield* runCli(["settle", id], api.layer);
      expect(result).toMatchObject({ exit: 4, stdout: "" });
      expect(reportOf(result.stderr)).toEqual({ error: { _tag: "NotSettled", pending } });
      expect(api.requests).toHaveLength(1);
    }),
  );

  it.effect("5 when what answers is not pokus, saying what to check", () =>
    Effect.gen(function* () {
      const login = "https://login.example/?state=private";
      const cases: ReadonlyArray<readonly [Response, string]> = [
        [new Response(null, { status: 302, headers: { location: login } }), "service token"],
        [new Response("<html>private", { status: 403 }), "service token"],
        [new Response("<html>private", { status: 404 }), "POKUS_URL"],
        [new Response("<html>private", { status: 200 }), "cannot"],
      ];
      for (const [reply, advice] of cases) {
        const api = scripted(reply);
        const result = yield* runCli(["show", id], api.layer);
        expect(result).toMatchObject({ exit: 5, stdout: "" });
        const { reason } = reportOf(result.stderr).error;
        expect(reason).toContain(advice === "cannot" ? "not one this version" : advice);
        expect(result.stderr).not.toContain("private");
        expect(api.requests).toHaveLength(1);
      }
    }),
  );

  it.effect("2 when the command line or the settings are wrong, with nothing sent", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
        [["show"], "workspace"],
        [["show", "not-an-id"], "workspace"],
        [["bogus"], "bogus"],
        [["settle", id, "--timeout", "31s"], "at most 30s"],
        [["undo", id, "--event", "1", "--turn", `t_${"5".repeat(26)}`], "not both"],
        [["workspaces", "delete", id], "confirm"],
        [["cmd", id, "{"], "not a workspace command"],
        [["cmd", id, JSON.stringify({ ...param, hash })], "hash"],
        [["cmd", id, "@/nowhere.json"], "cannot read /nowhere.json"],
      ];
      for (const [args, says] of cases) {
        const api = scripted();
        const result = yield* runCli(args, api.layer);
        expect(result, args.join(" ")).toMatchObject({ exit: 2, stdout: "" });
        expect(result.stderr).toContain(says);
        expect(api.requests).toHaveLength(0);
      }
      const api = scripted();
      const unsafe = yield* runCli(["show", id], api.layer, { POKUS_URL: "ftp://pokus.example" });
      expect(unsafe).toMatchObject({ exit: 2, stdout: "" });
      expect(api.requests).toHaveLength(0);
    }),
  );
});

describe("credentials", () => {
  const canary = "canary-secret-0123456789";
  const env = {
    POKUS_URL: "https://pokus.example",
    POKUS_ACCESS_CLIENT_ID: "canary-client.access",
    POKUS_ACCESS_CLIENT_SECRET: canary,
  };

  it.effect("go in the Access headers, and nowhere in what is printed", () =>
    Effect.gen(function* () {
      const replies: ReadonlyArray<ReadonlyArray<Reply>> = [
        [json(page)],
        [json({ _tag: "Unauthenticated" }, 401)],
        [new Response("nope", { status: 401 })],
        [],
      ];
      for (const format of ["json", "human"])
        for (const each of replies) {
          const api = scripted(...each.map((reply) => (reply === "lost" ? reply : reply.clone())));
          const args = ["workspaces", "list", "--format", format];
          const result = yield* runPatiently(args, api.layer, env);
          expect(api.requests[0]?.headers["cf-access-client-id"]).toBe("canary-client.access");
          expect(api.requests[0]?.headers["cf-access-client-secret"]).toBe(canary);
          expect(`${result.stdout}${result.stderr}`).not.toContain("canary");
        }
    }),
  );
});

it.effect("never follows a redirect, which would carry the credentials to another host", () =>
  Effect.gen(function* () {
    const sent: Array<RequestInit | undefined> = [];
    const fetch: typeof globalThis.fetch = (_url, init) => {
      sent.push(init);
      return Promise.resolve(new Response(null, { status: 302 }));
    };
    const api = Layer.merge(FetchHttpClient.layer, Layer.succeed(FetchHttpClient.Fetch, fetch));
    expect((yield* runCli(["show", id], api)).exit).toBe(5);
    expect(sent.map((init) => init?.redirect)).toEqual(["manual"]);
  }),
);

describe("--format human", () => {
  it.effect("prints an outline, with text over several lines kept as it is", () =>
    Effect.gen(function* () {
      const log = scripted(json(runLog));
      expect((yield* runCli(["log", id, runId, "--format", "human"], log.layer)).stdout).toBe(
        [`run: ${runId}`, "log:", "  tail:", "    a", "    b", "  truncated: false"].join("\n"),
      );
      const list = scripted(json(page));
      const listed = yield* runCli(["--format", "human", "workspaces", "list"], list.layer);
      expect(listed.stdout).toBe(
        [
          "items:",
          "  - _tag: live",
          `    id: ${id}`,
          "    title: Sales demo",
          "    createdAt: 2026-12-20T10:00:00.000Z",
          "    createdBy: automation",
          "next: none",
        ].join("\n"),
      );
    }),
  );
});

it.effect("reads a long command from a file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = `${yield* fs.makeTempDirectoryScoped()}/command.json`;
    yield* fs.writeFileString(path, JSON.stringify(param, null, 2));
    const api = scripted(json(edited));
    expect((yield* runCli(["cmd", id, `@${path}`], api.layer)).exit).toBe(0);
    expect(api.requests.map(bodyOf)).toEqual([JSON.stringify(param)]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
