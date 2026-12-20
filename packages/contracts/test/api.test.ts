import { describe, expect, it } from "@effect/vitest";
import {
  ByteCount,
  ChangedSince,
  CodeChangedSince,
  ConfirmationMismatch,
  DependencyRejected,
  EditLocked,
  EventNotFound,
  InputCycle,
  InputsMissing,
  LibCodeChangedSince,
  LibModulePath,
  LibModuleRejected,
  NameTaken,
  NodeName,
  NodeRejected,
  NotDueForPurge,
  NotFound,
  NothingToRedo,
  NothingToRevert,
  NotUndoable,
  PackageName,
  ParamConfigRejected,
  ParamName,
  ParamValueRejected,
  RecoveryExpired,
  Revision,
  RunAlreadyFinished,
  RunNotFound,
  Seed,
  summarize,
  TitleTaken,
  TurnAlreadyFinished,
  TurnInProgress,
  TurnNotFound,
  WorkspaceCommand,
  WorkspaceDeleted,
  WorkspaceNotDeleted,
  WorkspaceNotFound,
  WorkspaceSeedProtected,
  WorkspaceTitle,
  type FinishedTurn,
} from "@pokus/domain";
import { Array, Duration, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import { Etag, HttpPlatform } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiTest } from "effect/http-api";
import {
  AgentUnavailable,
  ArtifactNotFound,
  CommandRequest,
  CorrelationId,
  Cursor,
  CursorInvalid,
  DatasetNotFound,
  IdempotencyKeyInFlight,
  IdempotencyKeyReused,
  NotSettled,
  openApiDocument,
  PokusApi,
  Prompt,
  ServiceFailure,
  type ChartResponse,
  type DatasetPreview,
  type EditResult,
  type GraphView,
  type HistoryEntry,
  type NodeDetail,
  type RunView,
  type WorkspaceSummary,
} from "../src/index.ts";
import * as fx from "./fixtures.ts";

const cursor = Schema.decodeUnknownSync(Cursor)("after:12");
const headers = { "idempotency-key": fx.key };
const workspace = { id: fx.workspaceId };
const nodeName = Schema.decodeUnknownSync(NodeName);
const paramName = Schema.decodeUnknownSync(ParamName);
const revision = Schema.decodeUnknownSync(Revision);
const libPath = Schema.decodeUnknownSync(LibModulePath)("stats.helpers");
const bytes = Schema.decodeUnknownSync(ByteCount);
const seed = Schema.decodeUnknownSync(Seed);
const prompt = Schema.decodeUnknownSync(Prompt);
const lastEvent = Option.getOrThrow(Array.last(fx.history));

const toView = (run: (typeof fx.finishedRuns)[number]): RunView => ({
  ...run,
  outcome:
    run.outcome._tag === "cancelled"
      ? run.outcome
      : run.outcome._tag === "succeeded"
        ? { _tag: "succeeded", reads: run.outcome.reads, output: run.outcome.output }
        : run.outcome._tag === "failed"
          ? {
              _tag: "failed",
              reads: run.outcome.reads,
              cause: run.outcome.cause,
              message: run.outcome.message,
            }
          : { _tag: "limit_exceeded", reads: run.outcome.reads, limit: run.outcome.limit },
});

const summary: WorkspaceSummary = {
  id: fx.workspaceId,
  mode: "manual",
  lastEvent: Option.some(fx.lastSeq),
  undo: Option.some({ _tag: "event", seq: fx.lastSeq }),
  redo: false,
  nodes: fx.nodes.map((node) => ({
    key: node.key,
    name: node.name,
    kind: node.kind,
    rebuild: node.rebuild,
    freshness: fx.freshnessOf(node.name),
    latest: Option.map(
      Option.fromNullishOr(fx.finishedRuns.findLast((run) => run.node === node.key)),
      (run) => ({
        run: run.id,
        outcome: run.outcome._tag,
        finishedAt: run.finishedAt,
      }),
    ),
    running: node.key === fx.runningRun.node ? Option.some(fx.runningRun.id) : Option.none(),
  })),
  params: fx.params,
  running: [
    {
      _tag: "running",
      id: fx.runningRun.id,
      node: fx.runningRun.node,
      kind: fx.runningRun.kind,
      trigger: fx.runningRun.trigger,
      startedAt: fx.runningRun.startedAt,
    },
  ],
  latestTurn: Option.some(fx.runningTurn),
  settled: false,
};

const nodeDetail: NodeDetail = {
  node: fx.sales,
  freshness: fx.freshnessOf("sales"),
  writes: [fx.dataset("sales")],
  readers: [fx.nodeKey("by_region")],
  running: Option.some(fx.runningRun),
  runs: fx.finishedRuns.filter((run) => run.node === fx.sales.key).map(toView),
  params: fx.params,
};

const preview: DatasetPreview = {
  dataset: fx.dataset("sales"),
  writer: fx.sales.key,
  version: fx.salesWritten,
  table: {
    columns: [
      { name: fx.column("region"), type: "str" },
      { name: fx.column("revenue"), type: "f64" },
      { name: fx.column("returned"), type: "bool" },
    ],
    rows: [
      ["north", 1_204.5, false],
      ["south", 980, null],
    ],
  },
};

const chart: ChartResponse = {
  node: fx.nodeKey("revenue_chart"),
  view: Option.some({
    option: { hash: fx.hashOf("option"), size: bytes(812) },
    data: { _tag: "pending" },
  }),
};

const graph: GraphView = {
  nodes: fx.nodes.map((node) => ({
    key: node.key,
    name: node.name,
    kind: node.kind,
    inputs: [...node.inputs],
    writes: [...fx.workspace.writers]
      .filter(([, writer]) => writer === node.key)
      .map(([name]) => name),
    freshness: fx.freshnessOf(node.name),
  })),
};

const historyEntries: ReadonlyArray<HistoryEntry> = fx.history.map((event) => ({
  seq: event.seq,
  at: event.at,
  kind: event._tag,
  actor: event._tag === "edit" ? event.actor : { _tag: "user" },
  unit: event._tag === "undo" || event._tag === "redo" ? Option.some(event.unit) : Option.none(),
  to: event._tag === "revert" ? Option.some(event.to) : Option.none(),
  summary: event.changes.flatMap(summarize),
}));

const edited: EditResult = {
  seq: Option.some(fx.lastSeq),
  changes: fx.summaries,
  created: Option.some({ _tag: "node", key: fx.nodeKey("sales") }),
};

const stoppedTurn: FinishedTurn = {
  ...fx.runningTurn,
  _tag: "finished",
  finishedAt: fx.at(20),
  end: { _tag: "stopped" },
};

const stoppedRun = toView({
  _tag: "finished",
  id: fx.runningRun.id,
  node: fx.runningRun.node,
  kind: fx.runningRun.kind,
  trigger: fx.runningRun.trigger,
  startedAt: fx.runningRun.startedAt,
  code: fx.runningRun.manifest.code,
  environment: fx.runningRun.manifest.environment,
  limits: fx.runningRun.manifest.limits,
  outcome: { _tag: "cancelled", reason: "stopped" },
  finishedAt: fx.at(20),
});

/** One request of each kind the edits endpoint takes. */
const commands: ReadonlyArray<CommandRequest> = [
  {
    _tag: "create_node",
    name: nodeName("returns"),
    kind: "transform",
    inputs: new Set([fx.dataset("sales")]),
    source: Option.none(),
  },
  {
    _tag: "create_node",
    name: nodeName("customers"),
    kind: "generator",
    inputs: new Set(),
    source: Option.some("import pokus as pk\n"),
  },
  { _tag: "rename_node", node: fx.sales.key, name: nodeName("orders") },
  {
    _tag: "save_code",
    node: fx.sales.key,
    edit: { baseRevision: revision(1), source: "import pokus as pk\n# v2\n" },
  },
  { _tag: "declare_inputs", node: fx.nodeKey("by_region"), inputs: new Set([fx.dataset("sales")]) },
  { _tag: "set_rebuild", node: fx.sales.key, rebuild: "manual" },
  {
    _tag: "set_limits",
    node: fx.sales.key,
    limits: Option.some({
      timeout: Duration.minutes(20),
      memory: bytes(4 * 1024 ** 3),
      datasetSize: bytes(1_000_000_000),
    }),
  },
  { _tag: "set_limits", node: fx.sales.key, limits: Option.none() },
  { _tag: "delete_node", node: fx.sales.key },
  {
    _tag: "create_param",
    name: paramName("region_mix"),
    setting: {
      _tag: "categorical_weights",
      value: [
        { label: "north", weight: 2 },
        { label: "south", weight: 1 },
      ],
    },
  },
  { _tag: "rename_param", param: fx.paramKey("n_rows"), name: paramName("rows") },
  { _tag: "set_param", param: fx.paramKey("n_rows"), value: 5_000 },
  {
    _tag: "reconfigure_param",
    param: fx.paramKey("n_rows"),
    config: { _tag: "int", min: 0, max: 1_000_000, step: 100 },
  },
  {
    _tag: "retype_param",
    param: fx.paramKey("n_rows"),
    setting: { _tag: "number", min: 0, max: 1, step: 0.1, value: 0.5 },
  },
  { _tag: "delete_param", param: fx.paramKey("n_rows") },
  { _tag: "create_lib", path: libPath, source: "def helper():\n    return 1\n" },
  {
    _tag: "save_lib",
    path: libPath,
    edit: { baseRevision: revision(1), source: "def helper():\n    return 2\n" },
  },
  { _tag: "delete_lib", path: libPath },
  { _tag: "add_package", package: Schema.decodeUnknownSync(PackageName)("polars-ds") },
  { _tag: "remove_package", package: Schema.decodeUnknownSync(PackageName)("polars-ds") },
];

/** The endpoints whose handler ran, as `group.endpoint`. */
const handled = new Set<string>();

/** Checks what the handler received, then answers. Runs only inside a handler. */
const serve = <A>(endpoint: string, check: () => void, response: A) =>
  Effect.sync(() => {
    check();
    handled.add(endpoint);
    return response;
  });

const sameHeaders = (received: { readonly "idempotency-key": string }) =>
  expect(received["idempotency-key"]).toBe(fx.key);

const WorkspacesLive = HttpApiBuilder.group(PokusApi, "workspaces", (handlers) =>
  handlers
    .handle("list", ({ query }) =>
      serve(
        "workspaces.list",
        () =>
          expect(query).toEqual({
            status: Option.some("deleted"),
            cursor: Option.some(cursor),
            limit: Option.some(20),
          }),
        { items: [fx.deletedEntry], next: Option.some(cursor) },
      ),
    )
    .handle("create", ({ payload, headers: received }) =>
      serve(
        "workspaces.create",
        () => {
          sameHeaders(received);
          expect(payload).toEqual({
            title: fx.liveEntry.title,
            seed: Option.some(42),
            prompt: Option.none(),
          });
        },
        fx.liveEntry,
      ),
    )
    .handle("rename", ({ params, payload }) =>
      serve(
        "workspaces.rename",
        () => {
          expect(params).toEqual(workspace);
          expect(payload.title).toBe("Retail demo 2");
        },
        { ...fx.liveEntry, title: Schema.decodeUnknownSync(WorkspaceTitle)("Retail demo 2") },
      ),
    )
    .handle("delete", ({ payload }) =>
      serve(
        "workspaces.delete",
        () => expect(payload).toEqual({ confirmation: "Old experiment" }),
        fx.deletedEntry,
      ),
    )
    .handle("restore", ({ params }) =>
      serve("workspaces.restore", () => expect(params.id).toBe(fx.otherWorkspaceId), {
        ...fx.deletedEntry,
        _tag: "live" as const,
      }),
    )
    .handle("purge", ({ params }) =>
      serve("workspaces.purge", () => expect(params.id).toBe(fx.otherWorkspaceId), undefined),
    ),
);

const EditsLive = HttpApiBuilder.group(PokusApi, "edits", (handlers) =>
  handlers
    .handle("command", ({ payload }) =>
      serve("edits.command", () => expect(commands).toContainEqual(payload), edited),
    )
    .handle("undo", ({ payload }) =>
      serve(
        "edits.undo",
        () => expect(payload.unit).toEqual(Option.some({ _tag: "turn", turn: fx.turnId("ask") })),
        edited,
      ),
    )
    .handle("redo", ({ params }) =>
      serve("edits.redo", () => expect(params).toEqual(workspace), edited),
    )
    .handle("revert", ({ payload }) =>
      serve("edits.revert", () => expect(payload.seq).toBe(fx.lastSeq), edited),
    )
    .handle("mode", ({ payload }) =>
      serve("edits.mode", () => expect(payload.mode).toBe("agent"), { mode: "agent" as const }),
    ),
);

const RunsLive = HttpApiBuilder.group(PokusApi, "runs", (handlers) =>
  handlers
    .handle("request", ({ params }) =>
      serve("runs.request", () => expect(params.node).toBe(fx.sales.key), {
        run: fx.runningRun.id,
      }),
    )
    .handle("stop", ({ params }) =>
      serve("runs.stop", () => expect(params.run).toBe(fx.runningRun.id), stoppedRun),
    ),
);

const TurnsLive = HttpApiBuilder.group(PokusApi, "turns", (handlers) =>
  handlers
    .handle("start", ({ payload }) =>
      serve(
        "turns.start",
        () =>
          expect(payload).toEqual({
            origin: { _tag: "inline", node: fx.sales.key },
            prompt: "Add a region column",
          }),
        fx.runningTurn,
      ),
    )
    .handle("stop", ({ params }) =>
      serve("turns.stop", () => expect(params.turn).toBe(fx.turnId("ask")), stoppedTurn),
    ),
);

const ReadsLive = HttpApiBuilder.group(PokusApi, "reads", (handlers) =>
  handlers
    .handle("summary", ({ params }) =>
      serve("reads.summary", () => expect(params).toEqual(workspace), summary),
    )
    .handle("settled", ({ query }) =>
      serve(
        "reads.settled",
        () => expect(query.timeout).toEqual(Option.some(Duration.millis(2_500))),
        {
          ...summary,
          settled: true,
        },
      ),
    )
    .handle("node", ({ params }) =>
      serve("reads.node", () => expect(params.node).toBe(fx.sales.key), nodeDetail),
    )
    .handle("runLog", ({ params }) =>
      serve("reads.runLog", () => expect(params.run).toBe(fx.runId("sales")), {
        run: fx.runId("sales"),
        log: Option.some({ tail: "rows: 1000\n", truncated: true }),
      }),
    )
    .handle("preview", ({ params }) =>
      serve("reads.preview", () => expect(params.name).toBe("sales"), preview),
    )
    .handle("chart", ({ params }) =>
      serve("reads.chart", () => expect(params.node).toBe(fx.nodeKey("revenue_chart")), chart),
    )
    .handle("artifact", ({ params }) =>
      serve(
        "reads.artifact",
        () => expect(params.hash).toBe(fx.hashOf("option")),
        new TextEncoder().encode('{"series":[]}'),
      ),
    )
    .handle("graph", () => serve("reads.graph", () => undefined, graph))
    .handle("history", ({ query }) =>
      serve(
        "reads.history",
        () =>
          expect(query).toEqual({
            node: Option.some(fx.sales.key),
            actor: Option.some("user"),
            turn: Option.none(),
            cursor: Option.none(),
            limit: Option.some(2),
          }),
        { items: historyEntries.slice(0, 2), next: Option.some(cursor) },
      ),
    )
    .handle("historyEvent", ({ params }) =>
      serve("reads.historyEvent", () => expect(params.seq).toBe(fx.lastSeq), lastEvent),
    ),
);

const DiscoveryLive = HttpApiBuilder.group(PokusApi, "discovery", (handlers) =>
  handlers.handle("openapi", () => serve("discovery.openapi", () => undefined, openApiDocument())),
);

const TestPlatform = Layer.mergeAll(HttpPlatform.layer, Etag.layer, Path.layer).pipe(
  Layer.provideMerge(FileSystem.layerNoop({})),
);

const Handlers = Layer.mergeAll(
  WorkspacesLive,
  EditsLive,
  RunsLive,
  TurnsLive,
  ReadsLive,
  DiscoveryLive,
);

const allEndpoints = () => {
  const names: string[] = [];
  HttpApi.reflect(PokusApi, {
    onGroup: () => undefined,
    onEndpoint: ({ group, endpoint }) => names.push(`${group.identifier}.${endpoint.identifier}`),
  });
  return names.sort();
};

describe("the HTTP contract", () => {
  it.effect("round-trips every request and response through JSON, with domain fixtures", () =>
    Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(PokusApi, [
        "workspaces",
        "edits",
        "runs",
        "turns",
        "reads",
        "discovery",
      ]);

      expect(
        yield* client.workspaces.list({
          query: {
            status: Option.some("deleted"),
            cursor: Option.some(cursor),
            limit: Option.some(20),
          },
        }),
      ).toEqual({ items: [fx.deletedEntry], next: Option.some(cursor) });
      expect(
        yield* client.workspaces.create({
          headers,
          payload: {
            title: fx.liveEntry.title,
            seed: Option.some(seed(42)),
            prompt: Option.none(),
          },
        }),
      ).toEqual(fx.liveEntry);
      expect(
        (yield* client.workspaces.rename({
          params: workspace,
          headers,
          payload: { title: Schema.decodeUnknownSync(WorkspaceTitle)("Retail demo 2") },
        })).title,
      ).toBe("Retail demo 2");
      expect(
        yield* client.workspaces.delete({
          params: { id: fx.otherWorkspaceId },
          headers,
          payload: { confirmation: "Old experiment" },
        }),
      ).toEqual(fx.deletedEntry);
      expect(
        (yield* client.workspaces.restore({ params: { id: fx.otherWorkspaceId }, headers }))._tag,
      ).toBe("live");
      yield* client.workspaces.purge({ params: { id: fx.otherWorkspaceId }, headers });

      for (const payload of commands)
        expect(yield* client.edits.command({ params: workspace, headers, payload })).toEqual(
          edited,
        );
      expect(
        yield* client.edits.undo({
          params: workspace,
          headers,
          payload: { unit: Option.some({ _tag: "turn", turn: fx.turnId("ask") }) },
        }),
      ).toEqual(edited);
      expect(yield* client.edits.redo({ params: workspace, headers })).toEqual(edited);
      expect(
        yield* client.edits.revert({ params: workspace, headers, payload: { seq: fx.lastSeq } }),
      ).toEqual(edited);
      expect(
        yield* client.edits.mode({ params: workspace, headers, payload: { mode: "agent" } }),
      ).toEqual({ mode: "agent" });

      expect(
        yield* client.runs.request({ params: { ...workspace, node: fx.sales.key }, headers }),
      ).toEqual({ run: fx.runningRun.id });
      expect(
        yield* client.runs.stop({ params: { ...workspace, run: fx.runningRun.id }, headers }),
      ).toEqual(stoppedRun);

      expect(
        yield* client.turns.start({
          params: workspace,
          headers,
          payload: {
            origin: { _tag: "inline", node: fx.sales.key },
            prompt: prompt("Add a region column"),
          },
        }),
      ).toEqual(fx.runningTurn);
      expect(
        yield* client.turns.stop({ params: { ...workspace, turn: fx.turnId("ask") }, headers }),
      ).toEqual(stoppedTurn);

      expect(yield* client.reads.summary({ params: workspace })).toEqual(summary);
      expect(
        yield* client.reads.settled({
          params: workspace,
          query: { timeout: Option.some(Duration.millis(2_500)) },
        }),
      ).toEqual({ ...summary, settled: true });
      expect(yield* client.reads.node({ params: { ...workspace, node: fx.sales.key } })).toEqual(
        nodeDetail,
      );
      expect(
        yield* client.reads.runLog({ params: { ...workspace, run: fx.runId("sales") } }),
      ).toEqual({
        run: fx.runId("sales"),
        log: Option.some({ tail: "rows: 1000\n", truncated: true }),
      });
      expect(
        yield* client.reads.preview({ params: { ...workspace, name: fx.dataset("sales") } }),
      ).toEqual(preview);
      expect(
        yield* client.reads.chart({ params: { ...workspace, node: fx.nodeKey("revenue_chart") } }),
      ).toEqual(chart);
      expect(
        new TextDecoder().decode(
          yield* client.reads.artifact({ params: { ...workspace, hash: fx.hashOf("option") } }),
        ),
      ).toBe('{"series":[]}');
      expect(yield* client.reads.graph({ params: workspace })).toEqual(graph);
      expect(
        yield* client.reads.history({
          params: workspace,
          query: {
            node: Option.some(fx.sales.key),
            actor: Option.some("user"),
            turn: Option.none(),
            cursor: Option.none(),
            limit: Option.some(2),
          },
        }),
      ).toEqual({ items: historyEntries.slice(0, 2), next: Option.some(cursor) });
      expect(
        yield* client.reads.historyEvent({ params: { ...workspace, seq: fx.lastSeq } }),
      ).toEqual(lastEvent);

      expect(yield* client.discovery.openapi()).toEqual(
        JSON.parse(JSON.stringify(openApiDocument())),
      );

      expect([...handled].sort()).toEqual(allEndpoints());
    }).pipe(Effect.provide(Handlers), Effect.provide(TestPlatform), Effect.scoped),
  );
});

const purgeAt = fx.deletedEntry._tag === "deleted" ? fx.deletedEntry.purgeAt : fx.at(0);
const correlation = Schema.decodeUnknownSync(CorrelationId)("req_0123456789");

/** A failure, and how it reads back after a trip through JSON. */
const sample = <S extends Schema.Codec<{ readonly _tag: string }, unknown>>(
  schema: S,
  value: S["Type"],
) => ({
  value,
  roundTrip: () => {
    const codec = Schema.toCodecJson(schema);
    const json = JSON.stringify(Schema.encodeSync(codec)(value));
    return { json, decoded: Schema.decodeUnknownSync(codec)(JSON.parse(json)) };
  },
});

/** One of every failure the API declares, with synthetic fields. */
const failures = [
  sample(NotFound, new NotFound({ what: "node", id: fx.sales.key })),
  sample(WorkspaceNotFound, new WorkspaceNotFound({ workspace: fx.workspaceId })),
  sample(RunNotFound, new RunNotFound({ run: fx.runningRun.id })),
  sample(TurnNotFound, new TurnNotFound({ turn: fx.turnId("ask") })),
  sample(EventNotFound, new EventNotFound({ seq: fx.lastSeq })),
  sample(NameTaken, new NameTaken({ what: "param", name: "n_rows" })),
  sample(TitleTaken, new TitleTaken({ title: fx.liveEntry.title })),
  sample(
    CodeChangedSince,
    new CodeChangedSince({
      node: fx.sales.name,
      baseRevision: revision(1),
      currentRevision: revision(3),
    }),
  ),
  sample(
    LibCodeChangedSince,
    new LibCodeChangedSince({
      module: libPath,
      baseRevision: revision(1),
      currentRevision: revision(2),
    }),
  ),
  sample(
    ChangedSince,
    new ChangedSince({
      changed: [{ _tag: "node", name: fx.sales.name }, { _tag: "dependencies" }],
    }),
  ),
  sample(EditLocked, new EditLocked({ reason: "turn_running" })),
  sample(TurnInProgress, new TurnInProgress({ turn: fx.turnId("ask") })),
  sample(TurnAlreadyFinished, new TurnAlreadyFinished({ turn: fx.turnId("ask") })),
  sample(RunAlreadyFinished, new RunAlreadyFinished({ run: fx.runningRun.id })),
  sample(WorkspaceDeleted, new WorkspaceDeleted({ workspace: fx.otherWorkspaceId })),
  sample(WorkspaceNotDeleted, new WorkspaceNotDeleted({ workspace: fx.workspaceId })),
  sample(NotDueForPurge, new NotDueForPurge({ workspace: fx.otherWorkspaceId, purgeAt })),
  sample(NotUndoable, new NotUndoable({ unit: { _tag: "event", seq: fx.lastSeq } })),
  sample(NothingToRedo, new NothingToRedo()),
  sample(NothingToRevert, new NothingToRevert({ to: fx.lastSeq })),
  sample(RecoveryExpired, new RecoveryExpired({ workspace: fx.otherWorkspaceId, purgeAt })),
  sample(
    NodeRejected,
    new NodeRejected({
      node: fx.sales.name,
      reason: "a generator reads params only, never datasets",
    }),
  ),
  sample(
    InputCycle,
    new InputCycle({
      node: fx.sales.name,
      cycle: [fx.sales.name, nodeName("by_region"), fx.sales.name],
    }),
  ),
  sample(
    InputsMissing,
    new InputsMissing({ node: fx.sales.name, datasets: [fx.dataset("customers")] }),
  ),
  sample(WorkspaceSeedProtected, new WorkspaceSeedProtected({ operation: "delete" })),
  sample(
    ParamValueRejected,
    new ParamValueRejected({ param: paramName("n_rows"), reason: "5 is outside 10 to 100000" }),
  ),
  sample(
    ParamConfigRejected,
    new ParamConfigRejected({ param: paramName("n_rows"), reason: "min must not exceed max" }),
  ),
  sample(
    LibModuleRejected,
    new LibModuleRejected({ module: libPath, reason: "source is too long" }),
  ),
  sample(
    DependencyRejected,
    new DependencyRejected({
      package: Schema.decodeUnknownSync(PackageName)("polars-ds"),
      reason: "polars-ds is not a dependency",
    }),
  ),
  sample(ConfirmationMismatch, new ConfirmationMismatch({ workspace: fx.workspaceId })),
  sample(ServiceFailure, new ServiceFailure({ correlation, outcome: "unknown" })),
  sample(IdempotencyKeyReused, new IdempotencyKeyReused({ key: fx.key })),
  sample(IdempotencyKeyInFlight, new IdempotencyKeyInFlight({ key: fx.key })),
  sample(CursorInvalid, new CursorInvalid()),
  sample(DatasetNotFound, new DatasetNotFound({ dataset: fx.dataset("customers") })),
  sample(ArtifactNotFound, new ArtifactNotFound({ hash: fx.hashOf("missing") })),
  sample(AgentUnavailable, new AgentUnavailable({ reason: "spend_limit" })),
  sample(
    NotSettled,
    new NotSettled({
      pending: {
        running: [fx.runningRun.id],
        ready: [fx.nodeKey("by_region")],
        turn: Option.some(fx.turnId("ask")),
        projections: 1,
      },
    }),
  ),
];

/** The status each failure has on the wire. */
const statuses = new Map([
  ["NotFound", 404],
  ["WorkspaceNotFound", 404],
  ["RunNotFound", 404],
  ["TurnNotFound", 404],
  ["EventNotFound", 404],
  ["DatasetNotFound", 404],
  ["ArtifactNotFound", 404],
  ["NameTaken", 409],
  ["TitleTaken", 409],
  ["CodeChangedSince", 409],
  ["LibCodeChangedSince", 409],
  ["ChangedSince", 409],
  ["EditLocked", 409],
  ["TurnInProgress", 409],
  ["TurnAlreadyFinished", 409],
  ["RunAlreadyFinished", 409],
  ["WorkspaceDeleted", 409],
  ["WorkspaceNotDeleted", 409],
  ["NotDueForPurge", 409],
  ["NotUndoable", 409],
  ["NothingToRedo", 409],
  ["NothingToRevert", 409],
  ["IdempotencyKeyInFlight", 409],
  ["RecoveryExpired", 410],
  ["NodeRejected", 422],
  ["InputCycle", 422],
  ["InputsMissing", 422],
  ["WorkspaceSeedProtected", 422],
  ["ParamValueRejected", 422],
  ["ParamConfigRejected", 422],
  ["LibModuleRejected", 422],
  ["DependencyRejected", 422],
  ["ConfirmationMismatch", 422],
  ["IdempotencyKeyReused", 422],
  ["CursorInvalid", 400],
  ["NotSettled", 408],
  ["ServiceFailure", 500],
  ["AgentUnavailable", 503],
]);

describe("the contract's failures", () => {
  it("round-trip through JSON with a stable tag and status, on every endpoint that declares them", () => {
    const declared: string[] = [];
    HttpApi.reflect(PokusApi, {
      onGroup: () => undefined,
      onEndpoint: ({ group, endpoint, errors }) => {
        for (const [status, schemas] of errors)
          for (const schema of schemas) {
            const failure = failures.find((each) => Schema.is(schema)(each.value));
            expect(
              failure,
              `${group.identifier}.${endpoint.identifier}: a ${status} fixture`,
            ).toBeDefined();
            if (failure === undefined) continue;
            const { json, decoded } = failure.roundTrip();
            expect(decoded).toEqual(failure.value);
            expect(JSON.parse(json)).toHaveProperty("_tag", failure.value._tag);
            expect(status, failure.value._tag).toBe(statuses.get(failure.value._tag));
            declared.push(failure.value._tag);
          }
      },
    });
    expect(new Set(declared)).toEqual(new Set(failures.map((each) => each.value._tag)));
  });
});

describe("the edit requests", () => {
  const tags = (schema: {
    readonly members: ReadonlyArray<{ readonly fields: { readonly _tag: Schema.tag<string> } }>;
  }) => new Set(schema.members.map((member) => member.fields._tag.schema.literal));

  it("cover every command the domain takes, and nothing else", () => {
    expect(tags(CommandRequest)).toEqual(tags(WorkspaceCommand));
    expect(new Set(commands.map((command) => command._tag))).toEqual(tags(CommandRequest));
  });
});

describe("the OpenAPI document", () => {
  it("matches the committed snapshot", async () => {
    await expect(`${JSON.stringify(openApiDocument(), null, 2)}\n`).toMatchFileSnapshot(
      "../openapi.json",
    );
  });
});
