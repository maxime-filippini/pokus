import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { decodeReply, fakeSource } from "@pokus/server";
import { Effect, Result, Schedule, type Schema } from "effect";
import ReplayWorker from "./replay-worker.ts";

const { test } = Test.make({
  providers: Cloudflare.providers(),
  adopt: false,
  dev: true,
  stage: "test-workspace-object",
});

const replayStack = Effect.gen(function* () {
  const worker = yield* ReplayWorker;
  return { url: worker.url };
});

const post = (url: string, body = "") =>
  Effect.promise(async () => {
    const response = await fetch(url, { method: "POST", body });
    return { status: response.status, body: await response.text() };
  });

const crockford = "0123456789abcdefghjkmnpqrstvwxyz";

/**
 * A synthetic workspace id, new on every run, since local object storage outlives one:
 * `w_`, the time in 10 ULID characters, and 16 zeros.
 */
const workspace = `w_${Array.from({ length: 10 }, (_, index) =>
  crockford.charAt(Math.floor(Date.now() / 32 ** (9 - index)) % 32),
).join("")}${"0".repeat(16)}`;

test.provider(
  "keeps a workspace's log when its object restarts, and replays the same workspace",
  (stack) =>
    Effect.gen(function* () {
      const { url } = yield* stack.deploy(replayStack);
      const at = (op: string) => new URL(`/objects/${workspace}/${op}`, url).href;
      const call = (body: Schema.Json) =>
        Effect.map(post(at("call"), JSON.stringify(body)), (response) =>
          Result.getOrThrow(decodeReply(response.body)),
        );

      expect(yield* call({ _tag: "create", seed: 42, mode: "manual" })).toEqual({
        _tag: "done",
        value: null,
      });
      const node = (name: string, source: string, inputs: string[]) => ({
        _tag: "edit",
        actor: { _tag: "user", by: "owner" },
        input: {
          _tag: "create_node",
          name,
          kind: inputs.length === 0 ? "generator" : "transform",
          inputs,
          source: { _tag: "Some", value: source },
        },
      });
      expect(
        (yield* call(node("sales", fakeSource({ writes: [{ dataset: "sales" }] }), [])))._tag,
      ).toBe("done");
      expect(
        (yield* call(node("summary", fakeSource({ writes: [{ dataset: "summary" }] }), ["sales"])))
          ._tag,
      ).toBe("done");

      // Fake runs take a second each: wait until neither is running or ready.
      yield* call({ _tag: "pending" }).pipe(
        Effect.repeat({
          until: (reply) =>
            reply._tag === "done" &&
            JSON.stringify(reply.value).includes('"running":[]') &&
            JSON.stringify(reply.value).includes('"ready":[]'),
          schedule: Schedule.spaced("250 millis"),
          times: 60,
        }),
      );

      const before = yield* call({ _tag: "fingerprint" });
      const instanceBefore = (yield* post(at("instance"))).body;
      expect(before).toMatchObject({
        _tag: "done",
        value: expect.stringContaining('"outcome":{"_tag":"succeeded"'),
      });

      expect((yield* post(at("restart"))).status).toBe(204);

      // The object wakes in a new isolate, with nothing but its SQLite log.
      const instanceAfter = (yield* post(at("instance"))).body;
      expect(instanceAfter).not.toBe(instanceBefore);
      expect(yield* call({ _tag: "fingerprint" })).toEqual(before);
    }),
  { timeout: 120_000 },
);
