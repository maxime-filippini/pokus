import { Match, Option, Schema } from "effect";

/*
 * Each family is written in the parameters people usually think in. The `pk` helper library
 * turns them into scipy's own when it builds the frozen distribution.
 */

const Real = Schema.Finite;
const Positive = Schema.Finite.check(Schema.isGreaterThan(0));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Probability = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(1),
);
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Normal = Schema.TaggedStruct("normal", { mean: Real, sd: Positive });
export const LogNormal = Schema.TaggedStruct("lognormal", { mu: Real, sigma: Positive });
export const Uniform = Schema.TaggedStruct("uniform", { low: Real, high: Real }).check(
  Schema.makeFilter(({ low, high }) => low < high || "low must be below high"),
);
export const Exponential = Schema.TaggedStruct("exponential", { mean: Positive });
export const Gamma = Schema.TaggedStruct("gamma", { shape: Positive, scale: Positive });
export const Beta = Schema.TaggedStruct("beta", { a: Positive, b: Positive });
export const Poisson = Schema.TaggedStruct("poisson", { mean: NonNegative });
export const Binomial = Schema.TaggedStruct("binomial", { n: Count, p: Probability });

/** One distribution with its parameters, such as `{ _tag: "normal", mean: 0, sd: 1 }`. */
export const Distribution = Schema.Union([
  Normal,
  LogNormal,
  Uniform,
  Exponential,
  Gamma,
  Beta,
  Poisson,
  Binomial,
]).annotate({ identifier: "Distribution" });
export type Distribution = typeof Distribution.Type;
export type DistributionFamily = Distribution["_tag"];

/** The interval a parameter's slider covers, inclusive at both ends. */
export interface Range {
  readonly min: number;
  readonly max: number;
}

/** A range whose ends both satisfy the parameter's own constraint, such as `sd > 0`. */
const RangeOf = (bound: typeof Real) =>
  Schema.Struct({ min: bound, max: bound }).check(
    Schema.makeFilter(({ min, max }) => min <= max || "min must not exceed max"),
  );

/** The ranges a distribution param allows for each parameter of one family. */
export const DistributionRanges = Schema.Union([
  Schema.TaggedStruct("normal", { mean: RangeOf(Real), sd: RangeOf(Positive) }),
  Schema.TaggedStruct("lognormal", { mu: RangeOf(Real), sigma: RangeOf(Positive) }),
  Schema.TaggedStruct("uniform", { low: RangeOf(Real), high: RangeOf(Real) }).check(
    Schema.makeFilter(
      ({ low, high }) =>
        low.min < high.max || "the low range must start below the high range's end",
    ),
  ),
  Schema.TaggedStruct("exponential", { mean: RangeOf(Positive) }),
  Schema.TaggedStruct("gamma", { shape: RangeOf(Positive), scale: RangeOf(Positive) }),
  Schema.TaggedStruct("beta", { a: RangeOf(Positive), b: RangeOf(Positive) }),
  Schema.TaggedStruct("poisson", { mean: RangeOf(NonNegative) }),
  Schema.TaggedStruct("binomial", { n: RangeOf(Count), p: RangeOf(Probability) }),
]).annotate({ identifier: "DistributionRanges" });
export type DistributionRanges = typeof DistributionRanges.Type;

const clamp = (x: number, range: Range) => Math.min(Math.max(x, range.min), range.max);
const middle = (range: Range) => (range.min + range.max) / 2;

/** The current parameter clamped into its range, or the range's middle when there is none. */
const constrain = <D>(current: Option.Option<D>, read: (distribution: D) => number, range: Range) =>
  Option.match(current, {
    onNone: () => middle(range),
    onSome: (distribution) => clamp(read(distribution), range),
  });

const ofFamily = <F extends DistributionFamily>(distribution: Distribution, family: F) =>
  Option.liftPredicate(
    distribution,
    (d): d is Extract<Distribution, { readonly _tag: F }> => d._tag === family,
  );

/**
 * The nearest distribution the ranges allow. Of the same family, each parameter is clamped
 * into its range. Of another family, each parameter sits at the middle of its range. A
 * uniform whose clamped ends cross widens to its ranges' outer ends.
 */
export const constrainDistribution = (
  distribution: Distribution,
  ranges: DistributionRanges,
): Distribution =>
  Match.valueTags(ranges, {
    normal: (ranges): Distribution => {
      const same = ofFamily(distribution, "normal");
      return {
        _tag: "normal",
        mean: constrain(same, (d) => d.mean, ranges.mean),
        sd: constrain(same, (d) => d.sd, ranges.sd),
      };
    },
    lognormal: (ranges): Distribution => {
      const same = ofFamily(distribution, "lognormal");
      return {
        _tag: "lognormal",
        mu: constrain(same, (d) => d.mu, ranges.mu),
        sigma: constrain(same, (d) => d.sigma, ranges.sigma),
      };
    },
    uniform: (ranges): Distribution => {
      const same = ofFamily(distribution, "uniform");
      const low = constrain(same, (d) => d.low, ranges.low);
      const high = constrain(same, (d) => d.high, ranges.high);
      return low < high
        ? { _tag: "uniform", low, high }
        : { _tag: "uniform", low: ranges.low.min, high: ranges.high.max };
    },
    exponential: (ranges): Distribution => ({
      _tag: "exponential",
      mean: constrain(ofFamily(distribution, "exponential"), (d) => d.mean, ranges.mean),
    }),
    gamma: (ranges): Distribution => {
      const same = ofFamily(distribution, "gamma");
      return {
        _tag: "gamma",
        shape: constrain(same, (d) => d.shape, ranges.shape),
        scale: constrain(same, (d) => d.scale, ranges.scale),
      };
    },
    beta: (ranges): Distribution => {
      const same = ofFamily(distribution, "beta");
      return {
        _tag: "beta",
        a: constrain(same, (d) => d.a, ranges.a),
        b: constrain(same, (d) => d.b, ranges.b),
      };
    },
    poisson: (ranges): Distribution => ({
      _tag: "poisson",
      mean: constrain(ofFamily(distribution, "poisson"), (d) => d.mean, ranges.mean),
    }),
    binomial: (ranges): Distribution => {
      const same = ofFamily(distribution, "binomial");
      return {
        _tag: "binomial",
        n: Math.floor(constrain(same, (d) => d.n, ranges.n)),
        p: constrain(same, (d) => d.p, ranges.p),
      };
    },
  });

export const distributionEquivalence = Schema.toEquivalence(Distribution);
