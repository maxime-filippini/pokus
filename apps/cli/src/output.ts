import { Console, Effect, Schema } from "effect";
import { Flag, GlobalFlag } from "effect/cli";

/** How results and errors are printed. */
export const Format = GlobalFlag.Setting("format")({
  flag: Flag.Literals("format", ["json", "human"]).pipe(
    Flag.withDescription(
      "json, one line exactly as the API sends it, or human, an indented outline",
    ),
    Flag.withDefault("json"),
  ),
});

const JsonObject = Schema.Record(Schema.String, Schema.Json);
const isJsonObject = Schema.is(JsonObject);
const isJsonArray = Schema.is(Schema.Array(Schema.Json));
const isPresent = Schema.is(Schema.Struct({ _tag: Schema.Literal("Some"), value: Schema.Json }));
const isAbsent = Schema.is(Schema.Struct({ _tag: Schema.Literal("None") }));

const indent = (lines: ReadonlyArray<string>) => lines.map((line) => `  ${line}`);

/** A value as lines. Text over several lines, such as code or a log, keeps its line breaks. */
const outlineLines = (value: Schema.Json): ReadonlyArray<string> => {
  if (isAbsent(value)) return ["none"];
  if (isPresent(value)) return outlineLines(value.value);
  if (isJsonArray(value))
    return value.length === 0
      ? ["none"]
      : value.flatMap((item) => {
          const [first = "", ...rest] = outlineLines(item);
          return [`- ${first}`, ...indent(rest)];
        });
  if (isJsonObject(value))
    return Object.entries(value).flatMap(([name, field]) => {
      const lines = outlineLines(field);
      const [only = ""] = lines;
      const nested = lines.length > 1 || only.startsWith("- ");
      return nested ? [`${name}:`, ...indent(lines)] : [`${name}: ${only}`];
    });
  return String(value).trimEnd().split("\n");
};

/** Any JSON value as an indented outline, for a person to read. */
export const outline = (value: Schema.Json): string => outlineLines(value).join("\n");

const render = Effect.fn("render")(function* (value: Schema.Json) {
  return (yield* Format) === "json" ? JSON.stringify(value) : outline(value);
});

/** Prints a result on stdout, in the JSON form the API sends it in. */
export const printResult = <A, I>(schema: Schema.Codec<A, I>, value: A) =>
  Effect.flatMap(render(Schema.encodeSync(Schema.toCodecJson(schema))(value)), Console.log);

/** Prints a failure on stderr, so stdout only ever holds results. */
export const printFailure = (report: Schema.Json) => Effect.flatMap(render(report), Console.error);
