import { afterAll, describe, expect, it } from "@effect/vitest";
import { IdempotencyKey, PokusApi, Prompt } from "@pokus/contracts";
import { DatasetName, NodeName, WorkspaceTitle } from "@pokus/domain";
import { Effect, Option, Schema } from "effect";
import {
  assertionHeader,
  fakeSource,
  localPrincipalHeader,
  nonDestructive,
  permits,
  type Operation,
} from "../src/index.ts";
import { assertion, clientOf, serve, servedKeys, settings, signingKey } from "./support.ts";

const title = Schema.decodeUnknownSync(WorkspaceTitle);
const nodeName = Schema.decodeUnknownSync(NodeName);
const dataset = Schema.decodeUnknownSync(DatasetName);

let keys = 0;
/** A fresh idempotency key. */
const newKey = () => `key-${String(++keys).padStart(16, "0")}`;
const write = () => ({ "idempotency-key": IdempotencyKey.make(newKey()) });

describe("a workspace, end to end on a local stage", () => {
  const served = serve("local");
  afterAll(() => served.dispose());

  it.live(
    "creates a workspace, adds a node, waits until it settles and reads its preview",
    () =>
      Effect.gen(function* () {
        const api = yield* clientOf(served);
        const entry = yield* api.workspaces.create({
          headers: write(),
          payload: { title: title("Sales demo"), seed: Option.none(), prompt: Option.none() },
        });
        expect(entry).toMatchObject({ _tag: "live", title: "Sales demo", createdBy: "owner" });
        const params = { id: entry.id };

        const created = yield* api.edits.command({
          params,
          headers: write(),
          payload: {
            _tag: "create_node",
            name: nodeName("sales"),
            kind: "generator",
            inputs: new Set(),
            source: Option.some(
              fakeSource({ writes: [{ dataset: "sales", columns: ["region", "amount"] }] }),
            ),
          },
        });
        expect(Option.isSome(created.seq)).toBe(true);

        const settled = yield* api.reads.settled({ params, query: { timeout: Option.none() } });
        expect(settled.settled).toBe(true);
        expect(settled.nodes.map((node) => [node.name, node.freshness._tag])).toEqual([
          ["sales", "fresh"],
        ]);

        const preview = yield* api.reads.preview({ params: { ...params, name: dataset("sales") } });
        expect(preview.table.columns.map((column) => column.name)).toEqual(["region", "amount"]);
        expect(preview.table.rows).toHaveLength(5);

        // The preview is an artifact the workspace serves by hash; the dataset is not.
        const bytes = yield* api.reads.artifact({
          params: { ...params, hash: preview.version.preview },
        });
        expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(
          expect.objectContaining({ columns: expect.any(Array) }),
        );
        const whole = yield* Effect.flip(
          api.reads.artifact({ params: { ...params, hash: preview.version.hash } }),
        );
        expect(whole._tag).toBe("ArtifactNotFound");

        const history = yield* api.reads.history({
          params,
          query: {
            node: Option.none(),
            actor: Option.none(),
            turn: Option.none(),
            cursor: Option.none(),
            limit: Option.none(),
          },
        });
        expect(history.items.map((item) => [item.kind, item.by])).toEqual([["edit", "owner"]]);
      }),
    { timeout: 20_000 },
  );

  it.live("records automation's edits as automation's, and keeps it to its own workspaces", () =>
    Effect.gen(function* () {
      const owner = yield* clientOf(served);
      const automation = yield* clientOf(served, { [localPrincipalHeader]: "automation" });
      const yours = yield* owner.workspaces.create({
        headers: write(),
        payload: { title: title("Yours"), seed: Option.none(), prompt: Option.none() },
      });
      const its = yield* automation.workspaces.create({
        headers: write(),
        payload: { title: title("test: automation"), seed: Option.none(), prompt: Option.none() },
      });
      expect(its.createdBy).toBe("automation");

      const listed = yield* automation.workspaces.list({
        query: { status: Option.none(), cursor: Option.none(), limit: Option.none() },
      });
      expect(listed.items.map((entry) => entry.id)).toEqual([its.id]);
      const hidden = yield* Effect.flip(automation.reads.summary({ params: { id: yours.id } }));
      expect(hidden._tag).toBe("WorkspaceNotFound");
      const untouched = yield* Effect.flip(
        automation.workspaces.rename({
          params: { id: yours.id },
          headers: write(),
          payload: { title: title("Taken over") },
        }),
      );
      expect(untouched._tag).toBe("WorkspaceNotFound");

      yield* automation.edits.command({
        params: { id: its.id },
        headers: write(),
        payload: {
          _tag: "create_node",
          name: nodeName("orders"),
          kind: "generator",
          inputs: new Set(),
          source: Option.none(),
        },
      });
      const history = yield* owner.reads.history({
        params: { id: its.id },
        query: {
          node: Option.none(),
          actor: Option.some("user"),
          turn: Option.none(),
          cursor: Option.none(),
          limit: Option.none(),
        },
      });
      expect(history.items.map((item) => [item.actor, item.by])).toEqual([
        [{ _tag: "user", by: "automation" }, "automation"],
      ]);

      // Local stages let automation delete what it created.
      yield* automation.workspaces.delete({
        params: { id: its.id },
        headers: write(),
        payload: { confirmation: "test: automation" },
      });
    }),
  );

  it.live("refuses to start a turn while no agent exists", () =>
    Effect.gen(function* () {
      const api = yield* clientOf(served);
      const entry = yield* api.workspaces.create({
        headers: write(),
        payload: { title: title("No agent"), seed: Option.none(), prompt: Option.none() },
      });
      const refused = yield* Effect.flip(
        api.turns.start({
          params: { id: entry.id },
          headers: write(),
          payload: { origin: { _tag: "chat" }, prompt: Prompt.make("Summarise the sales") },
        }),
      );
      expect(refused).toMatchObject({ _tag: "AgentUnavailable", reason: "not_configured" });
    }),
  );
});

const key = await Effect.runPromise(signingKey("key-a"));
const ownerToken = await Effect.runPromise(assertion(key, { email: settings.ownerEmail }));
const automationToken = await Effect.runPromise(
  assertion(key, { common_name: settings.automationClientId }),
);

describe("authorization in production", () => {
  const served = serve("production", servedKeys({ keys: [key.published], fetches: 0 }));
  afterAll(() => served.dispose());

  it("refuses automation every endpoint of the contract not listed as non-destructive", () => {
    const listed: ReadonlySet<string> = nonDestructive;
    const unlisted = Object.values(PokusApi.groups)
      .flatMap((group) =>
        Object.values(group.endpoints).map((each) => `${group.identifier}.${each.identifier}`),
      )
      .filter((operation) => !listed.has(operation));
    const refused: ReadonlyArray<Operation> = [
      "workspaces.delete",
      "workspaces.restore",
      "workspaces.purge",
    ];
    // A new endpoint fails here until it is listed, or named above as refused.
    expect(unlisted).toEqual(refused);

    for (const operation of refused) {
      expect(permits("automation", operation, "production")).toBe(false);
      expect(permits("automation", operation, "preview")).toBe(true);
      expect(permits("automation", operation, "local")).toBe(true);
      expect(permits("owner", operation, "production")).toBe(true);
    }
    for (const operation of nonDestructive) {
      expect(permits("automation", operation, "production")).toBe(true);
      expect(permits("owner", operation, "production")).toBe(true);
    }
  });

  it.live("answers automation's delete with 403 and leaves the workspace as it was", () =>
    Effect.gen(function* () {
      const owner = yield* clientOf(served, { [assertionHeader]: ownerToken });
      const automation = yield* clientOf(served, { [assertionHeader]: automationToken });
      const its = yield* automation.workspaces.create({
        headers: write(),
        payload: { title: title("test: e2e"), seed: Option.none(), prompt: Option.none() },
      });
      const refused = yield* Effect.flip(
        automation.workspaces.delete({
          params: { id: its.id },
          headers: write(),
          payload: { confirmation: "test: e2e" },
        }),
      );
      expect(refused).toMatchObject({ _tag: "Forbidden", reason: "operation" });
      const restore = yield* Effect.flip(
        automation.workspaces.restore({ params: { id: its.id }, headers: write() }),
      );
      const purge = yield* Effect.flip(
        automation.workspaces.purge({ params: { id: its.id }, headers: write() }),
      );
      expect([restore._tag, purge._tag]).toEqual(["Forbidden", "Forbidden"]);

      const live = yield* owner.workspaces.list({
        query: { status: Option.none(), cursor: Option.none(), limit: Option.none() },
      });
      expect(live.items.map((entry) => [entry.id, entry._tag])).toContainEqual([its.id, "live"]);
      yield* owner.workspaces.delete({
        params: { id: its.id },
        headers: write(),
        payload: { confirmation: "test: e2e" },
      });
    }),
  );
});

describe("idempotency keys", () => {
  const served = serve("local");
  afterAll(() => served.dispose());

  it.live("replays a retry's first reply, and refuses the same key with another body", () =>
    Effect.gen(function* () {
      const api = yield* clientOf(served);
      const headers = write();
      const payload = { title: title("Once"), seed: Option.none(), prompt: Option.none() };
      const first = yield* api.workspaces.create({ headers, payload });
      const again = yield* api.workspaces.create({ headers, payload });
      expect(again).toEqual(first);

      const conflicting = yield* Effect.flip(
        api.workspaces.create({ headers, payload: { ...payload, title: title("Twice") } }),
      );
      expect(conflicting).toMatchObject({
        _tag: "IdempotencyKeyReused",
        key: headers["idempotency-key"],
      });

      const listed = yield* api.workspaces.list({
        query: { status: Option.none(), cursor: Option.none(), limit: Option.none() },
      });
      expect(listed.items.map((entry) => entry.title)).toEqual(["Once"]);

      // A refusal is a reply too: its retry gets the same refusal, without running again.
      const taken = write();
      const refusal = yield* Effect.flip(api.workspaces.create({ headers: taken, payload }));
      expect(refusal._tag).toBe("TitleTaken");
      expect((yield* Effect.flip(api.workspaces.create({ headers: taken, payload })))._tag).toBe(
        "TitleTaken",
      );

      // The same key from another principal is another key.
      const automation = yield* clientOf(served, { [localPrincipalHeader]: "automation" });
      const theirs = yield* automation.workspaces.create({
        headers,
        payload: { ...payload, title: title("test: once") },
      });
      expect(theirs.id).not.toBe(first.id);
    }),
  );

  it.live("never applies a write twice when its reply was lost after the change", () =>
    Effect.gen(function* () {
      const loss = { next: 0 };
      const lossy = serve("local", servedKeys({ keys: [], fetches: 0 }), { settings: true }, loss);
      const api = yield* clientOf(lossy);

      // The registry entry is made, then the workspace's own creation loses its reply. The
      // retry gets the entry back and finishes the creation.
      const created = write();
      const payload = { title: title("Lost"), seed: Option.none(), prompt: Option.none() };
      loss.next = 1;
      const failed = yield* Effect.flip(api.workspaces.create({ headers: created, payload }));
      expect(failed._tag).toBe("ServiceFailure");
      const entry = yield* api.workspaces.create({ headers: created, payload });
      const params = { id: entry.id };
      expect((yield* api.reads.summary({ params })).nodes).toEqual([]);

      // An edit lands, and its reply is lost on the way back. The retry gets the first
      // reply; run again, it would have been refused with NameTaken.
      const edit = write();
      const command = {
        _tag: "create_node",
        name: nodeName("sales"),
        kind: "generator",
        inputs: new Set<DatasetName>(),
        source: Option.none(),
      } as const;
      loss.next = 1;
      const lost = yield* Effect.flip(
        api.edits.command({ params, headers: edit, payload: command }),
      );
      expect(lost).toMatchObject({ _tag: "ServiceFailure", outcome: "unknown" });
      const retried = yield* api.edits.command({ params, headers: edit, payload: command });
      expect(Option.isSome(retried.seq)).toBe(true);
      const history = yield* api.reads.history({
        params,
        query: {
          node: Option.none(),
          actor: Option.none(),
          turn: Option.none(),
          cursor: Option.none(),
          limit: Option.none(),
        },
      });
      expect(history.items.filter((item) => item.kind === "edit")).toHaveLength(1);
      yield* Effect.promise(() => lossy.dispose());
    }),
  );
});
