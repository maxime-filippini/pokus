import { describe, expect, it } from "@effect/vitest";
import { Exit, Schema } from "effect";
import {
  ContentHash,
  DatasetName,
  LibModulePath,
  NodeKey,
  NodeName,
  ParamKey,
  ParamName,
  RunId,
  TurnId,
} from "../../src/index.ts";

const accepts = (schema: Schema.Decoder<unknown>, value: string) =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema)(value));

describe("workspace names", () => {
  it.each([NodeName, DatasetName, ParamName])("accepts snake_case identifiers", (schema) => {
    for (const name of ["orders", "orders_by_day", "q4", "x", "a".repeat(64)])
      expect(accepts(schema, name)).toBe(true);
  });

  it.each([NodeName, DatasetName, ParamName])("rejects anything else", (schema) => {
    for (const name of ["", "Orders", "1st", "_private", "my-node", "a b", "é", "a".repeat(65)])
      expect(accepts(schema, name)).toBe(false);
  });

  it("keeps node, dataset and param names apart", () => {
    const node = Schema.decodeUnknownSync(NodeName)("orders");
    const dataset = Schema.decodeUnknownSync(DatasetName)("orders");
    // @ts-expect-error A dataset name is not a node name, even when the text matches.
    const mixedUp: NodeName = dataset;
    expect(mixedUp).toBe(node);
  });

  it("accepts lib module paths that Python can import", () => {
    for (const path of ["stats", "stats.distributions", "io.export_helpers"])
      expect(accepts(LibModulePath, path)).toBe(true);
    for (const path of ["", "stats.", ".stats", "stats..x", "class", "stats.import", "Stats"])
      expect(accepts(LibModulePath, path)).toBe(false);
  });

  it("accepts only generated keys with their own prefix", () => {
    expect(accepts(NodeKey, "n_01jfq3w8x2v6k9m4p7r5t0yzab")).toBe(true);
    expect(accepts(ParamKey, "p_01jfq3w8x2v6k9m4p7r5t0yzab")).toBe(true);
    expect(accepts(RunId, "r_01jfq3w8x2v6k9m4p7r5t0yzab")).toBe(true);
    expect(accepts(TurnId, "t_01jfq3w8x2v6k9m4p7r5t0yzab")).toBe(true);
    expect(accepts(ParamKey, "n_01jfq3w8x2v6k9m4p7r5t0yzab")).toBe(false);
    expect(accepts(RunId, "t_01jfq3w8x2v6k9m4p7r5t0yzab")).toBe(false);
    for (const key of [
      "orders",
      "n_",
      "n_01JFQ3W8X2V6K9M4P7R5T0YZAB",
      "x_01jfq3w8x2v6k9m4p7r5t0yzab",
    ])
      expect(accepts(NodeKey, key)).toBe(false);
  });

  it("accepts content hashes as lowercase sha256 hex", () => {
    expect(accepts(ContentHash, "a".repeat(64))).toBe(true);
    for (const hash of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64)])
      expect(accepts(ContentHash, hash)).toBe(false);
  });
});
