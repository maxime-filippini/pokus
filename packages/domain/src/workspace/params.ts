import { Array, Match, Option, Result, Schema } from "effect";
import {
  Distribution,
  DistributionRanges,
  distributionEquivalence,
  constrainDistribution,
} from "./distribution.ts";
import { LocalDate } from "./local-date.ts";
import { ParamKey, ParamName } from "./names.ts";

/** The workspace seed and every other seed param: an integer from 0 to 2³²−1. */
export const Seed = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(4_294_967_295),
).pipe(Schema.brand("Seed"));
export type Seed = typeof Seed.Type;

const Positive = Schema.Finite.check(Schema.isGreaterThan(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

interface Bounded {
  readonly min: number;
  readonly max: number;
  readonly value: number;
}

const boundsHold = [
  Schema.makeFilter(({ min, max }: Bounded) => min <= max || "min must not exceed max"),
  Schema.makeFilter(
    ({ min, max, value }: Bounded) =>
      (value >= min && value <= max) || `${value} is outside ${min} to ${max}`,
  ),
] as const;

interface DateBounds {
  readonly min: Option.Option<LocalDate>;
  readonly max: Option.Option<LocalDate>;
}

const before = (bound: Option.Option<LocalDate>, date: LocalDate) =>
  Option.match(bound, { onNone: () => false, onSome: (min) => date < min });
const after = (bound: Option.Option<LocalDate>, date: LocalDate) =>
  Option.match(bound, { onNone: () => false, onSome: (max) => date > max });

const dateBoundsHold = ({ min, max }: DateBounds) =>
  Option.isNone(min) || !after(max, min.value) || "min must not be after max";

const unique = (values: readonly string[]) => new Set(values).size === values.length;

/** A real number set with a slider and a numeric input. `step` only moves the slider. */
export const NumberSetting = Schema.TaggedStruct("number", {
  min: Schema.Finite,
  max: Schema.Finite,
  step: Positive,
  value: Schema.Finite,
}).check(...boundsHold);

/** A whole number set with a slider and a numeric input. `step` only moves the slider. */
export const IntSetting = Schema.TaggedStruct("int", {
  min: Schema.Int,
  max: Schema.Int,
  step: PositiveInt,
  value: Schema.Int,
}).check(...boundsHold);

export const BoolSetting = Schema.TaggedStruct("bool", { value: Schema.Boolean });

export const StringSetting = Schema.TaggedStruct("string", {
  value: Schema.String.check(Schema.isMaxLength(1_000)),
});

/** One of a fixed list of options. Scripts receive the option's text. */
export const EnumSetting = Schema.TaggedStruct("enum", {
  options: Schema.NonEmptyArray(Label).check(
    Schema.makeFilter((options) => unique(options) || "options must be unique"),
  ),
  value: Schema.String,
}).check(
  Schema.makeFilter(
    ({ options, value }) => options.includes(value) || `${value} is not one of the options`,
  ),
);

/** A date, optionally bounded at either end. */
export const DateSetting = Schema.TaggedStruct("date", {
  min: Schema.Option(LocalDate),
  max: Schema.Option(LocalDate),
  value: LocalDate,
}).check(
  Schema.makeFilter(dateBoundsHold),
  Schema.makeFilter(
    ({ min, max, value }) =>
      (!before(min, value) && !after(max, value)) || `${value} is outside the allowed dates`,
  ),
);

/** Both ends of a date range, inclusive. */
export const DateRange = Schema.Struct({ start: LocalDate, end: LocalDate }).check(
  Schema.makeFilter(({ start, end }) => start <= end || "the range must not end before it starts"),
);

/** A date range, optionally bounded at either end. */
export const DateRangeSetting = Schema.TaggedStruct("date_range", {
  min: Schema.Option(LocalDate),
  max: Schema.Option(LocalDate),
  value: DateRange,
}).check(
  Schema.makeFilter(dateBoundsHold),
  Schema.makeFilter(
    ({ min, max, value }) =>
      (!before(min, value.start) && !after(max, value.end)) ||
      "the range is outside the allowed dates",
  ),
);

/** A seed with a re-roll button. Scripts pass it to `pk.rng(param=…)`. */
export const SeedSetting = Schema.TaggedStruct("seed", { value: Seed });

/** A distribution chosen from the allowed families, each parameter within its range. */
export const DistributionSetting = Schema.TaggedStruct("distribution", {
  allowed: Schema.NonEmptyArray(DistributionRanges).check(
    Schema.makeFilter(
      (allowed) => unique(allowed.map((ranges) => ranges._tag)) || "a family is allowed once",
    ),
  ),
  value: Distribution,
}).check(
  Schema.makeFilter(({ allowed, value }) =>
    Option.match(
      Array.findFirst(allowed, (ranges) => ranges._tag === value._tag),
      {
        onNone: () => `${value._tag} is not an allowed family`,
        onSome: (ranges) =>
          distributionEquivalence(constrainDistribution(value, ranges), value) ||
          `the ${value._tag} parameters are outside their ranges`,
      },
    ),
  ),
);

/** One category's relative weight. Weights need not sum to 1: sampling normalises them. */
export const CategoryWeight = Schema.Struct({ label: Label, weight: NonNegative });

/** Labelled categories and their weights, all editable as one value. */
export const CategoricalWeightsSetting = Schema.TaggedStruct("categorical_weights", {
  value: Schema.NonEmptyArray(CategoryWeight).check(
    Schema.makeFilter((rows) => unique(rows.map(({ label }) => label)) || "labels must be unique"),
    Schema.makeFilter(
      (rows) => rows.some(({ weight }) => weight > 0) || "at least one weight must be above 0",
    ),
  ),
});

/** A param's type together with its config and current value, which always agree. */
export const ParamSetting = Schema.Union([
  NumberSetting,
  IntSetting,
  BoolSetting,
  StringSetting,
  EnumSetting,
  DateSetting,
  DateRangeSetting,
  SeedSetting,
  DistributionSetting,
  CategoricalWeightsSetting,
]).annotate({ identifier: "ParamSetting" });
export type ParamSetting = typeof ParamSetting.Type;

/** A workspace-wide, typed input that scripts read by name with `pk.param`. */
export const Param = Schema.Struct({
  key: ParamKey,
  name: ParamName,
  setting: ParamSetting,
}).annotate({ identifier: "Param" });
export type Param = typeof Param.Type;

/**
 * The value of any param, as a script reads it. Runs record the values they read in this
 * form, so a later change to the param shows up as a different value.
 */
export const ParamSettingValue = Schema.Union([
  Schema.Finite,
  Schema.Boolean,
  Schema.String,
  DateRange,
  Distribution,
  CategoricalWeightsSetting.fields.value,
]);
export type ParamSettingValue = typeof ParamSettingValue.Type;

/**
 * Any value a control or the agent can propose, before it is checked against a param.
 * The param's own setting decides whether it is allowed.
 */
export const ParamValue = Schema.Union([
  Schema.Finite,
  Schema.Boolean,
  Schema.String,
  Schema.Struct({ start: Schema.String, end: Schema.String }),
  Distribution,
  Schema.Array(Schema.Struct({ label: Schema.String, weight: Schema.Finite })),
]);
export type ParamValue = typeof ParamValue.Type;

/** A new config for a param that keeps its type. Types with nothing to configure have none. */
export const ParamConfig = Schema.Union([
  Schema.TaggedStruct("number", { min: Schema.Finite, max: Schema.Finite, step: Positive }),
  Schema.TaggedStruct("int", { min: Schema.Int, max: Schema.Int, step: PositiveInt }),
  Schema.TaggedStruct("enum", { options: EnumSetting.fields.options }),
  Schema.TaggedStruct("date", { min: Schema.Option(LocalDate), max: Schema.Option(LocalDate) }),
  Schema.TaggedStruct("date_range", {
    min: Schema.Option(LocalDate),
    max: Schema.Option(LocalDate),
  }),
  Schema.TaggedStruct("distribution", { allowed: DistributionSetting.fields.allowed }),
]);
export type ParamConfig = typeof ParamConfig.Type;

/** What a config change did to the value it could no longer allow. */
export interface ValueAdjustment {
  readonly from: ParamSetting["value"];
  readonly to: ParamSetting["value"];
}

/** The param does not allow the proposed value. Nothing changed. */
export class ParamValueRejected extends Schema.TaggedError<ParamValueRejected>()(
  "ParamValueRejected",
  { param: ParamName, reason: Schema.String },
) {}

/** A proposed config or setting is invalid, or belongs to another type. Nothing changed. */
export class ParamConfigRejected extends Schema.TaggedError<ParamConfigRejected>()(
  "ParamConfigRejected",
  { param: ParamName, reason: Schema.String },
) {}

/** The workspace seed is always a seed param named `seed`. Nothing changed. */
export class WorkspaceSeedProtected extends Schema.TaggedError<WorkspaceSeedProtected>()(
  "WorkspaceSeedProtected",
  { operation: Schema.Literals(["retype", "rename", "delete"]) },
) {}

/** The built-in param every workspace has, which `pk.rng()` reads by default. */
export const workspaceSeedName: ParamName = Schema.decodeUnknownSync(ParamName)("seed");

export const isWorkspaceSeed = (param: Param) => param.name === workspaceSeedName;

const decodeSetting = Schema.decodeUnknownResult(ParamSetting);

/** A setting assembled from a param's parts, not yet known to agree. */
interface CandidateSetting {
  readonly _tag: ParamSetting["_tag"];
  readonly value: ParamValue | ParamSetting["value"];
}

/** Checks a candidate setting, with the reason it is not allowed. */
const checkSetting = <E>(candidate: CandidateSetting, reject: (reason: string) => E) =>
  Result.mapError(decodeSetting(candidate), (error) => reject(error.message));

/**
 * Sets a param's value from a control or the agent's `set_param`. A value the setting does
 * not allow is refused, never adjusted, so the caller learns its proposal was wrong.
 */
export const setValue = (
  param: Param,
  value: ParamValue,
): Result.Result<Param, ParamValueRejected> =>
  Result.map(
    checkSetting(
      { ...param.setting, value },
      (reason) => new ParamValueRejected({ param: param.name, reason }),
    ),
    (setting) => ({ ...param, setting }),
  );

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

const clampDate = (date: LocalDate, { min, max }: DateBounds) =>
  before(min, date)
    ? Option.getOrElse(min, () => date)
    : after(max, date)
      ? Option.getOrElse(max, () => date)
      : date;

interface Constrained {
  readonly candidate: ParamSetting;
  readonly changed: boolean;
}

const notOfType = (config: ParamConfig) =>
  Result.fail(`this param is not of type ${config._tag}: retype it instead`);

/** The setting a new config gives, with the value moved to the nearest one the config allows. */
const constrainToConfig = (
  setting: ParamSetting,
  config: ParamConfig,
): Result.Result<Constrained, string> =>
  Match.valueTags(config, {
    number: (config) => {
      if (setting._tag !== "number") return notOfType(config);
      const value = clamp(setting.value, config.min, config.max);
      return Result.succeed({ candidate: { ...config, value }, changed: value !== setting.value });
    },
    int: (config) => {
      if (setting._tag !== "int") return notOfType(config);
      const value = clamp(setting.value, config.min, config.max);
      return Result.succeed({ candidate: { ...config, value }, changed: value !== setting.value });
    },
    enum: (config) => {
      if (setting._tag !== "enum") return notOfType(config);
      const kept = config.options.includes(setting.value);
      const value = kept ? setting.value : config.options[0];
      return Result.succeed({ candidate: { ...config, value }, changed: !kept });
    },
    date: (config) => {
      if (setting._tag !== "date") return notOfType(config);
      const value = clampDate(setting.value, config);
      return Result.succeed({ candidate: { ...config, value }, changed: value !== setting.value });
    },
    date_range: (config) => {
      if (setting._tag !== "date_range") return notOfType(config);
      const start = clampDate(setting.value.start, config);
      const end = clampDate(setting.value.end, config);
      const changed = start !== setting.value.start || end !== setting.value.end;
      return Result.succeed({ candidate: { ...config, value: { start, end } }, changed });
    },
    distribution: (config) => {
      if (setting._tag !== "distribution") return notOfType(config);
      const ranges = Option.getOrElse(
        Array.findFirst(config.allowed, (r) => r._tag === setting.value._tag),
        () => config.allowed[0],
      );
      const value = constrainDistribution(setting.value, ranges);
      return Result.succeed({
        candidate: { ...config, value },
        changed: !distributionEquivalence(value, setting.value),
      });
    },
  });

/**
 * Gives a param a new config of the same type. A value the new config still allows is kept.
 * Otherwise it is clamped into the new bounds, an enum falls back to its first option, and a
 * distribution moves into the allowed families' ranges. The adjustment says what moved, so
 * the event can read "n_rows clamped from 120 to 100".
 */
export const reconfigure = (
  param: Param,
  config: ParamConfig,
): Result.Result<
  { readonly param: Param; readonly adjustment: Option.Option<ValueAdjustment> },
  ParamConfigRejected
> => {
  const reject = (reason: string) => new ParamConfigRejected({ param: param.name, reason });
  return Result.flatMap(
    Result.mapError(constrainToConfig(param.setting, config), reject),
    ({ candidate, changed }) =>
      Result.map(checkSetting(candidate, reject), (setting) => ({
        param: { ...param, setting },
        adjustment: changed
          ? Option.some({ from: param.setting.value, to: setting.value })
          : Option.none(),
      })),
  );
};

/**
 * Gives a param a new type, keeping its key and name. The caller supplies the new config and
 * an initial value, since a sensible default can need today's date or a random seed.
 */
export const retype = (
  param: Param,
  setting: ParamSetting,
): Result.Result<Param, ParamConfigRejected | WorkspaceSeedProtected> =>
  isWorkspaceSeed(param)
    ? Result.fail(new WorkspaceSeedProtected({ operation: "retype" }))
    : Result.map(
        checkSetting(setting, (reason) => new ParamConfigRejected({ param: param.name, reason })),
        (checked) => ({ ...param, setting: checked }),
      );
