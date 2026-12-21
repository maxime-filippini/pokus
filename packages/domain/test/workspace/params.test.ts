import { describe, expect, it } from "@effect/vitest";
import { Option, Result, Schema } from "effect";
import {
  LocalDate,
  Param,
  ParamKey,
  ParamName,
  reconfigure,
  retype,
  setValue,
  workspaceSeedName,
  type ParamSetting,
} from "../../src/index.ts";

const key = Schema.decodeUnknownSync(ParamKey)("p_01jfq3w8x2v6k9m4p7r5t0yzab");
const param = (name: string, setting: Schema.Codec.Encoded<typeof Param>["setting"]) =>
  Schema.decodeUnknownSync(Param)({ key, name, setting });

const nRows = param("n_rows", { _tag: "number", min: 0, max: 1000, step: 10, value: 120 });
const region = param("region", { _tag: "enum", options: ["north", "south"], value: "south" });
const noise = param("noise", {
  _tag: "distribution",
  allowed: [
    { _tag: "normal", mean: { min: -10, max: 10 }, sd: { min: 0.1, max: 5 } },
    { _tag: "uniform", low: { min: 0, max: 10 }, high: { min: 0, max: 10 } },
  ],
  value: { _tag: "normal", mean: 0, sd: 1 },
});

const value = (result: Result.Result<Param, unknown>) =>
  Result.map(result, (updated) => updated.setting.value);

describe("setting a param's value", () => {
  it("accepts any value within bounds, on the step or not", () => {
    expect(value(setValue(nRows, 37.25))).toEqual(Result.succeed(37.25));
  });

  it("refuses a value outside the bounds instead of clamping it", () => {
    const result = setValue(nRows, 1200);
    expect(Result.isFailure(result)).toBe(true);
    expect(Result.getFailure(result).pipe(Option.map((error) => error._tag))).toEqual(
      Option.some("ParamValueRejected"),
    );
  });

  it("refuses a value of another type", () => {
    expect(Result.isFailure(setValue(nRows, "many"))).toBe(true);
    expect(Result.isFailure(setValue(region, 3))).toBe(true);
  });

  it("refuses an enum value that is not an option", () => {
    expect(Result.isFailure(setValue(region, "east"))).toBe(true);
  });

  it("refuses a distribution outside its family's ranges or not allowed", () => {
    expect(Result.isFailure(setValue(noise, { _tag: "normal", mean: 0, sd: 9 }))).toBe(true);
    expect(Result.isFailure(setValue(noise, { _tag: "gamma", shape: 1, scale: 1 }))).toBe(true);
    expect(value(setValue(noise, { _tag: "uniform", low: 1, high: 3 }))).toEqual(
      Result.succeed({ _tag: "uniform", low: 1, high: 3 }),
    );
  });

  it("refuses categorical weights with repeated labels or no weight at all", () => {
    const mix = param("mix", { _tag: "categorical_weights", value: [{ label: "a", weight: 1 }] });
    const repeated = [
      { label: "a", weight: 1 },
      { label: "a", weight: 2 },
    ];
    expect(Result.isFailure(setValue(mix, repeated))).toBe(true);
    expect(Result.isFailure(setValue(mix, [{ label: "a", weight: 0 }]))).toBe(true);
  });

  it("refuses a date range that ends before it starts", () => {
    const period = param("period", {
      _tag: "date_range",
      min: Option.none(),
      max: Option.none(),
      value: { start: "2026-01-01", end: "2026-12-31" },
    });
    expect(Result.isFailure(setValue(period, { start: "2026-06-01", end: "2026-05-31" }))).toBe(
      true,
    );
  });

  it("keeps the seed within 0 to 2³²−1", () => {
    const seed = param("seed", { _tag: "seed", value: 42 });
    expect(Result.isSuccess(setValue(seed, 4_294_967_295))).toBe(true);
    expect(Result.isFailure(setValue(seed, 4_294_967_296))).toBe(true);
    expect(Result.isFailure(setValue(seed, -1))).toBe(true);
  });
});

describe("reconfiguring a param", () => {
  it("keeps a value the new config still allows, and reports no adjustment", () => {
    const result = reconfigure(nRows, { _tag: "number", min: 0, max: 500, step: 1 });
    expect(Result.map(result, ({ adjustment }) => adjustment)).toEqual(
      Result.succeed(Option.none()),
    );
  });

  it("clamps a value the new bounds exclude, and reports from and to", () => {
    const result = reconfigure(nRows, { _tag: "number", min: 0, max: 100, step: 1 });
    expect(Result.map(result, ({ adjustment }) => adjustment)).toEqual(
      Result.succeed(Option.some({ from: 120, to: 100 })),
    );
  });

  it("resets an enum to its first option when its value is no longer offered", () => {
    const result = reconfigure(region, { _tag: "enum", options: ["east", "west"] });
    expect(Result.map(result, ({ param }) => param.setting.value)).toEqual(Result.succeed("east"));
  });

  it("moves a distribution to the first allowed family, at the middle of each range", () => {
    const result = reconfigure(noise, {
      _tag: "distribution",
      allowed: [{ _tag: "gamma", shape: { min: 1, max: 3 }, scale: { min: 0.5, max: 1.5 } }],
    });
    expect(Result.map(result, ({ param }) => param.setting.value)).toEqual(
      Result.succeed({ _tag: "gamma", shape: 2, scale: 1 }),
    );
  });

  it("clamps each distribution parameter into its new range", () => {
    const result = reconfigure(noise, {
      _tag: "distribution",
      allowed: [{ _tag: "normal", mean: { min: 1, max: 2 }, sd: { min: 0.1, max: 0.5 } }],
    });
    expect(Result.map(result, ({ param }) => param.setting.value)).toEqual(
      Result.succeed({ _tag: "normal", mean: 1, sd: 0.5 }),
    );
  });

  it("refuses bounds that cross, and says so", () => {
    const result = reconfigure(nRows, { _tag: "number", min: 10, max: 0, step: 1 });
    expect(
      Result.getFailure(result).pipe(
        Option.map((error) => error.reason.includes("min must not exceed max")),
      ),
    ).toEqual(Option.some(true));
  });

  it("refuses a config of another type, which needs a retype", () => {
    expect(Result.isFailure(reconfigure(nRows, { _tag: "enum", options: ["a"] }))).toBe(true);
  });
});

describe("retyping a param", () => {
  const asBool: ParamSetting = { _tag: "bool", value: true };

  it("keeps its key and name", () => {
    const result = retype(nRows, asBool);
    expect(Result.map(result, ({ key, name, setting }) => [key, name, setting])).toEqual(
      Result.succeed([nRows.key, nRows.name, asBool]),
    );
  });

  it("refuses an initial value the new config does not allow", () => {
    const enumSetting: ParamSetting = {
      _tag: "enum",
      options: ["a", "b"],
      value: "c",
    };
    expect(Result.isFailure(retype(nRows, enumSetting))).toBe(true);
  });

  it("never retypes the workspace seed", () => {
    const seed = param(workspaceSeedName, { _tag: "seed", value: 42 });
    const result = retype(seed, asBool);
    expect(Result.getFailure(result).pipe(Option.map((error) => error._tag))).toEqual(
      Option.some("WorkspaceSeedProtected"),
    );
  });
});

describe("local dates", () => {
  const accepts = (text: string) => Result.isSuccess(Schema.decodeUnknownResult(LocalDate)(text));

  it("accepts calendar dates only", () => {
    expect(accepts("2028-02-29")).toBe(true);
    expect(accepts("2026-02-29")).toBe(false);
    expect(accepts("2026-04-31")).toBe(false);
    expect(accepts("2026-13-01")).toBe(false);
    expect(accepts("2026-1-1")).toBe(false);
  });
});

it("names the workspace seed `seed`", () => {
  expect(workspaceSeedName).toBe(Schema.decodeUnknownSync(ParamName)("seed"));
});
