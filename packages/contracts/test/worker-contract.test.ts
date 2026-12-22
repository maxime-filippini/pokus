import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { PayloadKey, Projection, RunManifest, RunReport } from "@pokus/domain";
import { Schema } from "effect";
import { PreviewTable } from "../src/index.ts";

/**
 * The golden files the Python worker's own tests produce, in
 * `python/tests/fixtures/contract`. They are data that crosses a process boundary, not modules, so
 * this reads them as files.
 */
const contract = new URL("../../../python/tests/fixtures/contract/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, contract), "utf8");

/** The files of this name, one per case, by path. */
const cases = (name: string) =>
  readdirSync(contract, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(`/${name}`))
    .toSorted();

/** Decodes a file and encodes it again, which gives back every key only if both sides agree. */
const roundTrip = <A, I>(schema: Schema.Codec<A, I>, file: string) => {
  const codec = Schema.fromJsonString(Schema.toCodecJson(schema));
  const value = Schema.decodeUnknownSync(codec, { onExcessProperty: "error" })(read(file));
  expect(JSON.parse(Schema.encodeSync(codec)(value))).toEqual(JSON.parse(read(file)));
  return value;
};

describe("the Python worker's contract", () => {
  it("decodes every manifest", () => {
    const manifests = cases("manifest.json");
    expect(manifests).toHaveLength(4);
    for (const file of manifests) roundTrip(RunManifest, file);
  });

  it("decodes a report of each outcome and output", () => {
    const reports = cases("report.json").map((file) => roundTrip(RunReport, file));
    expect(
      reports.map((report) =>
        report._tag === "succeeded" ? `${report._tag} ${report.output._tag}` : report._tag,
      ),
    ).toEqual(["failed", "limit_exceeded", "succeeded chart", "succeeded datasets"]);
  });

  it("decodes payload keys and both projections", () => {
    for (const file of cases("key.json")) roundTrip(PayloadKey, file);
    expect(cases("projection.json").map((file) => roundTrip(Projection, file)._tag)).toEqual([
      "column_missing",
      "projected",
    ]);
  });

  it("decodes a preview", () => {
    expect(roundTrip(PreviewTable, "preview.json").rows).toHaveLength(50);
  });
});
