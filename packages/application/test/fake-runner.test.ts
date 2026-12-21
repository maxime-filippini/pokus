import { describe, expect, it } from "@effect/vitest";
import { Duration, Result, Schema } from "effect";
import { fakeSource, FakeScript, readFakeSource } from "../src/index.ts";

const decode = Schema.decodeUnknownSync(FakeScript);
const read = (source: string) => Result.getOrThrow(readFakeSource(source));
const refusal = (source: string) => Result.getOrThrow(Result.flip(readFakeSource(source)));

describe("fake scripts", () => {
  it("reads back every script fakeSource writes", () => {
    const scripts = [
      {},
      { writes: [{ dataset: "sales", columns: ["region", "amount"] }], params: ["n_rows"] },
      { charts: [{ dataset: "sales", columns: ["region"] }], lib: ["helpers.plot"] },
      { delay: 60_000, outcome: { _tag: "fail", message: "boom" } },
      { outcome: { _tag: "exceed", limit: "memory" } },
      { outcome: { _tag: "hang" } },
      { outcome: { _tag: "unavailable" } },
    ] as const;
    for (const script of scripts) expect(read(fakeSource(script))).toEqual(decode(script));
  });

  it("succeeds and writes nothing when the source holds no script", () => {
    expect(read("import pokus as pk\n")).toEqual({
      writes: [],
      charts: [],
      params: [],
      lib: [],
      outcome: { _tag: "succeed" },
    });
  });

  it("finds the script among other lines, in any case and spacing", () => {
    const script = read('df = pk.read("sales")\n  #Fake :{"delay": 5}\nprint(df)');
    expect(script.delay).toEqual(Duration.millis(5));
  });

  it("refuses a source with two scripts", () => {
    expect(refusal('# fake: {}\n# fake: {"outcome": {"_tag": "hang"}}')).toContain("not 2");
  });

  it("refuses a key it does not know, an invalid name and broken JSON", () => {
    expect(refusal('# fake: {"wrtie": []}')).toContain("fake script");
    expect(refusal('# fake: {"writes": [{"dataset": "Not A Name"}]}')).toContain("fake script");
    expect(refusal("# fake: {")).toContain("fake script");
    expect(() => fakeSource({ writes: [{ dataset: "Not A Name" }] })).toThrow();
  });
});
