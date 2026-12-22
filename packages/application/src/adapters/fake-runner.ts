import {
  ByteCount,
  ColumnName,
  DatasetName,
  Dependencies,
  ErrorMessage,
  LibModulePath,
  PackageVersion,
  ParamName,
  ParamSettingValue,
  payloadId,
  RowCount,
  RunLimit,
  type ContentHash,
  type DatasetWritten,
  type RunReport,
} from "@pokus/domain";
import { Duration, Effect, Layer, Option, Order, Ref, Result, Schema, Array as Arr } from "effect";
import {
  ArtifactStore,
  Hasher,
  Runner,
  RunnerUnavailable,
  StorageFailure,
  type RunJob,
} from "../ports.ts";

const listOf = <S extends Schema.Constraint>(item: S) =>
  Schema.Array(item).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));

/** A dataset a fake run writes, and its columns when the script names them. */
export const FakeWrite = Schema.Struct({
  dataset: DatasetName,
  /** Absent, every column a chart asks for is there. */
  columns: Schema.optionalKey(Schema.NonEmptyArray(ColumnName)),
});

/** A dataset a fake chart shows, and the columns it projects. */
export const FakeChart = Schema.Struct({
  dataset: DatasetName,
  columns: Schema.NonEmptyArray(ColumnName),
});

/** How a fake run ends. A run has exactly one outcome. */
export const FakeOutcome = Schema.Union([
  /** Reports the datasets or chart its script names. */
  Schema.TaggedStruct("succeed", {}),
  /** Fails, as a script that raised. */
  Schema.TaggedStruct("fail", { message: Schema.String }),
  /** Is stopped by that limit. */
  Schema.TaggedStruct("exceed", { limit: RunLimit }),
  /** Never reports, as a run whose Sprite went away. */
  Schema.TaggedStruct("hang", {}),
  /** The runner refuses the run at once. */
  Schema.TaggedStruct("unavailable", {}),
]);
export type FakeOutcome = typeof FakeOutcome.Type;

/**
 * What a fake run does: the one contract between the tests that write node sources and the
 * runner that reads them. Every key may be left out of its JSON form.
 */
export const FakeScript = Schema.Struct({
  /** Datasets a generator or transform writes. A chart writes none. */
  writes: listOf(FakeWrite),
  /** Datasets a chart shows. Only a chart has any. */
  charts: listOf(FakeChart),
  /** Params the run reads. Datasets need no listing: a run reads every input. */
  params: listOf(ParamName),
  /** Lib modules the run imports. */
  lib: listOf(LibModulePath),
  /**
   * How long the run takes, in milliseconds, instead of the runner's delay. Projecting what it
   * wrote for a chart takes as long.
   */
  delay: Schema.optionalKey(Schema.DurationFromMillis),
  outcome: FakeOutcome.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ _tag: "succeed" }))),
});
export type FakeScript = typeof FakeScript.Type;
/** A script as tests write it: its JSON form, any key left out. */
export type FakeScriptInput = typeof FakeScript.Encoded;

const scriptJson = Schema.fromJsonString(FakeScript);
/** A key the script does not know, such as a typo, is refused, never ignored. */
const strict = { onExcessProperty: "error" } as const;
const decodeScript = Schema.decodeUnknownResult(scriptJson, strict);
const encodeScript = Schema.encodeSync(scriptJson);

/** The line of a node's source that holds its script, in any case and spacing. */
const scriptLine = /^#\s*fake\s*:(.*)$/i;

/**
 * The node source that makes a fake run do what `script` says. It throws on a script that
 * does not decode, so a test that names an invalid dataset fails where it wrote it.
 */
export const fakeSource = (script: FakeScriptInput): string =>
  `# fake: ${encodeScript(Schema.decodeUnknownSync(FakeScript, strict)(script))}`;

/**
 * The script a node's source holds: one `# fake:` line, followed by JSON. Every other line is
 * ignored. A source with no such line succeeds and writes nothing; a source with two, or with
 * JSON that does not decode, is refused.
 */
export const readFakeSource = (source: string): Result.Result<FakeScript, string> => {
  const lines = source
    .split("\n")
    .flatMap((line) => Option.toArray(Option.fromNullishOr(scriptLine.exec(line.trim())?.[1])));
  const [only, ...rest] = lines;
  if (rest.length > 0)
    return Result.fail(`a source holds one \`# fake:\` line, not ${lines.length}`);
  return Result.mapError(decodeScript(only ?? "{}"), (error) => `fake script: ${error.message}`);
};

/** The script of a job's source, refused when it does not fit the node's kind. */
const scriptOf = (job: RunJob) =>
  Result.flatMap(readFakeSource(job.source), (script) => {
    if (job.run.kind === "chart" && script.writes.length > 0)
      return Result.fail("a chart writes no datasets: name them in `charts`");
    if (job.run.kind !== "chart" && script.charts.length > 0)
      return Result.fail(`a ${job.run.kind} shows no chart: name its datasets in \`writes\``);
    return Result.succeed(script);
  });

/**
 * A runner that runs no Python. A node's source says what its run does with one `# fake:`
 * line holding a `FakeScript` as JSON: build it with `fakeSource`.
 *
 * Datasets it writes get hashes that follow from everything the run read, so a rerun with
 * the same inputs writes the same version. A projection asks for columns of one dataset
 * version: when the script that wrote it named its columns, any other is missing. It takes as
 * long as that script's run. The runner remembers both only for the versions it wrote itself.
 *
 * It stores a small preview of every dataset it writes, every chart option and every payload
 * in the `ArtifactStore`, so their hashes name real content a client can fetch. A preview is
 * JSON in the shape of the API's `PreviewTable`: five rows of whole numbers, one column per
 * named column, or one `value` column.
 */
export interface FakeRunnerOptions {
  /** How long a run takes. Reports always arrive later than the run started. */
  readonly delay: Duration.Input;
}

const encodeParamValue = Schema.encodeSync(Schema.toCodecJson(ParamSettingValue));
const log = { tail: "fake run\n", truncated: false };
const rows = RowCount.make(100);
const size = ByteCount.make(4_096);
const version = PackageVersion.make("1.0.0");
const byName = Order.mapInput(Order.String, (entry: readonly [string, unknown]) => entry[0]);

/** What the run read, as a stable text to hash its outputs from. */
const inputsOf = (job: RunJob, script: FakeScript) => {
  const { manifest } = job.run;
  const params = [...manifest.params].filter(([name]) => script.params.includes(name));
  return JSON.stringify({
    code: manifest.code.hash,
    environment: manifest.environment,
    datasets: Arr.sort([...manifest.datasets], byName),
    params: Arr.sort(params, byName).map(([name, value]) => [name, encodeParamValue(value)]),
    lib: Arr.sort(
      [...manifest.lib].filter(([path]) => script.lib.includes(path)),
      byName,
    ),
  });
};

/** The script behind every dataset version this runner wrote, and the columns it named, if any. */
interface FakeVersion {
  readonly delay: Duration.Duration;
  readonly columns: Option.Option<ReadonlySet<ColumnName>>;
}
type Versions = Ref.Ref<ReadonlyMap<ContentHash, FakeVersion>>;

const encoder = new TextEncoder();

/** Stores JSON in the artifact store, and answers with its hash and size. */
const storeJson = (store: ArtifactStore["Service"], value: Schema.Json) => {
  const bytes = encoder.encode(JSON.stringify(value));
  return Effect.map(store.put(bytes), (hash) => ({ hash, size: ByteCount.make(bytes.byteLength) }));
};

const previewOf = (write: typeof FakeWrite.Type): Schema.Json => {
  const names = write.columns ?? ["value"];
  return {
    columns: names.map((name) => ({ name, type: "Int64" })),
    rows: Arr.range(1, 5).map((row) => names.map((_, column) => row * (column + 1))),
  };
};

const unavailable = (error: StorageFailure) =>
  new RunnerUnavailable({ reason: `the fake runner could not store an artifact: ${error.reason}` });

const report = Effect.fn("FakeRunner.report")(function* (
  job: RunJob,
  script: FakeScript,
  delay: Duration.Duration,
  versions: Versions,
) {
  const hasher = yield* Hasher;
  const store = yield* ArtifactStore;
  const reads = {
    datasets: new Set(job.run.manifest.datasets.keys()),
    params: new Set(script.params),
    lib: new Set(script.lib),
  };
  switch (script.outcome._tag) {
    case "fail":
      return {
        _tag: "failed",
        reads,
        message: ErrorMessage.make(script.outcome.message.slice(0, 2_000)),
        log,
      } satisfies RunReport;
    case "exceed":
      return {
        _tag: "limit_exceeded",
        reads,
        limit: script.outcome.limit,
        log,
      } satisfies RunReport;
  }
  const inputs = inputsOf(job, script);
  const hashed = (what: string) => hasher.sha256(`${what}\n${inputs}`);
  if (job.run.kind === "chart") {
    const option = yield* storeJson(store, {
      title: { text: job.node },
      series: script.charts.map((chart) => ({ dataset: chart.dataset, encode: chart.columns })),
    });
    const data = new Map(script.charts.map((chart) => [chart.dataset, new Set(chart.columns)]));
    return {
      _tag: "succeeded",
      reads,
      output: { _tag: "chart", option, data },
      log,
    } satisfies RunReport;
  }
  const written = new Map<DatasetName, DatasetWritten>();
  for (const write of script.writes) {
    const hash = yield* hashed(`dataset ${write.dataset}`);
    written.set(write.dataset, {
      hash,
      size,
      rows,
      preview: (yield* storeJson(store, previewOf(write))).hash,
    });
    const columns = Option.map(Option.fromNullishOr(write.columns), (named) => new Set(named));
    yield* Ref.update(versions, (known) => new Map([...known, [hash, { delay, columns }]]));
  }
  return {
    _tag: "succeeded",
    reads,
    output: { _tag: "datasets", written },
    log,
  } satisfies RunReport;
});

const unreadable = (message: string): RunReport => ({
  _tag: "failed",
  reads: { datasets: new Set(), params: new Set(), lib: new Set() },
  message: ErrorMessage.make(message.slice(0, 2_000)),
  log,
});

/** The fake runner, as a Layer. */
export const fakeRunner = (options: FakeRunnerOptions) =>
  Layer.effect(
    Runner,
    Effect.gen(function* () {
      const hasher = yield* Hasher;
      const store = yield* ArtifactStore;
      const delay = Duration.fromInputUnsafe(options.delay);
      const versions: Versions = yield* Ref.make<ReadonlyMap<ContentHash, FakeVersion>>(new Map());
      return {
        run: (job) =>
          Result.match(scriptOf(job), {
            onFailure: (message) => Effect.as(Effect.sleep(delay), unreadable(message)),
            onSuccess: (script) => {
              if (script.outcome._tag === "unavailable")
                return Effect.fail(
                  new RunnerUnavailable({ reason: "the fake runner was told to refuse" }),
                );
              const taken = script.delay ?? delay;
              const ran = Effect.andThen(
                Effect.sleep(taken),
                script.outcome._tag === "hang"
                  ? Effect.never
                  : report(job, script, taken, versions),
              );
              return ran.pipe(
                Effect.provideService(Hasher, hasher),
                Effect.provideService(ArtifactStore, store),
                Effect.mapError(unavailable),
              );
            },
          }),
        project: (key) =>
          Effect.gen(function* () {
            const version = Option.fromNullishOr((yield* Ref.get(versions)).get(key.hash));
            yield* Effect.sleep(
              Option.match(version, { onNone: () => delay, onSome: (each) => each.delay }),
            );
            const named = Option.flatMap(version, (each) => each.columns);
            const missing = key.columns.filter((column) =>
              Option.exists(named, (each) => !each.has(column)),
            );
            if (Arr.isReadonlyArrayNonEmpty(missing))
              return { _tag: "column_missing" as const, columns: missing };
            const payload = yield* Effect.mapError(
              storeJson(store, { payload: payloadId(key) }),
              unavailable,
            );
            return { _tag: "projected" as const, payload: payload.hash, size: payload.size };
          }),
        resolve: (operation, current) =>
          Effect.gen(function* () {
            const packages = new Map(current.packages);
            if (operation._tag === "add") packages.set(operation.package, version);
            else packages.delete(operation.package);
            const listed = JSON.stringify(Arr.sort([...packages], byName));
            return Dependencies.make({
              packages,
              pyproject: yield* hasher.sha256(`pyproject\n${listed}`),
              lockfile: yield* hasher.sha256(`lockfile\n${listed}`),
            });
          }),
      };
    }),
  );
