/**
 * What happens to an HTTP request, from the typed client to a stored row.
 *
 *   node scripts/explore/http.ts
 *
 * It serves the real routes of a local stage in this process, on in-memory objects, and prints
 * each layer: `http` is the request and reply, `call` is what the server asks an object over
 * RPC, and `log`, `registry` and `receipts` are what the object stores. No Python runs: the
 * fake runner does what the node's `# fake:` line says, and takes 1 s.
 */
import { runMain } from "@effect/platform-node-shared/NodeRuntime";
import { Effect, Layer, Option, Schema, Scope } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import {
  manualAlarm,
  memoryArtifactStore,
  memoryPurger,
  memoryReceipts,
  memoryRegistryStore,
  memoryStorage,
  Receipts,
  RegistryStore,
  type MemoryStorage,
} from "../../packages/application/src/index.ts";
import {
  IdempotencyKey,
  pokusClient,
  type CommandRequest,
} from "../../packages/contracts/src/index.ts";
import {
  DatasetName,
  NodeName,
  WorkspaceTitle,
  type Principal,
  type WorkspaceId,
} from "../../packages/domain/src/index.ts";
import {
  AccessKeys,
  decodeReply,
  fakeSource,
  identityFor,
  localPrincipalHeader,
  Objects,
  openRegistryObject,
  openWorkspaceObject,
  routes,
  ServedDeployment,
} from "../../apps/server/src/index.ts";
import { short, step, trace, tracedLog, withReceipt } from "./trace.ts";

const cut = (text: string, length = 150) =>
  text.length > length ? `${text.slice(0, length)}…` : text;

/** The registry's one row, printing each save. */
const tracedRegistry = (storage: MemoryStorage) =>
  Layer.effect(
    RegistryStore,
    Effect.map(RegistryStore, (store) => ({
      load: store.load,
      save: (registry, receipt) =>
        Effect.andThen(
          store.save(registry, receipt),
          trace("registry", `saved${withReceipt(receipt)}`),
        ),
    })),
  ).pipe(Layer.provide(memoryRegistryStore(storage)));

/** The receipts, printing each one found, and each one stored without a change. */
const tracedReceipts = (storage: MemoryStorage) =>
  Layer.effect(
    Receipts,
    Effect.map(Receipts, (receipts) => ({
      sweep: receipts.sweep,
      get: (id) =>
        Effect.tap(receipts.get(id), (found) =>
          Option.isSome(found) ? trace("receipts", "this key was used before") : Effect.void,
        ),
      keep: (receipt) =>
        Effect.andThen(receipts.keep(receipt), trace("receipts", "kept a refusal, on its own")),
    })),
  ).pipe(Layer.provide(memoryReceipts(storage)));

const CallTag = Schema.fromJsonString(Schema.Struct({ _tag: Schema.String }));
const ErrorTag = Schema.Struct({ _tag: Schema.String });

/** Prints a call to an object, and how the object answered. */
const tracedCall = <E>(object: string, json: string, answered: Effect.Effect<string, E>) => {
  const call = `${object} ${Schema.decodeUnknownSync(CallTag)(json)._tag}`;
  return trace("call", call).pipe(
    Effect.andThen(answered),
    Effect.tap((text) => {
      const reply = Effect.fromResult(decodeReply(text));
      return Effect.flatMap(Effect.orDie(reply), (each) =>
        trace(
          "call",
          each._tag === "done"
            ? `${call}: done`
            : `${call}: refused, ${Schema.decodeUnknownSync(ErrorTag)(each.error)._tag}`,
        ),
      );
    }),
  );
};

/** The registry and every workspace, in memory, as the Worker reaches them over RPC. */
const objects = Layer.effect(
  Objects,
  Effect.gen(function* () {
    const storage = yield* memoryStorage;
    const scope = yield* Effect.scope;
    const receipts = tracedReceipts(storage);
    const registry = yield* Effect.provide(
      openRegistryObject,
      Layer.mergeAll(
        tracedRegistry(storage),
        receipts,
        (yield* manualAlarm).layer,
        memoryPurger(storage),
      ),
    );
    const opened = new Map<WorkspaceId, (json: string) => Effect.Effect<string>>();
    /** Opens a workspace's object on its first call. The script sends one call at a time. */
    const workspace = (id: WorkspaceId) =>
      Effect.gen(function* () {
        const known = opened.get(id);
        if (known !== undefined) return known;
        const services = Layer.mergeAll(
          tracedLog(storage, id),
          receipts,
          (yield* manualAlarm).layer,
          memoryArtifactStore(storage),
        );
        const { call } = yield* openWorkspaceObject(id).pipe(
          Effect.provide(services),
          Scope.provide(scope),
          Effect.orDie,
        );
        opened.set(id, call);
        return call;
      });
    return Objects.of({
      registry: (json) => tracedCall("registry", json, registry.call(json)),
      workspace: (id, json) =>
        tracedCall(
          `workspace ${short(id)}`,
          json,
          Effect.flatMap(workspace(id), (call) => call(json)),
        ),
    });
  }),
);

/** A local stage verifies no Access assertion, so it never fetches the signing keys. */
const noKeys = Layer.succeed(AccessKeys, { fetch: Effect.die("a local stage has no keys") });

/** The routes of a local stage, where a header says who is calling instead of Access. */
const served = HttpRouter.toWebHandler(
  routes.pipe(
    Layer.provide(
      Layer.mergeAll(
        identityFor("local", Option.none(), () => noKeys),
        objects,
        Layer.succeed(ServedDeployment, "local"),
      ),
    ),
  ),
  { disableLogger: true },
);

/** Hands a request to the routes instead of the network, printing it and its reply. */
const tracedFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const { method, headers } = request;
  const { pathname, search } = new URL(request.url);
  const key = headers.get("idempotency-key");
  const sent = [
    `${method} ${pathname}${search}`,
    `as ${headers.get(localPrincipalHeader)}`,
    ...(key === null ? [] : [`key ${key}`]),
  ].join("  ");
  await Effect.runPromise(trace("http", sent));
  const body = await request.clone().text();
  if (body !== "") await Effect.runPromise(trace("http", `  ${cut(body)}`));
  const response = await served.handler(request);
  const reply = cut(await response.clone().text());
  await Effect.runPromise(trace("http", `${response.status}  ${reply}`));
  return response;
};

/** The typed client, calling as this principal. */
const clientFor = (principal: Principal) =>
  pokusClient({ baseUrl: "http://pokus.local" }).pipe(
    Effect.provide(
      Layer.effect(
        HttpClient.HttpClient,
        Effect.map(
          HttpClient.HttpClient,
          HttpClient.mapRequest(HttpClientRequest.setHeader(localPrincipalHeader, principal)),
        ),
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, tracedFetch)),
      ),
    ),
  );

const keyed = (key: string) => ({ "idempotency-key": IdempotencyKey.make(key) });

const createNode = (name: string): CommandRequest => ({
  _tag: "create_node",
  name: Schema.decodeUnknownSync(NodeName)(name),
  kind: "generator",
  inputs: new Set(),
  source: Option.some(
    fakeSource({ writes: [{ dataset: "sales", columns: ["region", "amount"] }] }),
  ),
});

const program = Effect.gen(function* () {
  const owner = yield* clientFor("owner");
  const automation = yield* clientFor("automation");

  yield* step(
    "1. Create a workspace",
    "Two objects take part: the registry lists it, then the workspace's own object starts its",
    "log. The key's receipt is stored in the same write as the registry's change.",
  );
  const { id } = yield* owner.workspaces.create({
    headers: keyed("explore-create-0001"),
    payload: {
      title: Schema.decodeUnknownSync(WorkspaceTitle)("Sales demo"),
      seed: Option.none(),
      prompt: Option.none(),
    },
  });
  const params = { id };

  yield* step(
    "2. Create a node",
    "The registry is asked first, to check that the caller reaches this workspace. The reply",
    "comes back once the run has started, not once it has finished.",
  );
  const edit = { params, headers: keyed("explore-edit-000001"), payload: createNode("sales") };
  yield* owner.edits.command(edit);

  yield* step(
    "3. Send the same request again, as a client that lost the reply would",
    "The object finds the receipt and gives the first reply back. Nothing is appended.",
  );
  yield* owner.edits.command(edit);

  yield* step(
    "4. Send another node with the same key",
    "A key stands for one change, so another body is refused.",
  );
  yield* Effect.flip(owner.edits.command({ ...edit, payload: createNode("orders") }));

  yield* step(
    "5. Wait until the workspace settles, then read the dataset's preview",
    "`settled` holds the request open until the run reports.",
  );
  yield* owner.reads.settled({ params, query: { timeout: Option.none() } });
  yield* owner.reads.preview({
    params: { ...params, name: Schema.decodeUnknownSync(DatasetName)("sales") },
  });

  yield* step(
    "6. Read it as automation, which reaches only the workspaces it created",
    "The reply is the one for a workspace that does not exist, and its object is never called.",
  );
  yield* Effect.flip(automation.reads.summary({ params }));

  yield* Effect.promise(() => served.dispose());
});

runMain(program);
