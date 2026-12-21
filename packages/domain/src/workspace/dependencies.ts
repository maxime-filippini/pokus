import { Array, Order, Result, Schema } from "effect";
import { ContentHash } from "./names.ts";

/**
 * A Python package, by its normalised name: lowercase, with each run of `-`, `_` or `.`
 * written as one `-`, as uv and PyPI compare names.
 */
export const PackageName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  Schema.isMaxLength(100),
).pipe(Schema.brand("PackageName"));
export type PackageName = typeof PackageName.Type;

/** A resolved package version, as the lockfile records it. */
export const PackageVersion = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z.+!-]{1,64}$/)).pipe(
  Schema.brand("PackageVersion"),
);
export type PackageVersion = typeof PackageVersion.Type;

/**
 * The workspace's Python dependencies. They change only by adding or removing a package,
 * never by editing `pyproject.toml`. Both files are stored by hash, and the lockfile's hash
 * is in every run's environment, so any change here makes every node stale.
 */
export const Dependencies = Schema.Struct({
  /** The packages you or the agent added, at the versions the lockfile resolved. */
  packages: Schema.ReadonlyMap(PackageName, PackageVersion),
  pyproject: ContentHash,
  lockfile: ContentHash,
}).annotate({ identifier: "Dependencies" });
export type Dependencies = typeof Dependencies.Type;

/** What uv resolved doesn't match the operation that asked for it. Nothing changed. */
export class DependencyRejected extends Schema.TaggedError<DependencyRejected>()(
  "DependencyRejected",
  { package: PackageName, reason: Schema.String },
) {}

const decodeName = Schema.decodeUnknownResult(PackageName);

/** A package name as typed by you or the agent, normalised. */
export const packageName = (text: string) => decodeName(text.toLowerCase().replace(/[-_.]+/g, "-"));

const sameNames = (a: ReadonlySet<PackageName>, b: ReadonlySet<PackageName>) =>
  a.size === b.size && [...a].every((each) => b.has(each));

const expectPackages = (
  name: PackageName,
  resolved: Dependencies,
  expected: ReadonlySet<PackageName>,
  reason: string,
): Result.Result<Dependencies, DependencyRejected> =>
  sameNames(new Set(resolved.packages.keys()), expected)
    ? Result.succeed(resolved)
    : Result.fail(new DependencyRejected({ package: name, reason }));

/**
 * Records the dependencies after uv added a package: the packages before plus this one.
 * Adding a package that is already there updates its version.
 */
export const addPackage = (
  current: Dependencies,
  name: PackageName,
  resolved: Dependencies,
): Result.Result<Dependencies, DependencyRejected> =>
  expectPackages(
    name,
    resolved,
    new Set([...current.packages.keys(), name]),
    `uv's result should hold the packages before, plus ${name}`,
  );

/** Records the dependencies after uv removed a package: the packages before, minus this one. */
export const removePackage = (
  current: Dependencies,
  name: PackageName,
  resolved: Dependencies,
): Result.Result<Dependencies, DependencyRejected> =>
  current.packages.has(name)
    ? expectPackages(
        name,
        resolved,
        new Set([...current.packages.keys()].filter((each) => each !== name)),
        `uv's result should hold the packages before, minus ${name}`,
      )
    : Result.fail(new DependencyRejected({ package: name, reason: `${name} is not a dependency` }));

/** One package's difference between two sets of dependencies. */
export const PackageChange = Schema.Union([
  Schema.TaggedStruct("added", { name: PackageName, version: PackageVersion }),
  Schema.TaggedStruct("removed", { name: PackageName, version: PackageVersion }),
  Schema.TaggedStruct("upgraded", { name: PackageName, from: PackageVersion, to: PackageVersion }),
]);
export type PackageChange = typeof PackageChange.Type;

/** What changed, package by package in name order, so History reads "added polars-ds 0.6.2". */
export const dependencyChanges = (
  before: Dependencies,
  after: Dependencies,
): ReadonlyArray<PackageChange> =>
  Array.sort(
    [...new Set([...before.packages.keys(), ...after.packages.keys()])],
    Order.String,
  ).flatMap((name): ReadonlyArray<PackageChange> => {
    const from = before.packages.get(name);
    const to = after.packages.get(name);
    if (from === undefined) return to === undefined ? [] : [{ _tag: "added", name, version: to }];
    if (to === undefined) return [{ _tag: "removed", name, version: from }];
    return from === to ? [] : [{ _tag: "upgraded", name, from, to }];
  });
