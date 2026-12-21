import { describe, expect, it } from "@effect/vitest";
import { Option, Result, Schema } from "effect";
import {
  addPackage,
  ContentHash,
  dependencyChanges,
  packageName,
  PackageVersion,
  removePackage,
  type Dependencies,
} from "../../src/index.ts";

const hash = (digit: string) => Schema.decodeUnknownSync(ContentHash)(digit.repeat(64));
const name = (text: string) => Result.getOrThrow(packageName(text));
const version = Schema.decodeUnknownSync(PackageVersion);

const deps = (lock: string, ...packages: Array<[string, string]>): Dependencies => ({
  packages: new Map(packages.map(([each, at]) => [name(each), version(at)])),
  pyproject: hash(lock),
  lockfile: hash(lock),
});

const current = deps("a", ["numpy", "2.1.0"], ["pandas", "2.2.3"]);
const tagOf = <E extends { readonly _tag: string }>(result: Result.Result<unknown, E>) =>
  Result.getFailure(result).pipe(Option.map((error) => error._tag));

describe("package names", () => {
  it("normalises names the way uv does, and refuses anything else", () => {
    expect(packageName("Polars_DS")).toEqual(Result.succeed("polars-ds"));
    expect(packageName("scikit..learn")).toEqual(Result.succeed("scikit-learn"));
    expect(Result.isFailure(packageName("bad name"))).toBe(true);
    expect(Result.isFailure(packageName("-leading"))).toBe(true);
  });
});

describe("adding and removing packages", () => {
  const added = deps("b", ["numpy", "2.1.0"], ["pandas", "2.2.3"], ["polars-ds", "0.6.2"]);

  it("records what uv resolved for an added package", () => {
    expect(addPackage(current, name("polars-ds"), added)).toEqual(Result.succeed(added));
  });

  it("refuses a resolution that doesn't hold exactly the packages it should", () => {
    const dropped = deps("b", ["numpy", "2.1.0"], ["polars-ds", "0.6.2"]);
    const missing = deps("b", ["numpy", "2.1.0"], ["pandas", "2.2.3"]);
    expect(tagOf(addPackage(current, name("polars-ds"), dropped))).toEqual(
      Option.some("DependencyRejected"),
    );
    expect(tagOf(addPackage(current, name("polars-ds"), missing))).toEqual(
      Option.some("DependencyRejected"),
    );
  });

  it("removes a package it has, and refuses one it doesn't", () => {
    const removed = deps("c", ["numpy", "2.1.0"]);
    expect(removePackage(current, name("pandas"), removed)).toEqual(Result.succeed(removed));
    expect(tagOf(removePackage(current, name("polars"), removed))).toEqual(
      Option.some("DependencyRejected"),
    );
  });

  it("describes a change by package, not by lockfile", () => {
    const after = deps("d", ["numpy", "2.2.0"], ["polars-ds", "0.6.2"]);
    expect(dependencyChanges(current, after)).toEqual([
      { _tag: "upgraded", name: "numpy", from: "2.1.0", to: "2.2.0" },
      { _tag: "removed", name: "pandas", version: "2.2.3" },
      { _tag: "added", name: "polars-ds", version: "0.6.2" },
    ]);
  });
});
