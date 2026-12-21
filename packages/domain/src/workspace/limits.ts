import { Duration, Schema } from "effect";

/** A whole number of bytes, small enough to stay exact as a JavaScript number. */
export const ByteCount = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
).pipe(Schema.brand("ByteCount"));
export type ByteCount = typeof ByteCount.Type;

const gibibytes = (count: number) => count * 1024 ** 3;

/**
 * The most any node may raise its limits to. Provisional until the Sprite runtime confirms
 * what one run can be given.
 */
export const runLimitCeilings = {
  timeout: Duration.minutes(60),
  memory: gibibytes(8),
  datasetSize: 5_000_000_000,
} as const;

/**
 * What one run of a node may use. `datasetSize` caps each dataset the run writes, not their
 * total.
 */
export const RunLimits = Schema.Struct({
  timeout: Schema.Duration,
  memory: ByteCount,
  datasetSize: ByteCount,
})
  .check(
    Schema.makeFilter(
      ({ timeout }) =>
        (Duration.isGreaterThan(timeout, Duration.zero) &&
          Duration.isLessThanOrEqualTo(timeout, runLimitCeilings.timeout)) ||
        "the timeout must be above 0 and at most 60 minutes",
    ),
    Schema.makeFilter(
      ({ memory }) =>
        (memory > 0 && memory <= runLimitCeilings.memory) ||
        "memory must be above 0 and at most 8 GiB",
    ),
    Schema.makeFilter(
      ({ datasetSize }) =>
        (datasetSize > 0 && datasetSize <= runLimitCeilings.datasetSize) ||
        "the dataset size must be above 0 and at most 5 GB",
    ),
  )
  .annotate({ identifier: "RunLimits" });
export type RunLimits = typeof RunLimits.Type;

/** The limits of every node that has not raised its own. */
export const defaultRunLimits: RunLimits = Schema.decodeUnknownSync(RunLimits)({
  timeout: Duration.minutes(5),
  memory: gibibytes(2),
  datasetSize: 500_000_000,
});
