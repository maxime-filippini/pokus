/**
 * What happens inside one workspace, from an edit to a fresh chart.
 *
 *   node scripts/explore/workspace.ts
 *
 * It opens the real workspace session on in-memory storage and prints every row the session
 * appends to its log. No Python runs: the fake runner does what each node's `# fake:` line says,
 * and takes 300 ms. Change the steps and run it again.
 */
import { runMain } from "@effect/platform-node-shared/NodeRuntime";
import { Duration, Effect, Layer, Option, Schema } from "effect";
import {
  fakeRunner,
  fakeSource,
  Ids,
  manualAlarm,
  memoryArtifactStore,
  memoryStorage,
  openWorkspace,
  RuntimeImage,
  ulidIds,
  webCryptoHasher,
  type EditInput,
  type FakeScriptInput,
  type MemoryStorage,
  type WorkspaceSession,
} from "../../packages/application/src/index.ts";
import {
  ContentHash,
  DatasetName,
  latestUndoable,
  NodeName,
  ParamName,
  RuntimeVersion,
  Seed,
  type Actor,
  type NodeKind,
  type WorkspaceId,
} from "../../packages/domain/src/index.ts";
import { short, step, trace, tracedLog } from "./trace.ts";

const you: Actor = { _tag: "user", by: "owner" };

const image = RuntimeImage.of({
  version: RuntimeVersion.make("explore-1"),
  dependencies: {
    packages: new Map(),
    pyproject: ContentHash.make("a".repeat(64)),
    lockfile: ContentHash.make("b".repeat(64)),
  },
});

/** Opens a workspace on this storage, as its Durable Object does when it wakes. */
const open = (storage: MemoryStorage, id: WorkspaceId) =>
  Effect.gen(function* () {
    // Only ends runs that never report. Nothing here waits that long, so nothing fires it.
    const alarm = yield* manualAlarm;
    return yield* Effect.provide(
      openWorkspace(id),
      Layer.mergeAll(
        tracedLog(storage, id),
        alarm.layer,
        fakeRunner({ delay: Duration.millis(300) }).pipe(
          Layer.provide(Layer.merge(webCryptoHasher, memoryArtifactStore(storage))),
        ),
        ulidIds,
        webCryptoHasher,
        Layer.succeed(RuntimeImage, image),
      ),
    );
  });

/** An edit that creates a node whose fake run does what `script` says. */
const node = (
  name: string,
  kind: NodeKind,
  inputs: ReadonlyArray<string>,
  script: FakeScriptInput,
): EditInput => ({
  _tag: "create_node",
  name: Schema.decodeUnknownSync(NodeName)(name),
  kind,
  inputs: new Set(inputs.map((input) => Schema.decodeUnknownSync(DatasetName)(input))),
  source: Option.some(fakeSource(script)),
});

/** Prints where each node stands now. */
const show = (session: WorkspaceSession) =>
  Effect.gen(function* () {
    for (const key of (yield* session.current).history.contents.nodes.keys()) {
      const { node: each, freshness, running } = yield* session.node(key);
      const why =
        freshness._tag === "stale"
          ? `: ${freshness.reasons.map((reason) => JSON.stringify(reason)).join(", ")}`
          : "";
      const now = Option.match(running, {
        onNone: () => "",
        onSome: (run) => `  (run ${short(run.id)} in flight)`,
      });
      yield* trace("state", `${each.name.padEnd(8)} ${freshness._tag}${why}${now}`);
    }
  });

const settle = (session: WorkspaceSession) => session.awaitSettled(Duration.seconds(5));

const program = Effect.gen(function* () {
  const storage = yield* memoryStorage;
  const id = yield* Effect.provide(
    Effect.flatMap(Ids, (ids) => ids.workspace),
    ulidIds,
  );
  const session = yield* open(storage, id);

  yield* step(
    "1. Create a workspace, a param and three nodes",
    "Each edit is one history row, and nobody asks for a run: every change ends by starting",
    "whatever is ready. `sales` starts at once. `summary` and `chart` wait for its dataset.",
    "The chart's data is projected separately, once the chart has said which columns it shows.",
  );
  yield* session.create(Seed.make(42), "manual");
  const param = yield* session.edit(you, {
    _tag: "create_param",
    name: Schema.decodeUnknownSync(ParamName)("n_rows"),
    setting: { _tag: "int", min: 1, max: 1_000, step: 1, value: 100 },
  });
  yield* session.edit(
    you,
    node("sales", "generator", [], {
      params: ["n_rows"],
      writes: [{ dataset: "sales", columns: ["region", "amount"] }],
    }),
  );
  yield* session.edit(
    you,
    node("summary", "transform", ["sales"], { writes: [{ dataset: "summary" }] }),
  );
  yield* session.edit(
    you,
    node("chart", "chart", ["sales"], {
      charts: [{ dataset: "sales", columns: ["region", "amount"] }],
    }),
  );
  yield* settle(session);
  yield* show(session);

  const created = Option.getOrThrow(param.created);
  if (created._tag !== "param") return;
  const setRows = (value: number) =>
    session.edit(you, { _tag: "set_param", param: created.key, value });

  yield* step(
    "2. Change the param",
    "Only `sales` read n_rows, so only it is stale at first. `summary` goes stale when a new",
    "version of the dataset lands. `chart` never reruns: only its data is projected again.",
  );
  yield* setRows(200);
  yield* show(session);
  yield* settle(session);

  yield* step(
    "3. Change it twice, 100 ms apart",
    "The first run can no longer be right, so it is cancelled as superseded and never reports.",
  );
  yield* setRows(300);
  yield* Effect.sleep(Duration.millis(100));
  yield* setRows(400);
  yield* settle(session);

  yield* step(
    "4. Undo twice, back to n_rows = 200",
    "Undo appends a row and removes none. The first goes back to 300, which never finished a",
    "run, so a run starts. The second goes back to 200: step 2's runs match, and are reused.",
  );
  for (let times = 0; times < 2; times++) {
    const unit = latestUndoable((yield* session.current).history);
    yield* session.undo(Option.getOrThrow(unit), "owner");
  }
  yield* show(session);
  yield* settle(session);

  yield* step(
    "5. Close the workspace and open it again from its log",
    "Replaying the rows above gives the same state, so nothing runs and nothing is appended.",
  );
  const reopened = yield* open(storage, id);
  yield* show(reopened);
});

runMain(Effect.scoped(program));
