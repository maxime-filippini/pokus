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
import { Duration, Effect, Layer, Option, Order, Result, Schema, Array as Arr } from "effect";
import { Hasher, Runner, RunnerUnavailable, type RunJob } from "../ports.ts";

/**
 * A runner that runs no Python. Each line of a node's source that starts with `# fake:` says
 * what the run does; every other line is ignored. A run reads every dataset it declares.
 *
 * - `write <dataset>`: writes the dataset. Its hash follows from everything the run read, so
 *   a rerun with the same inputs writes the same version.
 * - `chart <dataset>:<column>,<column>`: returns a chart showing those columns.
 * - `param <name>` and `lib <path>`: reads the param or imports the lib module.
 * - `fail <message>`: fails, as a script that raised.
 * - `exceed <timeout|memory|dataset_size>`: is stopped by that limit.
 * - `delay <milliseconds>`: takes that long instead of the runner's delay.
 * - `hang`: never reports, as a run whose Sprite went away.
 * - `unavailable`: the runner cannot take the run.
 *
 * A projected column whose name starts with `missing` is missing from its dataset.
 */
export interface FakeRunnerOptions {
  /** How long a run takes. Reports always arrive later than the run started. */
  readonly delay: Duration.Input;
}

const fakeLine = /^#\s*fake:\s*(\w+)\s*(.*)$/;

interface Directives {
  readonly writes: ReadonlyArray<DatasetName>;
  readonly charts: ReadonlyArray<readonly [DatasetName, ReadonlyArray<ColumnName>]>;
  readonly params: ReadonlyArray<ParamName>;
  readonly lib: ReadonlyArray<LibModulePath>;
  readonly fail: Option.Option<string>;
  readonly exceed: Option.Option<RunLimit>;
  readonly delay: Option.Option<Duration.Duration>;
  readonly hang: boolean;
  readonly unavailable: boolean;
}

const none: Directives = {
  writes: [],
  charts: [],
  params: [],
  lib: [],
  fail: Option.none(),
  exceed: Option.none(),
  delay: Option.none(),
  hang: false,
  unavailable: false,
};

const decode = <S extends Schema.Decoder<unknown>>(schema: S, text: string) =>
  Result.mapError(
    Schema.decodeUnknownResult(schema)(text.trim()),
    () => `\`${text.trim()}\` is not valid`,
  );

const chartOf = (text: string) =>
  Result.gen(function* () {
    const [dataset = "", columns = ""] = text.split(":");
    return [
      yield* decode(DatasetName, dataset),
      yield* Result.all(columns.split(",").map((column) => decode(ColumnName, column))),
    ] as const;
  });

const directive = (
  directives: Directives,
  verb: string,
  argument: string,
): Result.Result<Directives, string> => {
  switch (verb) {
    case "write":
      return Result.map(decode(DatasetName, argument), (name) => ({
        ...directives,
        writes: [...directives.writes, name],
      }));
    case "chart":
      return Result.map(chartOf(argument), (chart) => ({
        ...directives,
        charts: [...directives.charts, chart],
      }));
    case "param":
      return Result.map(decode(ParamName, argument), (name) => ({
        ...directives,
        params: [...directives.params, name],
      }));
    case "lib":
      return Result.map(decode(LibModulePath, argument), (path) => ({
        ...directives,
        lib: [...directives.lib, path],
      }));
    case "fail":
      return Result.succeed({
        ...directives,
        fail: Option.some(argument.trim() || "the script raised"),
      });
    case "exceed":
      return Result.map(decode(RunLimit, argument), (limit) => ({
        ...directives,
        exceed: Option.some(limit),
      }));
    case "delay":
      return Result.map(decode(Schema.NumberFromString, argument), (millis) => ({
        ...directives,
        delay: Option.some(Duration.millis(millis)),
      }));
    case "hang":
      return Result.succeed({ ...directives, hang: true });
    case "unavailable":
      return Result.succeed({ ...directives, unavailable: true });
    default:
      return Result.fail(`\`${verb}\` is not a fake directive`);
  }
};

/** Reads the fake directives of a source. A line it cannot read fails the run. */
export const fakeDirectives = (source: string): Result.Result<Directives, string> =>
  source.split("\n").reduce<Result.Result<Directives, string>>(
    (directives, line) =>
      Result.flatMap(directives, (each) => {
        const match = fakeLine.exec(line.trim());
        return match === null
          ? Result.succeed(each)
          : directive(each, match[1] ?? "", match[2] ?? "");
      }),
    Result.succeed(none),
  );

const encodeParamValue = Schema.encodeSync(Schema.toCodecJson(ParamSettingValue));
const log = { tail: "fake run\n", truncated: false };
const rows = RowCount.make(100);
const size = ByteCount.make(4_096);
const version = PackageVersion.make("1.0.0");
const byName = Order.mapInput(Order.String, (entry: readonly [string, unknown]) => entry[0]);

/** What the run read, as a stable text to hash its outputs from. */
const inputsOf = (job: RunJob, directives: Directives) => {
  const { manifest } = job.run;
  const params = [...manifest.params].filter(([name]) => directives.params.includes(name));
  return JSON.stringify({
    code: manifest.code.hash,
    environment: manifest.environment,
    datasets: Arr.sort([...manifest.datasets], byName),
    params: Arr.sort(params, byName).map(([name, value]) => [name, encodeParamValue(value)]),
    lib: Arr.sort(
      [...manifest.lib].filter(([path]) => directives.lib.includes(path)),
      byName,
    ),
  });
};

const report = Effect.fn("FakeRunner.report")(function* (job: RunJob, directives: Directives) {
  const hasher = yield* Hasher;
  const reads = {
    datasets: new Set(job.run.manifest.datasets.keys()),
    params: new Set(directives.params),
    lib: new Set(directives.lib),
  };
  if (Option.isSome(directives.fail))
    return {
      _tag: "failed",
      reads,
      message: ErrorMessage.make(directives.fail.value.slice(0, 2_000)),
      log,
    } satisfies RunReport;
  if (Option.isSome(directives.exceed))
    return {
      _tag: "limit_exceeded",
      reads,
      limit: directives.exceed.value,
      log,
    } satisfies RunReport;
  const inputs = inputsOf(job, directives);
  const hashed = (what: string) => hasher.sha256(`${what}\n${inputs}`);
  if (job.run.kind === "chart") {
    const option: ContentHash = yield* hashed("option");
    const data = new Map(
      directives.charts.map(([dataset, columns]) => [dataset, new Set(columns)]),
    );
    return {
      _tag: "succeeded",
      reads,
      output: { _tag: "chart", option: { hash: option, size }, data },
      log,
    } satisfies RunReport;
  }
  const written = new Map<DatasetName, DatasetWritten>();
  for (const dataset of directives.writes)
    written.set(dataset, {
      hash: yield* hashed(`dataset ${dataset}`),
      size,
      rows,
      preview: yield* hashed(`preview ${dataset}`),
    });
  return {
    _tag: "succeeded",
    reads,
    output: { _tag: "datasets", written },
    log,
  } satisfies RunReport;
});

/** The fake runner, as a Layer. */
export const fakeRunner = (options: FakeRunnerOptions) =>
  Layer.effect(
    Runner,
    Effect.gen(function* () {
      const hasher = yield* Hasher;
      const delay = Duration.fromInputUnsafe(options.delay);
      return {
        run: (job) =>
          Result.match(fakeDirectives(job.source), {
            onFailure: (message) =>
              Effect.as(Effect.sleep(delay), {
                _tag: "failed",
                reads: { datasets: new Set(), params: new Set(), lib: new Set() },
                message: ErrorMessage.make(message),
                log,
              } satisfies RunReport),
            onSuccess: (directives) => {
              if (directives.unavailable)
                return Effect.fail(
                  new RunnerUnavailable({ reason: "the fake runner was told to refuse" }),
                );
              const ran = Effect.andThen(
                Effect.sleep(Option.getOrElse(directives.delay, () => delay)),
                directives.hang ? Effect.never : report(job, directives),
              );
              return Effect.provideService(ran, Hasher, hasher);
            },
          }),
        project: (key) =>
          Effect.gen(function* () {
            yield* Effect.sleep(delay);
            const missing = key.columns.filter((column) => column.startsWith("missing"));
            return Arr.isReadonlyArrayNonEmpty(missing)
              ? { _tag: "column_missing" as const, columns: missing }
              : { _tag: "projected" as const, payload: yield* hasher.sha256(payloadId(key)), size };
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
